import { afterAll, describe, expect, it } from "vitest";
import Redis from "ioredis";
import { NextRequest } from "next/server";

// Pass 78 review, auth mail. The notice stream (2FA on/off, password changed)
// is one global counter, and one account could exhaust it by looping its own
// 2FA enable/disable — about ten notices a minute through the two routes — and
// then a victim's "2FA was enabled" warning was silently skipped. The fix gives
// each RECIPIENT at most one slot per window.
//
// Pass 79 changed the global half: a full slice no longer suppresses the notice
// at all (an attacker owning many addresses could spend it and silence a
// victim's change warning); the recipient claim is the binding bound.
const { reserveAuthMailSend, reserveNoticeSend } = await import("../lib/mail");

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
const stamp = Date.now();
const noticeKey = "rl:authmail:notice";

afterAll(async () => {
  await redis.del(noticeKey);
  await redis.quit();
});

describe("pass 78 — security notices are fair per recipient", () => {
  it("gives one address one notice and leaves the slice to another", async () => {
    const limitWas = process.env.AUTH_MAIL_HOURLY_LIMIT;
    process.env.AUTH_MAIL_HOURLY_LIMIT = "3000"; // notice slice = 500
    await redis.del(noticeKey);
    try {
      const a = `p78-notice-a-${stamp}@test.dev`;
      const b = `p78-notice-b-${stamp}@test.dev`;
      expect(await reserveNoticeSend(a)).toBe(true);
      // The same mailbox in another casing is the same recipient, and the
      // second notice in the window must not spend another global slot.
      expect(await reserveNoticeSend(a.toUpperCase())).toBe(false);
      // Another recipient is unaffected by the first one's claim.
      expect(await reserveNoticeSend(b)).toBe(true);
    } finally {
      if (limitWas === undefined) delete process.env.AUTH_MAIL_HOURLY_LIMIT;
      else process.env.AUTH_MAIL_HOURLY_LIMIT = limitWas;
      await redis.del(noticeKey);
    }
  });

  it("a full global slice no longer silences a change notice, but the recipient claim still binds", async () => {
    const limitWas = process.env.AUTH_MAIL_HOURLY_LIMIT;
    // Total 6 → notice share 1. A login-abuse alert fills the slice; pass 79
    // then sends change notices regardless (they are outside the global valve,
    // which exists for unauthenticated mail-bomb shapes).
    process.env.AUTH_MAIL_HOURLY_LIMIT = "6";
    await redis.del(noticeKey);
    try {
      expect(await reserveAuthMailSend("notice")).toBe(true);
      const c = `p78-notice-c-${stamp}@test.dev`;
      const d = `p78-notice-d-${stamp}@test.dev`;
      expect(await reserveNoticeSend(c)).toBe(true);
      // The global slot is full; d is still told (pass 79).
      expect(await reserveNoticeSend(d)).toBe(true);
      // ...but the per-recipient claim is the bound: d is not told twice.
      expect(await reserveNoticeSend(d)).toBe(false);
      // Raising the global limit does not grant a second notice to d this hour.
      process.env.AUTH_MAIL_HOURLY_LIMIT = "3000";
      expect(await reserveNoticeSend(d)).toBe(false);
      // Change notices neither spend nor inflate the login-alert slice.
      expect(Number(await redis.get(noticeKey))).toBe(1);
    } finally {
      if (limitWas === undefined) delete process.env.AUTH_MAIL_HOURLY_LIMIT;
      else process.env.AUTH_MAIL_HOURLY_LIMIT = limitWas;
      await redis.del(noticeKey);
    }
  });

  // The next-auth `_log` action is an unauthenticated write to the container
  // log: its default handler prints `[next-auth][error][<attacker text>]`, so an
  // anonymous caller could forge or bury the lines an incident is read from.
  // The wrapper answers 204 and never delegates it.
  it("does not delegate next-auth's unauthenticated _log action", async () => {
    const { POST } = await import("../app/api/auth/[...nextauth]/route");
    const req = new NextRequest("http://localhost/api/auth/_log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ level: "error", code: "forged-operator-line", message: "x" }),
    });
    const res = await POST(req, { params: Promise.resolve({ nextauth: ["_log"] }) });
    expect(res.status).toBe(204);
  });
});
