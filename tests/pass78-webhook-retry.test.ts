import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Pass 78 review, money. revokeOrderCreditsTx clamps its debit to a snapshot of
// User.credits (a User-row lock there would add a grant→user edge against the
// erasure cascade), and the design explicitly relies on the provider RETRYING
// when a concurrent spend/expiry makes addCreditsTx refuse with
// "insufficient-credits": the transaction rolls back and the retry recomputes.
// fail() maps that message to a 400, and Stripe/Paddle do not retry a 4xx — so
// the refund stayed unapplied (order paid, credits and paid tier kept) while the
// money had already gone back. The webhook must answer 5xx for that one error.
vi.mock("@/lib/ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ledger")>();
  return {
    ...actual,
    revokeOrderCreditsTx: async () => {
      throw new Error("insufficient-credits");
    },
  };
});

const { prisma } = await import("../lib/prisma");
const { POST: webhookPOST } = await import("../app/api/webhooks/payment/route");
const { _setMailerForTests } = await import("../lib/mail");

_setMailerForTests({ send: async () => undefined });

const stamp = Date.now();
let userId = "";
let orderId = "";

beforeAll(async () => {
  process.env.PAYMENT_PROVIDER = "mock";
  const user = await prisma.user.create({
    data: { email: `p78-retry-${stamp}@test.dev`, passwordHash: "x", credits: 900 },
  });
  userId = user.id;
  const order = await prisma.order.create({
    data: {
      userId,
      kind: "pack",
      status: "paid",
      amountUsd: 9,
      credits: 900,
      provider: "mock",
      providerOrderId: `mock_p78_retry_${stamp}`,
      idempotencyKey: `p78-retry-${stamp}`,
    },
  });
  orderId = order.id;
  await prisma.creditGrant.create({
    data: { userId, source: "PURCHASE", amount: 900, remaining: 900, refType: "order", refId: orderId },
  });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: `p78-retry-${stamp}` } } });
  await prisma.$disconnect();
});

describe("pass 78 — a retryable refund failure asks the provider to retry", () => {
  it("answers 5xx for insufficient-credits and leaves the event unpersisted", async () => {
    const eventId = `evt-p78-retry-${stamp}`;
    const res = await webhookPOST(
      new Request("http://localhost/api/webhooks/payment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ eventId, status: "refunded", orderId }),
      }),
    );
    expect(res.status).toBe(500);
    expect(String((await res.json()).error)).toContain("retryable");
    // The whole transaction rolled back: the order is still paid, nothing was
    // revoked, and the delivery was NOT deduped — the provider's retry will
    // recompute against the fresh balance instead of being ACKed as a duplicate.
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.status).toBe("paid");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).credits).toBe(900);
    expect(await prisma.paymentEvent.count({ where: { eventId } })).toBe(0);
  });
});
