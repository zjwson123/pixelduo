import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Mailer } from "../lib/mail";

// Pass 75, request-plumbing lane. Two cases:
//
//  1. POST /api/account/export bounds rows per table but not BYTES. A heavy
//     account's Job.prompt (up to 4000 chars) and Image.prompt (2000) rows are
//     tens of MB of strings before JSON.stringify and the response-body copy,
//     and the route's 3-per-hour limiter is a window COUNT — three calls may
//     run in the same instant. One export at a time per process is the ceiling
//     (lib/export-guard.ts); the second caller gets the retryable 429 without
//     spending its hourly allowance, and the slot returns on every path.
//  2. The operator feedback mail interpolated `plan` RAW while the sibling
//     webhook builder already flattened it. User.plan is a closed catalog id
//     today, but the two channels must not disagree about the same value: a
//     line separator in it started an unprefixed line in the block the
//     operator triages from.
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
const { _resetExportSlotForTests, acquireExportSlot } = await import("../lib/export-guard");
const { _setMailerForTests, sendFeedbackEmail } = await import("../lib/mail");
const { POST: exportPOST } = await import("../app/api/account/export/route");

afterAll(async () => {
  _setMailerForTests(null);
  _resetExportSlotForTests();
  await prisma.user.deleteMany({ where: { email: { startsWith: "p75-export-" } } });
  await prisma.$disconnect();
});

afterEach(() => {
  _resetExportSlotForTests();
  _setMailerForTests(null);
  getServerSession.mockReset();
});

describe("pass 75 — one account export may be materialized at a time", () => {
  it("holds the slot against a second acquisition and releases idempotently", () => {
    _resetExportSlotForTests();
    const release = acquireExportSlot();
    expect(release).not.toBeNull();
    // The second caller is refused while the first is preparing.
    expect(acquireExportSlot()).toBeNull();
    release!();
    // A `finally` after an early return can run twice; it must not free a slot
    // the next caller now owns.
    release!();
    const again = acquireExportSlot();
    expect(again).not.toBeNull();
    again!();
  });

  it("answers the second concurrent export with a retryable 429 before any query", async () => {
    const user = await prisma.user.create({
      data: { email: `p75-export-${Date.now()}@test.dev`, passwordHash: "x", emailVerified: new Date() },
    });
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: false },
    });

    const release = acquireExportSlot();
    expect(release).not.toBeNull();
    const res = await exportPOST(
      new Request("http://localhost/api/account/export", { method: "POST" }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("5");
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/^export-busy:/);

    // The slot is still held by the first caller, not stolen by the refusal.
    expect(acquireExportSlot()).toBeNull();
    release!();
    // With the slot free the same request gets past the guard (and past auth).
    const okRes = await exportPOST(
      new Request("http://localhost/api/account/export", { method: "POST" }),
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; data?: { user?: { id?: string } } };
    expect(okBody.ok).toBe(true);
    expect(okBody.data?.user?.id).toBe(user.id);
  });

  it("holds the slot until the response body has been consumed (pass 76)", async () => {
    const user = await prisma.user.create({
      data: { email: `p75-export-hold-${Date.now()}@test.dev`, passwordHash: "x", emailVerified: new Date() },
    });
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: false },
    });
    _resetExportSlotForTests();

    const res = await exportPOST(
      new Request("http://localhost/api/account/export", { method: "POST" }),
    );
    expect(res.status).toBe(200);
    // The handler has returned, but the serialized body is still behind the
    // Response. Pre-fix the `finally` had already freed the single slot, so a
    // second caller could build another tens-of-MB body beside this one.
    expect(acquireExportSlot()).toBeNull();
    await res.text();
    const again = acquireExportSlot();
    expect(again).not.toBeNull();
    again!();
  });
});

describe("pass 75 — the operator feedback mail cannot be given a second line through plan", () => {
  it("flattens the plan id the same way the webhook builder does", async () => {
    const sent: Array<{ text: string }> = [];
    _setMailerForTests({
      send: async (_to: string, _subject: string, text: string) => {
        sent.push({ text });
      },
    } as Mailer);

    await sendFeedbackEmail({
      ref: "p75-ref",
      category: "bug",
      message: "hello",
      email: "reporter@test.dev",
      plan: "starter\ninjected: yes",
    });

    expect(sent).toHaveLength(1);
    const text = sent[0].text;
    // The old line would have produced a fresh, unprefixed "injected:" line in
    // the machine block the operator reads for ref/from/plan/agent.
    expect(text).not.toMatch(/^injected:/m);
    expect(text).toContain("plan:     starter injected: yes");
  });
});
