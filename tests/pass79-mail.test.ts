import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import Redis from "ioredis";
import type { Mailer } from "../lib/mail";

// Pass 79, auth mail. Two defects in the ceiling added by passes 77/78:
//
//  1. An attacker owning many catch-all addresses could spend the whole global
//     notice slice with their own password resets / 2FA toggles and then bind a
//     second factor to a stolen account without the owner being told — the
//     notice exists for exactly the attacker-holds-the-password case. A change
//     notice cannot be triggered without the password or a live session with
//     password re-auth, so it is not the anonymous mail-bomb shape the global
//     valve bounds; the per-recipient claim is now the binding bound, and the
//     notice is sent even when the slice is full (the overrun is reported).
//  2. `max(1, …)` on each of the three shares meant AUTH_MAIL_HOURLY_LIMIT=1
//     delivered up to three mails an hour: reset + verify + notice all got one
//     slot. Below 3 the whole allowance now goes to password recovery.
const {
  reserveAuthMailSend,
  reserveNoticeSend,
  sendTwoFactorStateEmail,
  _setMailerForTests,
  _resetMailAttemptForTests,
  lastMailAttempt,
} = await import("../lib/mail");

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
const stamp = Date.now();
const keys = ["rl:authmail:reset", "rl:authmail:verify", "rl:authmail:notice"];
const limitWas = process.env.AUTH_MAIL_HOURLY_LIMIT;

async function clearBudgets() {
  await redis.del(...keys);
}

afterEach(async () => {
  if (limitWas === undefined) delete process.env.AUTH_MAIL_HOURLY_LIMIT;
  else process.env.AUTH_MAIL_HOURLY_LIMIT = limitWas;
  _setMailerForTests(null);
  _resetMailAttemptForTests();
  await clearBudgets();
});

afterAll(async () => {
  await redis.quit();
});

describe("pass 79 — the mail ceiling is the operator's number", () => {
  it("does not turn AUTH_MAIL_HOURLY_LIMIT=1 into three streams of one", async () => {
    process.env.AUTH_MAIL_HOURLY_LIMIT = "1";
    await clearBudgets();
    // Below 3 the whole allowance is password recovery: the stream a locked-out
    // user needs. Before the fix all three shares were max(1, …) = 1, so this
    // delivered one reset, one verification and one notice in the same hour.
    expect(await reserveAuthMailSend("reset")).toBe(true);
    expect(await reserveAuthMailSend("verify")).toBe(false);
    expect(await reserveAuthMailSend("notice")).toBe(false);
    // The recovery share itself is still one per window, not unlimited.
    expect(await reserveAuthMailSend("reset")).toBe(false);
  });

  it("still gives recovery the slot at AUTH_MAIL_HOURLY_LIMIT=2", async () => {
    process.env.AUTH_MAIL_HOURLY_LIMIT = "2";
    await clearBudgets();
    expect(await reserveAuthMailSend("reset")).toBe(true);
    expect(await reserveAuthMailSend("reset")).toBe(true);
    expect(await reserveAuthMailSend("verify")).toBe(false);
  });
});

describe("pass 79 — a full notice slice cannot silence a security change", () => {
  it("sends change notices over a full login-alert slice, once per recipient", async () => {
    // Total 6 → notice share 1. A login-abuse alert fills the slice (the
    // unauthenticated-trigger valve); change notices are outside it.
    process.env.AUTH_MAIL_HOURLY_LIMIT = "6";
    await clearBudgets();
    expect(await reserveAuthMailSend("notice")).toBe(true);
    const send = vi.fn().mockResolvedValue({});
    _setMailerForTests({ send } as unknown as Mailer);
    _resetMailAttemptForTests();

    const a = `p79-notice-a-${stamp}@test.dev`;
    const b = `p79-notice-b-${stamp}@test.dev`;

    await sendTwoFactorStateEmail(a, true);
    expect(send).toHaveBeenCalledTimes(1);

    // The login-alert slice is full, but b's warning is the only signal of a
    // hostile authenticator binding. Pre-fix this call returned without sending.
    await sendTwoFactorStateEmail(b, true);
    expect(send).toHaveBeenCalledTimes(2);

    // The per-recipient claim is what bounds the change-notice lane: a second
    // notice to the same mailbox inside the window is refused, visibly.
    await sendTwoFactorStateEmail(a, false);
    expect(send).toHaveBeenCalledTimes(2);
    const last = lastMailAttempt();
    expect(last?.ok).toBe(false);
    expect(last?.subject).toContain("suppressed");
    expect(last?.to).toBe(a);

    // Change notices neither spend nor inflate the login-alert slice.
    expect(Number(await redis.get("rl:authmail:notice"))).toBe(1);
  });

  it("keeps the recipient claim per address, case-insensitively", async () => {
    process.env.AUTH_MAIL_HOURLY_LIMIT = "3000";
    await clearBudgets();
    const victim = `p79-notice-victim-${stamp}@test.dev`;
    expect(await reserveNoticeSend(victim)).toBe(true);
    expect(await reserveNoticeSend(victim.toUpperCase())).toBe(false);
    // A different address is unaffected by the first claim.
    expect(await reserveNoticeSend(`p79-notice-other-${stamp}@test.dev`)).toBe(true);
  });
});
