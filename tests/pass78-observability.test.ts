import { describe, expect, it } from "vitest";
import { scrubSentryEvent } from "../lib/sentry-scrub";
import { redactSensitive } from "../lib/redact";

// Pass 78, observability. Sentry's RequestData integration attaches the whole
// normalized request to an event: the raw body (`request.data`), every parsed
// cookie, and `request.headers` verbatim. Credential-bearing routes put a
// plaintext password or a live single-use token in that body, and the
// next-auth session cookie is a full session credential. The SDK's
// `sendDefaultPii` default does not remove these (include.data is true
// unconditionally), and the value-shaped scrubbers knew no JWT/cookie shape.
//
// The server config now disables body capture at the source; these tests pin
// the second layer, which also has to work on the edge/browser configs where
// no `redactValue` is passed.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLWJ5dGVz";

function event() {
  return {
    request: {
      method: "POST",
      url: "https://app.example/api/account/delete?token=live-query-token",
      data: '{"password":"hunter2","token":"live-reset-token"}',
      cookies: {
        "__Host-next-auth.session-token": JWT,
        "next-auth.csrf-token": "csrf-secret-value",
      },
      headers: {
        cookie: `__Host-next-auth.session-token=${JWT}; next-auth.csrf-token=csrf-secret-value`,
        authorization: "Bearer pd_live_abcdefghijkl",
        "content-type": "application/json",
        "user-agent": "probe/1",
      },
    },
    spans: [{ data: { "http.request.body.data": '{"password":"hunter2"}' } }],
    breadcrumbs: [{ message: `sent cookie __Host-next-auth.session-token=${JWT}` }],
  };
}

describe("pass 78 — request credentials never reach the event store", () => {
  it("removes the body, cookies and secret headers on both scrubber paths", () => {
    for (const redactor of [redactSensitive, undefined]) {
      const out = scrubSentryEvent(event(), redactor) as ReturnType<typeof event>;
      const json = JSON.stringify(out);
      expect(json, `redactor=${Boolean(redactor)}`).not.toContain("hunter2");
      expect(json).not.toContain("live-reset-token");
      expect(json).not.toContain("live-query-token");
      expect(json).not.toContain(JWT);
      expect(json).not.toContain("csrf-secret-value");
      expect(json).not.toContain("pd_live_abcdefghijkl");
      // ...while what makes a report useful is still there.
      expect(out.request.method).toBe("POST");
      expect(out.request.headers["content-type"]).toBe("application/json");
      expect(out.request.headers["user-agent"]).toBe("probe/1");
    }
  });

  it("masks the body attribute a transaction would carry", () => {
    const out = scrubSentryEvent(event()) as ReturnType<typeof event>;
    expect(out.spans[0].data["http.request.body.data"]).toBe("[Filtered]");
  });

  it("masks a JWT or cookie pair wherever it appears, even with no redactor", () => {
    expect(scrubSentryEvent({ message: `token ${JWT}` })).toMatchObject({
      message: "token [Filtered]",
    });
    expect(
      scrubSentryEvent({ message: `cookie __Host-next-auth.session-token=${JWT}; next-auth.csrf-token=x` }),
    ).toMatchObject({ message: "cookie [Filtered]; [Filtered]" });
  });

  it("masks the shapes in server-side text as well", () => {
    expect(redactSensitive(`session ${JWT}`)).not.toContain("eyJ");
    expect(redactSensitive("cookie __Host-next-auth.session-token=abc123")).toContain("[REDACTED]");
    // Ordinary prose is untouched.
    expect(redactSensitive("marker public-marker-abcdefgh ok")).toContain("public-marker-abcdefgh");
  });
});
