import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";

// Pass 77. Four findings from four parallel read-only audits, each with the
// case that reproduces it:
//
//  - P4 auth/mail: the 2FA state notices and the password-changed notice called
//    the mailer directly, outside AUTH_MAIL_HOURLY_LIMIT. An attacker holding
//    only the password could enable and disable 2FA about ten times a minute,
//    mailing the owner's inbox from the SMTP quota the ceiling exists to
//    protect. They now have their own slice of the total (not the reset or
//    verify slice, which a flood must not be able to starve).
//  - P4 auth/keys: the key-mint route spent a single-use backup code BEFORE the
//    mint transaction, so a refusal in that transaction (a concurrent
//    revocation, the tenth-key cap, a lock fault) burned a recovery code. The
//    code is now spent inside the transaction and rolls back with it.
//  - P4 money: a refund whose transaction began before a cycle boundary and
//    decided after it wrote its REFUND ledger row with createdAt = the
//    transaction's BEGIN time. cycleUsageTx nets refunds by that timestamp, so
//    the spend was netted back out of a cycle the refund had refused to restore
//    into — 30% carryover on top of the replacement credits. The row is stamped
//    with the post-wait decision instant now.
//  - P4 ops/indexes: the poll lane's claim and the admin console's three
//    listings had no supporting indexes (see the pass-77 migration).
//
// next-auth's session helper is stubbed the way tests/pass70-hardening.test.ts
// does; the real one reaches for next/headers' cookies() and has no request
// store under vitest.
const getServerSession = vi.fn();
vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return {
    ...actual,
    default: () => async () => new Response("{}", { status: 200 }),
    getServerSession: (...args: unknown[]) => getServerSession(...args),
  };
});

// The mint is made to fail AFTER the transaction has spent the backup code.
// The failure is what a lock fault or a last-moment DB error looks like; the
// route must return the whole transaction, code included.
vi.mock("@/lib/apikey", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/apikey")>();
  return {
    ...actual,
    createApiKey: vi.fn(async () => {
      throw new Error("mint-failed");
    }),
  };
});

// Process-local limiters: the mail and twofa tests exercise budgets, and the
// file must not depend on a Redis instance or on other files' keys.
delete process.env.REDIS_URL;

const { prisma } = await import("../lib/prisma");
const { dbNow, refundCreditsTx } = await import("../lib/ledger");
const { hashBackupCode, useBackupCode, verifyBackupCode } = await import("../lib/twofa");
const { POST: mintKey } = await import("../app/api/account/keys/route");
const {
  _setMailerForTests,
  reserveAuthMailSend,
  sendPasswordChangedEmail,
  sendTwoFactorStateEmail,
} = await import("../lib/mail");

const tag = `pass77-${Date.now()}`;
const REPO = path.resolve(__dirname, "..");
let seq = 0;

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/account/keys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  getServerSession.mockReset();
});

