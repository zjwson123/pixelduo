import { describe, expect, it } from "vitest";
import { sanitizeWebhookPayload } from "../lib/payments/sanitize";

describe("sanitizeWebhookPayload", () => {
  it("redacts customer PII but keeps business fields", () => {
    const out = sanitizeWebhookPayload({
      event_id: "evt_1",
      event_type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          client_reference_id: "order_1",
          amount_total: 1999,
          currency: "usd",
          status: "complete",
          customer_details: { email: "user@example.com", name: "Ada Lovelace" },
          payment_method_details: { card: { last4: "4242", exp_month: 12, exp_year: 2030, fingerprint: "fp_abc" } },
          billing_details: { address: { city: "London", postal_code: "SW1A" } },
          receipt_url: "https://pay.stripe.com/receipts/abc?email=user%40example.com",
        },
      },
      metadata: { orderId: "order_1" },
    });
    const json = JSON.stringify(out);
    expect(json).not.toContain("user@example.com");
    expect(json).not.toContain("Ada Lovelace");
    expect(json).not.toContain("4242");
    expect(json).not.toContain("fp_abc");
    expect(json).not.toContain("SW1A");
    expect(json).toContain("order_1");
    expect(json).toContain("evt_1");
    expect(json).toContain("1999");
    expect((out as { data: { object: { status: string } } }).data.object.status).toBe("complete");
  });

  it("recurses into arrays", () => {
    const out = sanitizeWebhookPayload({
      items: [
        { id: "itm_1", price: { unit_price: { amount: "800" } } },
        { id: "itm_2", customer_email: "a@b.c" },
      ],
    });
    expect(JSON.stringify(out)).not.toContain("a@b.c");
    expect(JSON.stringify(out)).toContain("itm_1");
  });

  it("redacts account-linkage ids only for an event whose Order is gone", () => {
    // Pass 72: a refund webhook that arrives AFTER the account was erased has
    // no Order row, so the per-account PaymentEvent cleanup can never reach the
    // row this event is about to write. The provider session's metadata.userId
    // (checkout) and customerId were the only lasting pointer to the person.
    const raw = {
      event_id: "evt_refund_1",
      orderId: "order_deleted",
      customerId: "cus_1",
      amount: 1999,
      metadata: { userId: "user_1", orderId: "order_deleted" },
      data: { object: { id: "re_1", metadata: { user_id: "user_1" } } },
    };
    const orphan = sanitizeWebhookPayload(raw, { redactAccountRefs: true });
    const orphanJson = JSON.stringify(orphan);
    expect(orphanJson).not.toContain("user_1");
    expect(orphanJson).not.toContain("cus_1");
    // Still auditable: the order/provider ids and the amount survive.
    expect(orphanJson).toContain("order_deleted");
    expect(orphanJson).toContain("evt_refund_1");
    expect(orphanJson).toContain("1999");

    // A live order keeps the ids the provider dashboard reconciles by; the
    // erasure walk deletes this event with its order.
    const attached = sanitizeWebhookPayload(raw);
    expect(JSON.stringify(attached)).toContain("user_1");
    expect(JSON.stringify(attached)).toContain("cus_1");
  });
});
