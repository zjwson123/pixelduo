import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";

// Pass 73. Four read-only sweeps (auth/session, money/ledger, media/queue/
// storage, request plumbing/deploy) plus a live probe. The money lane produced
// the findings with customer impact — a carryover measured against a REFUNDED
// cycle when two SUBSCRIPTION grants share one boundary, and a refund that
// waited on the sweep's lock past its grant deadline — the auth lane a
// re-proof ordering defect in the admin image takedown, and the media lane two
// resource-handling gaps. The cases below pin each fix (plus the worker one in
// tests/pass73-worker-ref), and each was verified to FAIL against the pre-fix
// source.
//
// Also here: the two body-less admin DELETEs were the last mutating routes
// without pass 45's browser-CSRF shape check. A cross-origin DELETE is
// preflight-blocked (this app grants no ACAO), so that was defense-in-depth
// rather than a live hole — but the walker below makes the set a rule instead
// of a hand-maintained list, so the next body-less mutating route cannot drift
// out of it silently.
const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));

// Lets a test act DURING the storage round trip the admin takedown performs
// inside its transaction — the window the post-write re-proof exists to close.
const storageHook = vi.hoisted(() => ({
  onDelete: null as null | (() => Promise<void>),
}));
vi.mock("../lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/storage")>();
  const driver = {
    delete: async () => {
      const hook = storageHook.onDelete;
      storageHook.onDelete = null; // once, so a retry cannot re-enter
      if (hook) await hook();
    },
    getStream: async () => null,
    size: async () => null,
    get: async () => null,
    put: async () => undefined,
    health: async () => true,
  };
  return { ...actual, getStorage: () => driver };
});

// Memory limiter: Redis is shared between test files.
delete process.env.REDIS_URL;

const { prisma } = await import("../lib/prisma");
const { DELETE: deleteAdminImage } = await import("../app/api/admin/images/[id]/route");
const { DELETE: deleteAdminUser } = await import("../app/api/admin/users/[id]/route");
const { cycleUsage, dbNow, refundCreditsTx } = await import("../lib/ledger");

const REPO = process.cwd();
const tag = `pass73-${Date.now()}`;
let seq = 0;

async function makeUser(label: string, role = "user"): Promise<{ id: string; email: string }> {
  const email = `${tag}-${label}-${seq++}@test.dev`;
  const user = await prisma.user.create({
    data: { email, passwordHash: "x", name: label, emailVerified: new Date(), role },
  });
  return { id: user.id, email };
}

function req(site?: string, method = "DELETE"): Request {
  const headers = new Headers();
  if (site) headers.set("sec-fetch-site", site);
  return new Request("http://localhost/api/x", { method, headers });
}

async function asUser(id: string, sv = 0) {
  getServerSession.mockResolvedValue({ user: { id, sv, totpPending: false } });
}

beforeEach(() => {
  getServerSession.mockReset();
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.image.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("pass 73 — every body-less mutating route carries the browser-CSRF shape check", () => {
  it("is a property of the route set, not of a hand-maintained list", () => {
    // "Reads a body" is what readBodyCapped's JSON media-type rule protects:
    // a cross-site form/fetch cannot produce application/json without a
    // preflight this app never grants. A route that reads NO body never reaches
    // that rule, so its only browser-CSRF defence is refuseCrossSiteRequest.
    const MUTATING = /export\s+async\s+function\s+(POST|PUT|PATCH|DELETE)\b/;
    const BODY_READ =
      /readBodyCapped|readJsonCapped|parseJsonBody|\.formData\(|\.text\(\)|arrayBuffer\(\)/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name === "route.ts") {
          const src = fs.readFileSync(p, "utf8");
          if (!MUTATING.test(src)) continue;
          if (BODY_READ.test(src)) continue;
          if (!/refuseCrossSiteRequest\s*\(/.test(src)) {
            offenders.push(path.relative(REPO, p));
          }
        }
      }
    };
    walk(path.join(REPO, "app", "api"));
    expect(offenders).toEqual([]);
  });
});

describe("pass 73 — the admin deletes refuse a same-site browser mutation", () => {
  it("refuses a same-site image takedown before it deletes the blob or the row", async () => {
    const admin = await makeUser("admin-images", "admin");
    const owner = await makeUser("owner-images");
    await asUser(admin.id);
    const image = await prisma.image.create({
      data: {
        userId: owner.id,
        model: "gpt",
        quality: "medium",
        prompt: "p73",
        credits: 0,
        url: `img/${tag}-${seq++}.png`,
      },
    });

    const res = await deleteAdminImage(req("same-site"), { params: Promise.resolve({ id: image.id }) });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining("cross-site-request"),
    });
    expect(await prisma.image.count({ where: { id: image.id } })).toBe(1);

    // Same-origin still performs the takedown (the guard is not a new
    // requirement for non-browser clients — no header is accepted too).
    const okRes = await deleteAdminImage(req("same-origin"), { params: Promise.resolve({ id: image.id }) });
    expect(okRes.status).toBe(200);
    expect(await prisma.image.count({ where: { id: image.id } })).toBe(0);
  });

  it("refuses a same-site account erasure before the target is touched", async () => {
    const admin = await makeUser("admin-users", "admin");
    const target = await makeUser("target-users");
    await asUser(admin.id);

    const res = await deleteAdminUser(req("cross-site"), { params: Promise.resolve({ id: target.id }) });
    expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { id: target.id } })).toBe(1);
  });
});

