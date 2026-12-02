import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";

// Pass 75, money lane: a Paddle tax/fee adjustment is not a full refund.
//
// `fullRefund` used to be derived by EXCLUSION — `data.type !== "partial"` —
// so every other documented adjustment type parsed as a FULL refund. Paddle's
// automatic tax-location correction is an ordinary adjustment (`action:
// "refund"`, `status: "approved"`, `type: "tax"`) that returns a few dollars
// of tax; by exclusion it revoked every grant the order funded and dropped the
// paid tier, and every provider retry was then deduped against the now-
// `refunded` order, so nothing could self-correct.
//
// The case below drives the real webhook route with a Paddle-signed body: a
// $2.00 `tax` adjustment against a $49.99 pack must leave the order paid and
// all 6000 credits in place. On the pre-fix code the order flips to `refunded`
// and the grant is zeroed.
const PADDLE_SECRET = "pdl_whsec_p75_tax_test";
const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

const { prisma } = await import("../lib/prisma");
const { _resetPaymentProviderForTests } = await import("../lib/payments");
const { POST: webhookPOST } = await import("../app/api/webhooks/payment/route");

const savedEnv = {
  provider: process.env.PAYMENT_PROVIDER,
  key: process.env.PADDLE_API_KEY,
  secret: process.env.PADDLE_WEBHOOK_SECRET,
  environment: process.env.PADDLE_ENVIRONMENT,
  allowMock: process.env.PAYMENT_ALLOW_MOCK,
};

function paddleSign(payload: string, ts = Math.floor(Date.now() / 1000)): string {
  const h1 = createHmac("sha256", PADDLE_SECRET).update(`${ts}:${payload}`).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

function paddleRequest(payload: string): Request {
  return new Request("http://localhost/api/webhooks/payment", {
    method: "POST",
    headers: { "content-type": "application/json", "paddle-signature": paddleSign(payload) },
    body: payload,
  });
}

function adjustmentBody(
  type: string,
  transactionId: string,
  subtotal: string,
): string {
  // Ids carry the type so the two cases in this file cannot dedupe each other.
  return JSON.stringify({
    event_id: `evt_p75_tax_${type}_${stamp}`,
    event_type: "adjustment.created",
    occurred_at: new Date().toISOString(),
    data: {
      id: `adj_p75_tax_${type}_${stamp}`,
      action: "refund",
      status: "approved",
      type,
      transaction_id: transactionId,
      customer_id: "ctm_p75",
      reason: "tax correction",
      currency_code: "USD",
      items: [],
      totals: {
        subtotal,
        tax: "0",
        total: subtotal,
        fee: "0",
        earnings: "0",
        currency_code: "USD",
        retained_fee: "0",
      },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  });
}

beforeAll(() => {
  process.env.PAYMENT_PROVIDER = "paddle";
  process.env.PADDLE_API_KEY = "pdl_sdbx_p75_dummy";
  process.env.PADDLE_WEBHOOK_SECRET = PADDLE_SECRET;
  process.env.PADDLE_ENVIRONMENT = "sandbox";
  delete process.env.PAYMENT_ALLOW_MOCK;
  _resetPaymentProviderForTests();
});

afterAll(async () => {
  for (const [k, v] of [
    ["PAYMENT_PROVIDER", savedEnv.provider],
    ["PADDLE_API_KEY", savedEnv.key],
    ["PADDLE_WEBHOOK_SECRET", savedEnv.secret],
    ["PADDLE_ENVIRONMENT", savedEnv.environment],
    ["PAYMENT_ALLOW_MOCK", savedEnv.allowMock],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetPaymentProviderForTests();
  await prisma.user.deleteMany({ where: { email: { startsWith: "p75-tax-" } } });
  await prisma.$disconnect();
});

async function paidPack(label: string) {
  const transactionId = `txn_p75_tax_${stamp}_${label}`;
  const user = await prisma.user.create({
    data: {
      email: `p75-tax-${stamp}-${label}@test.dev`,
      passwordHash: "x",
      emailVerified: new Date(),
      credits: 6000,
    },
  });
  const order = await prisma.order.create({
    data: {
      userId: user.id,
      kind: "pack",
      status: "paid",
      amountUsd: 49.99,
      collectedAmountUsd: 49.99,
      credits: 6000,
      provider: "paddle",
      providerOrderId: transactionId,
      idempotencyKey: `p75-tax-${stamp}-${label}`,
      paidAt: new Date(),
    },
  });
  const grant = await prisma.creditGrant.create({
    data: {
      userId: user.id,
      source: "PURCHASE",
      amount: 6000,
      remaining: 6000,
      refType: "order",
      refId: order.id,
    },
  });
  return { user, order, grant, transactionId };
}

describe("pass 75 — a Paddle tax adjustment returns tax, not the whole purchase", () => {
  it("keeps the order paid and the credits in place for a small type=tax return", async () => {
    const { user, order, grant, transactionId } = await paidPack("tax");

    // $2.00 pre-tax, against a $49.99 order.
    const res = await webhookPOST(paddleRequest(adjustmentBody("tax", transactionId, "200")));
    expect(res.status).toBe(200);

    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe("paid");
    expect(after.refundedAmountUsd).toBeCloseTo(2, 2);
    expect((await prisma.creditGrant.findUniqueOrThrow({ where: { id: grant.id } })).remaining).toBe(6000);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(6000);
  });

  it("still treats type=full as a full refund (control)", async () => {
    const { order, transactionId } = await paidPack("full");

    const res = await webhookPOST(paddleRequest(adjustmentBody("full", transactionId, "4999")));
    expect(res.status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("refunded");
    expect(await prisma.creditGrant.count({ where: { refId: order.id, remaining: { gt: 0 } } })).toBe(0);
  });
});
