import { afterAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "crypto";

// Pass 76, money lane. Two cases:
//
//  1. spendCreditsTx judged expiry with `now()` inside a `SELECT … FOR UPDATE`,
//     and the scan node evaluates that expression BEFORE the lock wait. A spend
//     queued behind the expiry sweep (or a refund/clawback) past a grant's
//     deadline still debited it, contradicting "spendability ends at
//     expiresAt". The post-lock re-judgement mirrors pass 73's refund fix.
//  2. The Stripe stale-snapshot correction read `refundedAdjustments` from the
//     order row loaded BEFORE any lock. A `refund.failed` that committed while
//     the delivery waited was invisible, so the stale `charge.refunded`
//     snapshot re-inflated the accumulator and revoked credits for money the
//     merchant kept. The correction must read the markers under the row lock.
const { prisma } = await import("../lib/prisma");
const { spendCreditsTx, grantCreditsTx } = await import("../lib/ledger");

const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const madeEmails: string[] = [];

async function makeUser(label: string, extra: Record<string, unknown> = {}) {
  const email = `p76m-${label}-${stamp}@test.dev`;
  madeEmails.push(email);
  return prisma.user.create({
    data: { email, name: label, passwordHash: "x", emailVerified: new Date(), ...extra },
  });
}

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: madeEmails } } });
  await prisma.$disconnect();
});

// Wait until a transaction is visibly blocked on `table`'s row lock. Makes the
// two races deterministic: the delivery/spend has certainly read its snapshot
// before it blocks, so whatever commits next is post-read (a fixed sleep can
// release the holder before the other transaction even started under CI load,
// turning the regression into a false pass).
//
// The block is observed through pg_stat_activity, not pg_locks: a `FOR UPDATE`
// waiter on a row locked by another transaction waits on that transaction's ID,
// and the ungranted pg_locks entry has `relation = NULL` (probed), so a join to
// pg_class finds nothing. The waiting STATEMENT still names the table.
async function waitForBlockedLock(table: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const needle = `%"${table}"%`;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND wait_event_type = 'Lock'
        AND query LIKE ${needle}
    `;
    if (row.n > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no transaction blocked on ${table}'s row lock`);
}

