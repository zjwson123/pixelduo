import { afterAll, describe, expect, it } from "vitest";
import Redis from "ioredis";
import { NextRequest } from "next/server";

// Pass 78 review, auth mail. The notice stream (2FA on/off, password changed)
// is one global counter, and one account could exhaust it by looping its own
// 2FA enable/disable — about ten notices a minute through the two routes — and
// then a victim's "2FA was enabled" warning was silently skipped. The fix gives
// each RECIPIENT at most one slot per window, and peeks the global budget
// before spending that claim so a full bucket cannot burn it.
const { reserveNoticeSend } = await import("../lib/mail");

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

  it("does not spend the recipient claim when the global slice is already full", async () => {
    const limitWas = process.env.AUTH_MAIL_HOURLY_LIMIT;
    // Total 6 → recovery 2, notice 1, verification 3. One notice fills the
    // slice, so the next recipient is refused.
    process.env.AUTH_MAIL_HOURLY_LIMIT = "6";
    await redis.del(noticeKey);
    try {
      const c = `p78-notice-c-${stamp}@test.dev`;
      const d = `p78-notice-d-${stamp}@test.dev`;
      expect(await reserveNoticeSend(c)).toBe(true);
      expect(await reserveNoticeSend(d)).toBe(false);
      // ...but d's own claim was NOT consumed by that refusal: once the window
      // has room, d still gets its notice. This is the ordering the fix needs —
      // a victim toggled during an unrelated flood must not lose the hour.
      process.env.AUTH_MAIL_HOURLY_LIMIT = "3000";
      expect(await reserveNoticeSend(d)).toBe(true);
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
