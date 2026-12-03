import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { authenticator } from "otplib";

// Pass 76, request-plumbing + auth lanes. Cases:
//
//  1. A cc-proxy DeepSeek gateway that carries a key but no `base_url` must not
//     have that key sent to api.deepseek.com (the sibling resolvers already
//     fail closed for exactly this shape).
//  2. `research/` is claimed to be git- and docker-ignored by the standalone
//     prune comment, but only research/darktest was; the worker image copies
//     the context and would ship the provider-cost research.
//  3. The forgot-password address bucket was 5/15 min while the per-IP leg is
//     also 5/15 min: one source could hold it permanently full, denying the
//     owner the reset that is the documented exit from a login lockout.
//  4. The cumulative 2FA brake applied to backup codes too; a password-holder
//     could trip it and lock the owner out of login with no self-service exit.
//     Backup codes carry 80 bits, so refusing them protects nothing.
const getServerSession = vi.fn();
vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return {
    ...actual,
    default: () => async () => new Response("{}", { status: 200 }),
    getServerSession: (...args: unknown[]) => getServerSession(...args),
  };
});

const { prisma } = await import("../lib/prisma");
const { getDeepSeekKey, getDeepSeekBaseUrl, _resetKeysCacheForTests } = await import("../lib/keys");
const { POST: forgotPOST } = await import("../app/api/auth/forgot-password/route");
const { POST: verifyPOST } = await import("../app/api/auth/2fa-verify/route");
const twofa = await import("../lib/twofa");
const { createGuardedBody } = await import("../lib/stream-limit");
const {
  guardedExportResponse,
  acquireExportSlot,
  _resetExportSlotForTests,
} = await import("../lib/export-guard");
const { watermarkPreflight } = await import("../scripts/worker");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const REPO = process.cwd();
const SECRET = "JBSWY3DPEHPK3PXP";
const tag = `p76-${Date.now()}`;
let seq = 0;

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "p76-" } } });
  twofa._resetTwoFaForTests();
  await prisma.$disconnect();
});

afterEach(() => {
  getServerSession.mockReset();
  _resetKeysCacheForTests();
});