describe("pass 76 — a spend that waits past a grant's deadline no longer spends it", () => {
  it("re-judges expiry after the lock wait", async () => {
    const user = await makeUser("spend-expiry", { credits: 10 });
    const deadline = new Date(Date.now() + 4_000);
    const grant = await prisma.creditGrant.create({
      data: { userId: user.id, source: "PURCHASE", amount: 10, remaining: 10, expiresAt: deadline },
    });

    // Hold the grant row, so the spend's SELECT waits. Its `now()` is the
    // transaction's start (before the deadline); the post-lock statement is the
    // one that sees the deadline pass.
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const options = { timeout: 20_000, maxWait: 20_000 };
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "CreditGrant" WHERE id = ${grant.id} FOR UPDATE`;
      markLocked();
      await gate;
    }, options);
    await locked;

    const attempt = prisma.$transaction((tx) => spendCreditsTx(tx, user.id, 5), options);
    // Its SELECT is now queued behind the holder; let the deadline cross.
    await waitForBlockedLock("CreditGrant");
    await new Promise((r) => setTimeout(r, Math.max(0, deadline.getTime() - Date.now() + 300)));
    release();
    await holder;

    const outcome = await attempt.then(
      () => null,
      (e: unknown) => e,
    );
    // Pre-fix: the rows were returned as live and 5 credits were consumed.
    expect(outcome).toBeInstanceOf(Error);
    expect(String((outcome as Error).message)).toMatch(/insufficient-credits/);
    expect((await prisma.creditGrant.findUniqueOrThrow({ where: { id: grant.id } })).remaining).toBe(10);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(10);
  }, 30_000);
});

describe("pass 76 — a reversal committed during the wait is seen before the snapshot is applied", () => {
  const WEBHOOK_SECRET = "whsec_p76_route_secret";
  const saved = {
    provider: process.env.PAYMENT_PROVIDER,
    key: process.env.STRIPE_SECRET_KEY,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  };

  function stripeRequest(body: Record<string, unknown>): NextRequest {
    const payload = JSON.stringify(body);
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${payload}`).digest("hex");
    return new NextRequest("http://localhost/api/webhooks/payment", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` },
      body: payload,
    });
  }
  function event(type: string, object: Record<string, unknown>) {
    return {
      id: `evt_p76_${stamp}_${Math.random().toString(36).slice(2)}`,
      object: "event",
      type,
      data: { object },
    };
  }

  it("keeps the order paid when refund.failed commits while charge.refunded waits", async () => {
    process.env.PAYMENT_PROVIDER = "stripe";
    process.env.STRIPE_SECRET_KEY = "sk_test_p76_dummy";
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const { _resetPaymentProviderForTests } = await import("../lib/payments");
    _resetPaymentProviderForTests();
    const { POST } = await import("../app/api/webhooks/payment/route");

    const user = await makeUser("stripe-stale-race");
    const order = await prisma.order.create({
      data: {
        userId: user.id,
        kind: "pack",
        status: "paid",
        amountUsd: 49.99,
        collectedAmountUsd: 49.99,
        credits: 6000,
        provider: "stripe",
        providerOrderId: `pi_p76_${stamp}_${Math.random().toString(36).slice(2)}`,
        idempotencyKey: `p76-${stamp}-${Math.random().toString(36).slice(2)}`,
        paidAt: new Date(),
        // The accumulator already holds a refund that a later delivery reversed.
        refundedAmountUsd: 49.99,
      },
    });
    await prisma.$transaction((tx) =>
      grantCreditsTx(tx, user.id, "PURCHASE", 6000, null, "order", order.id),
    );
    const pi = order.providerOrderId as string;
    const refundId = `re_p76_${stamp}`;

    // Hold the order row so the delivery's initial read (markers WITHOUT the
    // reversal) happens before the reversal commits, and its write waits.
    let markLocked!: () => void;
    const locked = new Promise<void>((r) => (markLocked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const options = { timeout: 20_000, maxWait: 20_000 };
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      markLocked();
      await gate;
      // The sibling `refund.failed` delivery lands here: subtract the refund
      // and record its reversal marker.
      await tx.$executeRaw`
        UPDATE "Order"
        SET "refundedAmountUsd" = GREATEST("refundedAmountUsd" - 49.99, 0),
            "refundedAdjustments" = array_append("refundedAdjustments", ${`${refundId}:reversed`})
        WHERE id = ${order.id}
      `;
    }, options);
    await locked;

    const delivery = POST(
      stripeRequest(
        event("charge.refunded", {
          amount: 4999,
          amount_refunded: 4999,
          payment_intent: pi,
          refunds: { data: [{ id: refundId, amount: 4999, status: "succeeded" }] },
        }),
      ),
    );
    // Wait until the delivery is visibly blocked on the order row: its initial
    // read (the pre-reversal markers) has certainly happened; commit the
    // reversal under the lock.
    await waitForBlockedLock("Order");
    release();
    await holder;
    const res = await delivery;
    expect(res.status).toBe(200);

    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    // Pre-fix: GREATEST re-applied the stale 49.99 snapshot, the promotion
    // block saw the full basis, and the order was refunded with every credit
    // revoked for money the merchant kept.
    expect(after.refundedAmountUsd).toBe(0);
    expect(after.status).toBe("paid");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(6000);
    expect(await prisma.creditGrant.count({ where: { userId: user.id, remaining: { gt: 0 } } })).toBe(1);
  }, 45_000);

  afterAll(async () => {
    const { _resetPaymentProviderForTests } = await import("../lib/payments");
    _resetPaymentProviderForTests();
    for (const [k, v] of [
      ["PAYMENT_PROVIDER", saved.provider],
      ["STRIPE_SECRET_KEY", saved.key],
      ["STRIPE_WEBHOOK_SECRET", saved.secret],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
});
