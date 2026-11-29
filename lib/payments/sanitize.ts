// Redact customer PII from raw payment webhooks before persisting them
// (GDPR/PIPL: PaymentEvent.rawJson must not retain emails, names, addresses,
// card details or payment-method fingerprints).
//
// Strategy: key-based. Any key matching the sensitive pattern is replaced with
// a placeholder, unless it is whitelisted as a safe business field (ids,
// amounts, statuses, timestamps we still need for audit).

const SAFE_KEYS = new Set([
  "id",
  "type",
  "status",
  "action",
  "reason",
  "origin",
  "amount",
  "currency",
  "currencyCode",
  "currency_code",
  "totals",
  "total",
  "subtotal",
  "tax",
  "items",
  "metadata",
  "customData",
  "custom_data",
  "eventId",
  "event_id",
  "notificationId",
  "notification_id",
  "occurredAt",
  "occurred_at",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
  "orderId",
  "order_id",
  "providerOrderId",
  "transactionId",
  "transaction_id",
  "invoiceNumber",
  "invoice_number",
  "invoiceId",
  "invoice_id",
  "subscriptionId",
  "subscription_id",
  "customerId",
  "customer_id",
  "businessId",
  "business_id",
  "productId",
  "product_id",
  "priceId",
  "price_id",
  "itemId",
  "item_id",
  "paymentAttemptId",
  "payment_attempt_id",
  "attemptId",
  "attempt_id",
  "refundAmount",
  "creditAppliedToBalance",
  "credit_applied_to_balance",
  "collectionMode",
  "collection_mode",
  "billingPeriod",
  "billing_period",
  "billingCycle",
  "billing_cycle",
  "checkout",
  "payments",
  "details",
  "lineItems",
  "line_items",
  "links",
]);

const SENSITIVE = /(email|name|phone|address|ip_address|\bip\b|card|billing|payment_method|fingerprint|receipt|cvv|routing|bank|account|last4|exp_month|exp_year|customer_details|customer_email|number|security_code)/i;

// Pseudonymous account references that the default policy KEEPS: an event tied
// to a live Order is reconciled through that order, but these ids are also what
// the provider's dashboard searches by. An event that arrives AFTER the account
// was erased is different (pass 72): its Order row is gone, so per-account
// erasure could not reach the PaymentEvent it is about to write, and these keys
// — checkout puts `metadata.userId` in the provider session, and `customerId`
// names the provider-side customer — became the only lasting pointer to the
// erased person. The webhook passes redactAccountRefs for exactly that case
// (see app/api/webhooks/payment/route.ts); normal events keep them.
const ACCOUNT_REF = /^(?:user_?id|customer_?id)$/i;

export interface SanitizeOptions {
  /** Redact account-linkage ids (used when the event has no Order any more). */
  redactAccountRefs?: boolean;
}

export function sanitizeWebhookPayload(value: unknown, opts: SanitizeOptions = {}): unknown {
  if (Array.isArray(value)) return value.map((v) => sanitizeWebhookPayload(v, opts));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      const accountRef = opts.redactAccountRefs === true && ACCOUNT_REF.test(key);
      out[key] = accountRef
        ? "[REDACTED]"
        : SAFE_KEYS.has(key) || !SENSITIVE.test(key)
          ? sanitizeWebhookPayload(v, opts)
          : "[REDACTED]";
    }
    return out;
  }
  return value;
}
