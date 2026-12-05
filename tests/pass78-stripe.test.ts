import { describe, expect, it } from "vitest";
import { StripeProvider } from "../lib/payments/stripe";

// Pass 78 review, money. Stripe pages `charge.refunds.data` and reports the
// truncation with `refunds.has_more`; the route needs that flag to know a
// reversal outside the page may be missing from its stale-snapshot correction.
// The route-level test (tests/pass78-webhook.test.ts) drives the mock provider,
// so this pins the Stripe EXTRACTION that feeds it.
function providerReturning(event: unknown): StripeProvider {
  const stripe = {
    webhooks: {
      constructEvent: () => event,
    },
  };
  return new StripeProvider({ stripe: stripe as never, webhookSecret: "whsec_test_pass78" });
}

function chargeRefundEvent(hasMore: boolean | undefined) {
  return {
    id: "evt_pass78_stripe",
    type: "charge.refunded",
    data: {
      object: {
        metadata: { orderId: "order_pass78" },
        amount: 999,
        amount_refunded: 999,
        refunds: {
          data: [
            { id: "re_1", amount: 500, status: "succeeded" },
            { id: "re_2", amount: 499, status: "succeeded" },
          ],
          ...(hasMore === undefined ? {} : { has_more: hasMore }),
        },
      },
    },
  };
}

const headers = new Headers({ "stripe-signature": "t=1,v1=deadbeef" });

describe("pass 78 — Stripe refund-list truncation is carried to the route", () => {
  it("marks the snapshot truncated when has_more is true", async () => {
    const event = await providerReturning(chargeRefundEvent(true)).verifyWebhook("{}", headers);
    expect(event).toMatchObject({
      type: "refunded",
      refundListTruncated: true,
      refundIds: ["re_1", "re_2"],
    });
    expect((event as { refundEntries?: unknown[] }).refundEntries).toHaveLength(2);
  });

  it("leaves it measurable when has_more is false or absent", async () => {
    for (const value of [false, undefined]) {
      const event = await providerReturning(chargeRefundEvent(value)).verifyWebhook("{}", headers);
      expect((event as { refundListTruncated?: boolean }).refundListTruncated).not.toBe(true);
    }
  });
});
