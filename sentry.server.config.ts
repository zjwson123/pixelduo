import * as Sentry from "@sentry/nextjs";
import { scrubSentryEvent } from "./lib/sentry-scrub";
import { redactSensitive } from "./lib/redact";
import { numberFromEnv } from "./lib/runtime-env";

// All Sentry integration is a no-op unless SENTRY_DSN is set, so local dev
// and CI stay free of external dependencies.
const dsn = process.env.SENTRY_DSN;

export const isSentryEnabled = Boolean(dsn);

if (isSentryEnabled) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? "development",
    tracesSampleRate: numberFromEnv(process.env.SENTRY_TRACES_SAMPLE_RATE, 0.1),
    release: process.env.SENTRY_RELEASE,
    // Do not capture request BODIES at all (pass 78). The default Http
    // integration patches the Node request and keeps up to 10 KB of every
    // incoming body (`maxRequestBodySize` defaults to "medium"), and the
    // RequestData integration copies it onto the event unconditionally —
    // `dataCollection.httpBodies` gates collection elsewhere, not this path.
    // Every credential-bearing route (register, reset-password, account/delete,
    // 2FA, edit) puts a plaintext password or a live single-use token in that
    // body, and a captured error would ship it to the event store. The
    // scrubber in lib/sentry-scrub.ts strips request.data/cookies/secret
    // headers before send as the second layer; this is the first — nothing is
    // read into process memory in the first place. `integrations` as a
    // function receives the defaults (passing an array would ADD to them).
    integrations: (integrations) =>
      integrations.map((integration) =>
        integration.name === "Http"
          ? // @sentry/nextjs replaces the Node default with its own
            // httpIntegration({ disableIncomingRequestSpans: true }) — Next
            // instruments incoming requests itself. Preserve that flag here;
            // replacing the integration without it double-counts spans.
            Sentry.httpIntegration({
              disableIncomingRequestSpans: true,
              maxIncomingRequestBodySize: "none",
            })
          : integration,
      ),
    // The request URL reaches events with its query string intact, and the
    // query string of /reset-password and /verify-email is an account-takeover
    // credential — see lib/sentry-scrub.ts. The redactor is the server-side
    // half: the SDK's default integrations ship uncaught errors and console
    // output as events/breadcrumbs without passing captureError, so configured
    // provider credentials in that text are masked here (pass 52).
    beforeSend: (event) => scrubSentryEvent(event, redactSensitive),
    beforeSendTransaction: (event) => scrubSentryEvent(event, redactSensitive),
  });
}