describe("pass 73 — the takedown re-proves the operator after the irreversible half", () => {
  it("rolls the row delete back when the operator is demoted during the storage call", async () => {
    const admin = await makeUser("admin-demoted", "admin");
    const owner = await makeUser("owner-demoted");
    await asUser(admin.id);
    const image = await prisma.image.create({
      data: {
        userId: owner.id,
        model: "gpt",
        quality: "medium",
        prompt: "p73-reproof",
        credits: 0,
        url: `img/${tag}-${seq++}-reproof.png`,
      },
    });
    storageHook.onDelete = async () => {
      // FOR NO KEY UPDATE on the actor's row, which the transaction's FOR KEY
      // SHARE does NOT conflict with — so this commits mid-flight, exactly the
      // case lib/admin.ts says the re-proof must run AFTER the write to catch.
      await prisma.user.update({ where: { id: admin.id }, data: { role: "user" } });
    };

    const res = await deleteAdminImage(req("same-origin"), { params: Promise.resolve({ id: image.id }) });
    expect(res.status).toBe(403);
    // The blob delete already happened (it is unrecoverable, by design); the
    // ROW — the operator attribution — must have rolled back with the refusal.
    expect(await prisma.image.count({ where: { id: image.id } })).toBe(1);
    storageHook.onDelete = null;
  });
});

describe("pass 73 — the ended cycle is the one that was PAID FOR", () => {
  it("prefers a paid grant over a refunded one at the same cycle boundary", async () => {
    const user = await makeUser("cycle-tie");
    const boundary = new Date(Date.now() - 60_000);
    const refunded = await prisma.order.create({
      data: {
        userId: user.id,
        kind: "plan",
        provider: "mock",
        amountUsd: 20,
        credits: 6000,
        planId: "studio",
        status: "refunded",
        idempotencyKey: `${tag}-refunded-${seq++}`,
      },
    });
    const paid = await prisma.order.create({
      data: {
        userId: user.id,
        kind: "plan",
        provider: "mock",
        amountUsd: 10,
        credits: 2000,
        planId: "starter",
        status: "paid",
        idempotencyKey: `${tag}-paid-${seq++}`,
      },
    });
    // Both grants share the cycle boundary (a refunded upgrade + a repurchase on
    // the rewound plan clock). Their ids are chosen so the REFUNDED one sorts
    // higher: the pre-fix tiebreak is `id DESC`, which then measured the
    // refunded order's quota and reported `revoked = granted`, zeroing the
    // carryover of the cycle the customer actually paid for. Deterministic, not
    // a coin flip on cuid order.
    await prisma.creditGrant.create({
      data: {
        id: `p73z-${tag}-refunded`,
        userId: user.id,
        source: "SUBSCRIPTION",
        amount: 6000,
        remaining: 0,
        expiresAt: boundary,
        refType: "order",
        refId: refunded.id,
      },
    });
    await prisma.creditGrant.create({
      data: {
        id: `p73a-${tag}-paid`,
        userId: user.id,
        source: "SUBSCRIPTION",
        amount: 2000,
        remaining: 0,
        expiresAt: boundary,
        refType: "order",
        refId: paid.id,
      },
    });

    const usage = await cycleUsage(user.id, boundary);
    expect(usage.fundingRefId).toBe(paid.id);
    expect(usage.granted).toBe(2000);
    expect(usage.revoked).toBe(0);
  });
});

describe("pass 73 — a refund that waited past its deadline does not resurrect the dead grant", () => {
  it("routes the portion into a replacement grant instead of incrementing an expired one", async () => {
    const user = await makeUser("refund-wait");
    const start = await dbNow(prisma);
    // Long enough that both transactions are unambiguously open before it.
    const deadline = new Date(start.getTime() + 4000);
    const grant = await prisma.creditGrant.create({
      data: { userId: user.id, source: "PURCHASE", amount: 10, remaining: 0, expiresAt: deadline },
    });

    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    let releaseLock!: () => void;
    const release = new Promise<void>((r) => (releaseLock = r));
    const options = { timeout: 20_000, maxWait: 20_000 };
    // Stands in for the expiry sweep: holds the grant's row lock past its own
    // deadline, exactly the way lib/expiry.ts does when it runs at the boundary.
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "CreditGrant" WHERE id = ${grant.id} FOR UPDATE`;
      markLocked();
      await release;
    }, options);
    await locked;

    // Begins BEFORE the deadline, blocks on the lock, and only runs its SELECT
    // after the sweep would have declared the grant dead. The pre-fix
    // predicate compared against now() — the TRANSACTION start — so it read
    // `expired = false`, incremented the dead row, and the next sweep zeroed
    // it: a refund the customer was owed, deleted a second time.
    const refund = prisma.$transaction(async (tx) => {
      await refundCreditsTx(tx, user.id, 10, [{ grantId: grant.id, amount: 10 }], "job", `${tag}-job`);
    }, options);
    await new Promise((r) => setTimeout(r, Math.max(0, deadline.getTime() - Date.now() + 300)));
    releaseLock();
    await Promise.all([holder, refund]);

    const original = await prisma.creditGrant.findUniqueOrThrow({ where: { id: grant.id } });
    expect(original.remaining).toBe(0);
    const replacement = await prisma.creditGrant.findFirst({
      where: { userId: user.id, source: "REFUND" },
      select: { amount: true, expiresAt: true },
    });
    expect(replacement).not.toBeNull();
    expect(replacement?.amount).toBe(10);
    // The replacement inherits the crossed deadline plus the grace, not a fresh
    // lease: the deadline farm stays closed.
    expect(replacement?.expiresAt?.getTime()).toBe(deadline.getTime() + 24 * 60 * 60 * 1000);
  }, 15_000);
});
