import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { POST as webhookPOST } from "../app/api/webhooks/payment/route";
import { _setMailerForTests, type Mailer } from "../lib/mail";

// Pass 78 review, money. Stripe pages `charge.refunds.data` (10 at a time) and
// says whether it truncated with `refunds.has_more`. The route's stale-snapshot
// correction subtracts the refunds the payload names that this order recorded as
// reversed; a reversed refund OUTSIDE the page was invisible to both that
// subtraction and the all-reversed check, so the stale cumulative total went in
// through GREATEST() and the order was promoted to `refunded` — credits and paid
// tier revoked for money the merchant kept. A truncated list must be treated as
// unmeasurable: ignore the snapshot when the order has any reversal marker,
// apply it when it has none.
_setMailerForTests({ send: async () => undefined } as Mailer);

const stamp = Date.now();
let seq = 0;

beforeAll(() => {
  process.env.PAYMENT_PROVIDER = "mock";
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: `p78-webhook-${stamp}-` } } });
  await prisma.$disconnect();
});

function webhookRequest(body: unknown): Request {
  return new Request("http://localhost/api/webhooks/payment", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function paidOrder(opts: { credits: number; amountUsd: number; reversed?: string[] }) {
  const n = seq++;
  const user = await prisma.user.create({
    data: {
      email: `p78-webhook-${stamp}-${n}@test.dev`,
      passwordHash: "x",
      credits: opts.credits,
    },
  });
  const order = await prisma.order.create({
    data: {
      userId: user.id,
      kind: "pack",
      status: "paid",
      amountUsd: opts.amountUsd,
      credits: opts.credits,
      provider: "mock",
      providerOrderId: `mock_p78_${stamp}_${n}`,
      idempotencyKey: `p78-webhook-${stamp}-${n}`,
      refundedAdjustments: opts.reversed ?? [],
    },
  });
  await prisma.creditGrant.create({
    data: {
      userId: user.id,
      source: "PURCHASE",
      amount: opts.credits,
      remaining: opts.credits,
      refType: "order",
      refId: order.id,
    },
  });
  return { user, order };
}

const snapshot = (orderId: string) => ({
  eventId: `evt-p78-${stamp}-${seq++}`,
  status: "refunded",
  orderId,
  refundCumulativeUsd: 9.99,
  refundIds: ["r1"],
  refundEntries: [{ id: "r1", amountUsd: 9.99, status: "succeeded" }],
  refundListTruncated: true,
  fullRefund: true,
});

describe("pass 78 — a truncated Stripe refund snapshot is not measurable", () => {
  it("ignores it when the order recorded a reversed refund the page may hide", async () => {
    const { user, order } = await paidOrder({ credits: 999, amountUsd: 9.99, reversed: ["r1:reversed"] });
    const res = await webhookPOST(webhookRequest(snapshot(order.id)));
    expect(res.status).toBe(200);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    // The snapshot named only r1, and r1's money came back: applying the total
    // would have revoked credits for money the merchant kept.
    expect(after.status).toBe("paid");
    expect(after.refundedAmountUsd).toBe(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(999);
    expect(
      (await prisma.creditGrant.findFirstOrThrow({ where: { userId: user.id } })).remaining,
    ).toBe(999);
  });

  it("still applies it when the order has no reversal markers", async () => {
    const { user, order } = await paidOrder({ credits: 999, amountUsd: 9.99 });
    const res = await webhookPOST(webhookRequest(snapshot(order.id)));
    expect(res.status).toBe(200);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe("refunded");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(0);
    expect(
      (await prisma.creditGrant.findFirstOrThrow({ where: { userId: user.id } })).remaining,
    ).toBe(0);
  });
});