describe("pass 76 — a gateway key without its own endpoint is not sent to the vendor", () => {
  const orig = {
    HOME: process.env.HOME,
    key: process.env.DEEPSEEK_API_KEY,
    base: process.env.DEEPSEEK_BASE_URL,
  };
  function withConfig(gateways: Record<string, unknown>): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pd-p76-ds-"));
    fs.mkdirSync(path.join(home, ".cc-proxy"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cc-proxy", "config.json"), JSON.stringify({ gateways }));
    process.env.HOME = home;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_BASE_URL;
    _resetKeysCacheForTests();
    return home;
  }
  function restore(home: string) {
    if (orig.HOME) process.env.HOME = orig.HOME;
    else delete process.env.HOME;
    if (orig.key) process.env.DEEPSEEK_API_KEY = orig.key;
    else delete process.env.DEEPSEEK_API_KEY;
    if (orig.base) process.env.DEEPSEEK_BASE_URL = orig.base;
    else delete process.env.DEEPSEEK_BASE_URL;
    _resetKeysCacheForTests();
    fs.rmSync(home, { recursive: true, force: true });
  }

  it("skips a key-only deepseek gateway instead of pairing it with the vendor default", () => {
    const home = withConfig({ "deepseek-relay": { api_keys: ["relay-issued-key"] } });
    try {
      // Pre-fix: key returned, base defaulted to https://api.deepseek.com — the
      // relay's credential disclosed to a host that never issued it.
      expect(getDeepSeekKey()).toBeUndefined();
      expect(getDeepSeekBaseUrl()).toBe("https://api.deepseek.com");
    } finally {
      restore(home);
    }
  });

  it("keeps looking and uses a later gateway that carries both halves", () => {
    const home = withConfig({
      "deepseek-relay": { api_keys: ["relay-issued-key"] },
      "deepseek-official": { api_keys: ["official-key"], base_url: "https://api.deepseek.com/v1" },
    });
    try {
      expect(getDeepSeekKey()).toBe("official-key");
      expect(getDeepSeekBaseUrl()).toBe("https://api.deepseek.com/v1");
    } finally {
      restore(home);
    }
  });
});

describe("pass 76 — local provider-cost research cannot ship", () => {
  it("is named by both ignore files and the worker image prune", () => {
    const gitignore = fs.readFileSync(path.join(REPO, ".gitignore"), "utf8");
    const dockerignore = fs.readFileSync(path.join(REPO, ".dockerignore"), "utf8");
    const dockerfile = fs.readFileSync(path.join(REPO, "Dockerfile"), "utf8");
    expect(gitignore).toMatch(/^research\/$/m);
    expect(dockerignore).toMatch(/^research$/m);
    // Worker stage only: the web stage copies .next/standalone, from which
    // scripts/prune-standalone.mjs already removes it.
    const workerStage = dockerfile.slice(dockerfile.indexOf("AS worker"));
    const prune = workerStage.slice(workerStage.indexOf("cp -a /ctx/. /app/"), workerStage.indexOf("RUN npx prisma generate"));
    expect(prune).toContain("research");
  });
});

describe("pass 76 — one source cannot hold the reset-address bucket full", () => {
  it("lets a second source request a reset for the same address", async () => {
    const email = `p76-victim-${tag}-${seq++}@test.dev`;
    const attacker = `198.18.${(process.pid % 200) + 1}.${(seq++ % 250) + 1}`;
    const owner = `198.18.${(process.pid % 200) + 2}.${(seq++ % 250) + 1}`;
    const forgot = (from: string) =>
      forgotPOST(
        new NextRequest("http://localhost/api/auth/forgot-password", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.1, ${from}` },
          body: JSON.stringify({ email }),
        }),
      );

    // The per-IP leg allows exactly five from one source; those five also fill
    // the address bucket under the old 5/15 min ceiling.
    for (let i = 0; i < 5; i++) {
      expect((await forgot(attacker)).status).toBe(200);
    }
    // Pre-fix this was 429 rate-limited: the owner's source could not get a
    // reset link for 15 minutes, and repeating the five requests kept it shut.
    const res = await forgot(owner);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });
});

describe("pass 76 — a backup code is a self-service exit from the 2FA brake", () => {
  it("still accepts a valid backup code while the TOTP brake is tripped", async () => {
    const user = await prisma.user.create({
      data: {
        email: `p76-2fa-${tag}-${seq++}@test.dev`,
        passwordHash: "x",
        emailVerified: new Date(),
        totpEnabled: true,
        totpSecret: SECRET,
      },
    });
    const codes = twofa.generateBackupCodes();
    await twofa.replaceBackupCodes(user.id, codes);
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: true },
    });
    for (let i = 0; i < twofa.MAX_2FA_FAILURES; i++) await twofa.recordTwoFactorFailure(user.id);
    expect(await twofa.isTwoFactorLocked(user.id)).toBe(true);

    const call = (body: unknown) =>
      verifyPOST(
        new NextRequest("http://localhost/api/auth/2fa-verify", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.18.${(process.pid % 200) + 3}.${(seq++ % 250) + 1}`,
          },
          body: JSON.stringify(body),
        }),
      );

    // TOTP stays closed while the brake is on...
    const token = authenticator.generate(SECRET);
    const locked = await call({ token });
    expect(locked.status).toBe(429);
    expect((await locked.json()).error).toBe(twofa.TWOFA_LOCKED_ERROR);

    // ...but the owner's 80-bit recovery code completes login (and clears it).
    const recovered = await call({ backupCode: codes[0] });
    expect(recovered.status).toBe(200);
    expect(typeof (await recovered.json()).preAuthToken).toBe("string");
    expect(await twofa.isTwoFactorLocked(user.id)).toBe(false);
  });
});