afterAll(async () => {
  // BackupCode and ApiKey have no FK to User by design, so a plain user delete
  // would leave this file's rows behind (with a globally unique codeHash).
  const users = await prisma.user.findMany({
    where: { email: { startsWith: tag } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  await prisma.backupCode.deleteMany({ where: { userId: { in: ids } } });
  await prisma.apiKey.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("pass 77 — security-state mail shares the auth-mail ceiling", () => {
  it("bounds the notice stream without spending the verify or reset slices", async () => {
    const prev = process.env.AUTH_MAIL_HOURLY_LIMIT;
    // 6/hour: 1 notice + 2 reset + 3 verify (lib/mail.ts's split).
    process.env.AUTH_MAIL_HOURLY_LIMIT = "6";
    const sent: string[] = [];
    _setMailerForTests({
      async send(_to, subject) {
        sent.push(subject);
        return {};
      },
    });
    try {
      await sendPasswordChangedEmail("owner@example.test");
      expect(sent).toHaveLength(1);
      // The notice slice is one slot: the second notice is SKIPPED, without
      // throwing and without touching the other streams.
      await sendTwoFactorStateEmail("owner@example.test", true);
      expect(sent).toHaveLength(1);
      expect(await reserveAuthMailSend("verify")).toBe(true);
      expect(await reserveAuthMailSend("reset")).toBe(true);
    } finally {
      _setMailerForTests(null);
      if (prev === undefined) delete process.env.AUTH_MAIL_HOURLY_LIMIT;
      else process.env.AUTH_MAIL_HOURLY_LIMIT = prev;
    }
  });
});

describe("pass 77 — a refused mint does not burn a backup code", () => {
  it("rolls the code back with the transaction that fails after spending it", async () => {
    // BackupCode.codeHash is globally unique; a per-run value keeps a previous
    // run's surviving row from making this a duplicate-insert test.
    const rawCode = `PASS77${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    const email = `${tag}-keys-${seq++}@test.dev`;
    const password = "pass77-pw";
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await bcrypt.hash(password, 10),
        emailVerified: new Date(),
        totpEnabled: true,
        totpSecret: "JBSWY3DPEHPK3PXP",
      },
    });
    await prisma.backupCode.create({
      data: { userId: user.id, codeHash: hashBackupCode(rawCode) },
    });
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: false },
    });
    const res = await mintKey(jsonRequest({ password, backupCode: rawCode }));
    expect(res.status).toBe(500);
    // Pre-fix the code was consumed before the transaction and stayed used.
    expect(await verifyBackupCode(user.id, rawCode)).toBe(true);
    expect(await prisma.apiKey.count({ where: { userId: user.id } })).toBe(0);
    // ...and it is still spendable afterwards.
    expect(await useBackupCode(user.id, rawCode)).toBe(true);
    expect(await useBackupCode(user.id, rawCode)).toBe(false);
  });
});

describe("pass 77 — a boundary-crossing refund is stamped with its decision instant", () => {
  // The discriminating assertion for the STAMP is the unit test below: Prisma
  // fills LedgerEntry.createdAt's `@default(now())` from the PROCESS clock at
  // statement execution, so on a single host the pre-fix and post-fix values
  // land within milliseconds of each other. What the integration test pins is
  // the refund path itself: a grant that crosses its deadline during the
  // transaction is replaced (not restored into the dead row), the balance
  // follows, and the REFUND row is not dated before the crossed deadline.
  it("replaces a grant whose deadline passed during the transaction", async () => {
    const email = `${tag}-money-${seq++}@test.dev`;
    const user = await prisma.user.create({
      data: { email, passwordHash: "not-used-by-this-test", emailVerified: new Date(), credits: 0 },
    });
    const grant = await prisma.creditGrant.create({
      data: {
        userId: user.id,
        source: "PURCHASE",
        amount: 100,
        remaining: 0, // held by a job, exactly the state a failing job refunds
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        refType: "job",
        refId: "pass77-job",
      },
    });
    await prisma.$transaction(
      async (tx) => {
        // Make the grant expire INSIDE this transaction's wait: the refund's
        // verdict runs on clock_timestamp() after the sleep, while the
        // transaction's now() stays at its start.
        const txStart = await dbNow(tx);
        const expiresAt = new Date(txStart.getTime() + 500);
        await tx.creditGrant.update({ where: { id: grant.id }, data: { expiresAt } });
        // Cast: pg_sleep returns void, which Prisma's raw decoder refuses.
        await tx.$queryRaw`SELECT pg_sleep(0.8)::text AS slept`;
        await refundCreditsTx(tx, user.id, 100, [{ grantId: grant.id, amount: 100 }], "job", "pass77-job");
      },
      { timeout: 15_000 },
    );
    const entry = await prisma.ledgerEntry.findFirst({
      where: { userId: user.id, type: "REFUND" },
    });
    expect(entry).not.toBeNull();
    // cycleUsageTx nets a refund only when createdAt <= the cycle deadline.
    // Pre-fix this was the transaction's BEGIN time (before the 500ms
    // deadline); post-fix it is the post-wait decision instant.
    expect(entry!.createdAt.getTime()).toBeGreaterThan(
      (
        await prisma.creditGrant.findUniqueOrThrow({ where: { id: grant.id }, select: { expiresAt: true } })
      ).expiresAt!.getTime(),
    );
    const replacement = await prisma.creditGrant.findFirst({
      where: { userId: user.id, source: "REFUND" },
    });
    expect(replacement?.remaining).toBe(100);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(100);
  });

  it("passes the decision instant through to the ledger row", async () => {
    const { addCreditsTx } = await import("../lib/ledger");
    const at = new Date("2026-12-04T12:00:00.000Z");
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => data);
    const fakeTx = {
      user: { update: async () => ({ credits: 7 }) },
      ledgerEntry: { create },
    };
    await addCreditsTx(fakeTx as never, "user-x", "REFUND", 5, "job", "job-x", "note", null, at);
    expect(create).toHaveBeenCalledTimes(1);
    // Pre-fix addCreditsTx had no such parameter, so the default (process
    // clock) applied and this field was absent.
    expect(create.mock.calls[0][0].data.createdAt).toEqual(at);
  });
});

describe("pass 77 — supporting indexes", () => {
  it("declares the poll-lane and admin-listing indexes in schema and migration", () => {
    const schema = fs.readFileSync(path.join(REPO, "prisma/schema.prisma"), "utf8");
    for (const index of [
      "@@index([status, nextAttemptAt])",
      "@@index([createdAt])",
    ]) {
      expect(schema).toContain(index);
    }
    const migration = fs.readFileSync(
      path.join(REPO, "prisma/migrations/20261204160000_pass77_admin_listing_and_poll_indexes/migration.sql"),
      "utf8",
    );
    for (const name of [
      "Job_status_nextAttemptAt_idx",
      "Image_createdAt_idx",
      "Order_createdAt_idx",
      "Feedback_createdAt_idx",
    ]) {
      expect(migration).toContain(`CREATE INDEX "${name}"`);
    }
  });
});
