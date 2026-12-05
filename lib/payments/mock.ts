import {
  IGNORED_WEBHOOK,
  type CheckoutSession,
  type CreateCheckoutInput,
  type IgnoredWebhook,
  type PaymentProvider,
  type PaymentWebhookEvent,
} from "./types";

// Development shell: fulfills inline in the checkout route (no external call),
// and accepts the legacy JSON webhook format used by tests/demos.
export class MockProvider implements PaymentProvider {
  name = "mock";

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    // /api/checkout fulfills mock orders inline and never calls this, so the URL
    // is not on any live path — it must not point at a route that does not
    // exist (/api/payments/mock/checkout has never been one, so any future flow
    // that did use it would hand the buyer a 404).
    return {
      checkoutUrl: `/studio?paid=1&mockOrder=${input.orderId}`,
      providerSessionId: `mock_${input.orderId}`,
    };
  }

  async verifyWebhook(
    rawBody: string,
    _headers: Headers,
  ): Promise<PaymentWebhookEvent | IgnoredWebhook | null> {
    try {
      const body = JSON.parse(rawBody) as {
        eventId?: string;
        orderId?: string;
        // Provider-side identities the real verifiers emit. Carried through so
        // the route's order-resolution fallback and its unresolved-refund
        // retry budget (keyed on the stable adjustment/transaction id, pass 59)
        // are reachable from tests and demos with the mock provider.
        providerOrderId?: string;
        refundAdjustmentId?: string;
        status?: string;
        fullRefund?: boolean;
        refundAmountUsd?: number;
        refundCumulativeUsd?: number;
        // The snapshot detail the Stripe verifier extracts (pass 71/78). Carried
        // through so the route's stale/truncated-snapshot correction is
        // reachable from tests without faking a signed Stripe delivery.
        refundIds?: string[];
        refundEntries?: Array<{ id?: unknown; amountUsd?: unknown; status?: unknown }>;
        refundListTruncated?: boolean;
        disputedAmountUsd?: number;
        disputeId?: string;
        reinstatedAmountUsd?: number;
        reinstatedDisputeId?: string;
        // Carried through so the route's amount/currency binding is reachable
        // in tests and demos, exactly as the real providers populate it.
        paidAmountUsd?: number;
        collectedAmountUsd?: number;
        currency?: string;
        raw?: unknown;
      };
      if (!body.eventId) return IGNORED_WEBHOOK;
      // The ids the route hands to Prisma must be strings of sane length, not
      // merely truthy (pass 68). This verifier accepts an UNSIGNED body, so on
      // a mock deployment every value here is attacker-chosen:
      // `{"eventId":{}}` or `{"orderId":123}` reached `paymentEvent.findUnique`
      // / `order.findUnique` as a Prisma type error — an unexpected error,
      // masked as a 500 plus a captured incident, from an endpoint that needs
      // no credential. The route now refuses NUL/ill-formed text first
      // (parseJsonBody); this closes the type and length halves. The bounds are
      // generous for real ids (a cuid is 25 chars) and stop an arbitrary string
      // from bloating PaymentEvent, the order's marker arrays or a rate-limit
      // key. A malformed identity is refused outright (null → 400), not
      // silently ignored: the caller sent something no provider would.
      const idString = (v: unknown, max: number): string | undefined =>
        typeof v === "string" && v.length >= 1 && v.length <= max ? v : undefined;
      const eventId = idString(body.eventId, 200);
      if (!eventId) return null;
      for (const [name, max] of [
        ["orderId", 64],
        ["providerOrderId", 200],
        ["refundAdjustmentId", 200],
        ["disputeId", 200],
        ["reinstatedDisputeId", 200],
      ] as const) {
        if (body[name] !== undefined && !idString(body[name], max)) return null;
      }
      return {
        provider: this.name,
        eventId,
        type: body.status === "refunded" ? "refunded" : "paid",
        orderId: body.orderId,
        providerOrderId: typeof body.providerOrderId === "string" ? body.providerOrderId : undefined,
        refundAdjustmentId:
          typeof body.refundAdjustmentId === "string" ? body.refundAdjustmentId : undefined,
        fullRefund: typeof body.fullRefund === "boolean" ? body.fullRefund : undefined,
        refundAmountUsd: typeof body.refundAmountUsd === "number" ? body.refundAmountUsd : undefined,
        refundCumulativeUsd: typeof body.refundCumulativeUsd === "number" ? body.refundCumulativeUsd : undefined,
        refundIds: Array.isArray(body.refundIds)
          ? body.refundIds.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)
          : undefined,
        refundEntries: Array.isArray(body.refundEntries)
          ? body.refundEntries
              .map((r) => ({
                id: typeof r?.id === "string" ? r.id : "",
                amountUsd: typeof r?.amountUsd === "number" ? r.amountUsd : Number.NaN,
                status: typeof r?.status === "string" ? r.status : undefined,
              }))
              .filter((r) => r.id !== "" && Number.isFinite(r.amountUsd))
          : undefined,
        refundListTruncated:
          typeof body.refundListTruncated === "boolean" ? body.refundListTruncated : undefined,
        disputedAmountUsd: typeof body.disputedAmountUsd === "number" ? body.disputedAmountUsd : undefined,
        disputeId: typeof body.disputeId === "string" ? body.disputeId : undefined,
        reinstatedAmountUsd:
          typeof body.reinstatedAmountUsd === "number" ? body.reinstatedAmountUsd : undefined,
        reinstatedDisputeId:
          typeof body.reinstatedDisputeId === "string" ? body.reinstatedDisputeId : undefined,
        paidAmountUsd: typeof body.paidAmountUsd === "number" ? body.paidAmountUsd : undefined,
        collectedAmountUsd:
          typeof body.collectedAmountUsd === "number" ? body.collectedAmountUsd : undefined,
        currency: typeof body.currency === "string" ? body.currency : undefined,
        raw: body.raw ?? body,
      };
    } catch {
      return null;
    }
  }
}