describe("pass 76 — a slow consumer cannot hold a stream slot forever", () => {
  it("ends a file stream at its absolute lifetime even while it is being read", async () => {
    let released = 0;
    const cancel = vi.fn(async () => undefined);
    let n = 0;
    const reader = {
      read: async () => ({ done: false as const, value: new Uint8Array([n++ % 256]) }),
      cancel,
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;
    // Gap deadline far away; one-byte pulls keep re-arming it, which is the
    // slow-reader evasion. The absolute lifetime must still close the stream.
    const body = createGuardedBody(reader, new Uint8Array(), () => released++, 5_000, 150);
    const out = body.getReader();
    const drain = async () => {
      for (;;) {
        const { done } = await out.read();
        if (done) return;
        await sleep(20);
      }
    };
    // Pre-fix the loop ran forever (the idle timer was reset by every read).
    await expect(drain()).rejects.toThrow(/stream-lifetime-exceeded/);
    expect(released).toBe(1);
    expect(cancel).toHaveBeenCalled();
  });
});

describe("pass 76 — a stale attempt cannot re-bake a delivered image", () => {
  it("asks the durable row before the in-place watermark write", async () => {
    const user = await prisma.user.create({
      data: { email: `p76-wm-${tag}-${seq++}@test.dev`, passwordHash: "x", emailVerified: new Date() },
    });
    const startedAt = new Date();
    const job = await prisma.job.create({
      data: {
        userId: user.id,
        model: "gpt",
        mediaType: "image",
        quality: "medium",
        count: 1,
        prompt: "watermark preflight",
        costCredits: 0,
        images: JSON.stringify([{ key: "img/p76-a.png", model: "gpt" }]),
        status: "running",
        worker: "p76-w",
        startedAt,
        heartbeatAt: startedAt,
        maxAttempts: 3,
      },
    });
    const key = "img/p76-a.png";
    await expect(watermarkPreflight(job.id, "p76-w", key)).resolves.toBe("proceed");

    // A peer checkpointed this key as baked (it may also have delivered it).
    await prisma.job.update({
      where: { id: job.id },
      data: { images: JSON.stringify([{ key, model: "gpt", baked: true }]) },
    });
    await expect(watermarkPreflight(job.id, "p76-w", key)).resolves.toBe("already-baked");

    // Delivered rows are bare URL strings; they count as done too — the stale
    // attempt must not recreate an object the user may have deleted.
    await prisma.job.update({ where: { id: job.id }, data: { images: JSON.stringify([key]) } });
    await expect(watermarkPreflight(job.id, "p76-w", key)).resolves.toBe("already-baked");

    // The lease moved to a peer: this attempt no longer holds the row and must
    // stand down rather than write into it.
    await prisma.job.update({
      where: { id: job.id },
      data: { worker: "p76-peer", images: JSON.stringify([{ key, model: "gpt" }]) },
    });
    await expect(watermarkPreflight(job.id, "p76-w", key)).resolves.toBe("abandoned");
  });
});

describe("pass 76 — a slow reader cannot hold the single export slot forever", () => {
  it("releases at the absolute body lifetime despite pulls under the idle gap", async () => {
    _resetExportSlotForTests();
    const release = acquireExportSlot();
    expect(release).not.toBeNull();
    const res = guardedExportResponse(
      { data: "x".repeat(200_000) },
      release!,
      5_000,
      400,
    );
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await sleep(30);
    // Re-arms the 5s idle deadline; only the absolute lifetime can end it.
    expect((await reader.read()).done).toBe(false);
    await sleep(450);
    const again = acquireExportSlot();
    expect(again).not.toBeNull();
    again!();
    await reader.cancel().catch(() => undefined);
    // The stream was retired; a further read must not resurrect the slot.
    await reader.read().catch(() => undefined);
    const final = acquireExportSlot();
    expect(final).not.toBeNull();
    final!();
    _resetExportSlotForTests();
  });
});
