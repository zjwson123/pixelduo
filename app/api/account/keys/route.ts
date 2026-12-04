import { z } from "zod";
import { Prisma } from "@prisma/client";
import { ApiError, enforceUserRateLimit, fail, ok, parseJsonBody, readBodyCapped, requireVerifiedUser, requireVerifiedUserSession, zodMessage, tooLarge } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { ADMIN_TX_OPTIONS } from "@/lib/admin-guard";
import { passwordReauthRefusal } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { createApiKey, pruneRevokedApiKeys } from "@/lib/apikey";
import {
  verifyTotp,
  useBackupCode,
  twoFactorLockStatus,
  recordTwoFactorFailure,
  clearTwoFactorFailures,
  claimTotpCode,
  TWOFA_LOCKED_ERROR,
} from "@/lib/twofa";
import {
  reservePasswordReauth,
  alertPasswordReauthAbuse,
  refundPasswordReauth,
} from "@/lib/login-guard";
import bcrypt from "bcryptjs";

const schema = z.object({
  name: z.string().min(1).max(60).optional(),
  password: z.string().min(1).max(100),
  token: z.string().min(6).max(20).optional(),
  backupCode: z.string().min(8).max(40).optional(),
});

// List the current user's API keys (display info only — raw key is never
// retrievable after creation).
export async function GET() {
  try {
    const userId = await requireVerifiedUser();
    // The one authenticated read left without its own budget when its siblings
    // got one: each call costs a sessionVersion read plus a key scan, and the
    // only thing bounding it was the middleware's per-IP bucket, which IP
    // rotation lifts. Same treatment as ledger / gallery / orders / me.
    const listLimited = await enforceUserRateLimit(userId, "apikey-list", 60, 60_000);
    if (listLimited) return fail(listLimited);
    // Two reads, two bounds. Active keys are capped by MAX_ACTIVE_KEYS and must
    // NEVER be clipped: those rows are the only place the console can render a
    // revoke button, and an account can hold old active keys while minting and
    // revoking newer ones — a single `take` over both sets would then hide a
    // live credential from the UI while the cap still counts it. Revoked rows
    // are bounded because a pre-fix account can carry a long tail; pruning
    // retires it in batches on the next mint (lib/apikey.ts).
    const keySelect = {
      id: true,
      name: true,
      prefix: true,
      revokedAt: true,
      lastUsedAt: true,
      createdAt: true,
    } as const;
    const [active, revoked] = await Promise.all([
      prisma.apiKey.findMany({ where: { userId, revokedAt: null }, orderBy: { createdAt: "desc" }, select: keySelect }),
      prisma.apiKey.findMany({
        where: { userId, revokedAt: { not: null } },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: keySelect,
      }),
    ]);
    const keys = [...active, ...revoked].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return ok({ keys });
  } catch (e) {
    return fail(e);
  }
}

const MAX_ACTIVE_KEYS = 10;

// Minting a key needs re-authentication (same bar as account deletion): a
// stolen session cookie alone must not be able to mint a pd_live_ key. The key
// IS bound to the minting sessionVersion (lib/apikey.ts authenticateApiKey), so
// a reset/revoke/2FA change retires it atomically — but it still outlives the
// session it was minted in, which is why the re-auth gate remains.
export async function POST(req: Request) {
  try {
    const { id: userId, sv } = await requireVerifiedUserSession();
    // Per-account cap, and the only leg: this endpoint is a password + TOTP
    // re-auth gate, so what must not be diluted is the budget for guessing on
    // THIS account — which is what the account key does. The per-IP leg it also
    // carried was spent before any credential was examined, so a neighbour's
    // traffic (or one account grinding its own password) refused key minting to
    // everyone else behind the same egress.
    const userLimited = await enforceUserRateLimit(userId, "apikey-create", 5, 60_000);
    if (userLimited) return fail(userLimited);
    // Cumulative brake (lib/twofa.ts) before the password and the second factor
    // are compared: a key outlives the session it was minted in (even though it
    // is sessionVersion-bound), so this re-auth gate gets the same
    // campaign-level bound as the login step.
    const lock = await twoFactorLockStatus(userId);
    if (lock.locked) return fail(new ApiError(429, TWOFA_LOCKED_ERROR, lock.retryAfterSec));
    const bodyRaw = await readBodyCapped(req, 8 * 1024);
    if ("tooLarge" in bodyRaw) return tooLarge();
    const body = schema.parse(parseJsonBody(bodyRaw.raw));
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, passwordHash: true, totpSecret: true, totpEnabled: true },
    });
    // Reserve on the LOGIN guard's counters before the compare
    // (lib/login-guard.ts): what this route mints outlives the session and
    // survives every revocation, so a leaked cookie must not be able to grind
    // the password here at 5 guesses/minute with nothing accumulating.
    const refusal = passwordReauthRefusal(user.passwordHash);
    if (refusal) return fail(refusal);
    const attempt = await reservePasswordReauth(user.email, req);
    if (!attempt.allowed) return fail(new ApiError(429, "rate-limited", attempt.retryAfterSec));
    if (!(await bcrypt.compare(body.password, user.passwordHash))) {
      await alertPasswordReauthAbuse(user.email);
      return fail(new Error("invalid-password"));
    }
    await refundPasswordReauth(user.email, req);
    // A mint already doomed by the active-key cap must not spend the second
    // factor (pass 70): a user at 10 keys with a lost authenticator would burn
    // a single-use backup code and receive a 409 — no key, and one less
    // recovery code. The check is repeated under the transaction's lock below;
    // this is the cheap precondition, not the invariant.
    const activeBefore = await prisma.apiKey.count({ where: { userId, revokedAt: null } });
    if (activeBefore >= MAX_ACTIVE_KEYS) {
      return fail(new Error("too-many-keys: revoke one before creating another"));
    }
    if (user.totpEnabled) {
      // Fail closed on an inconsistent row (pass 74). The gate used to be
      // `totpEnabled && totpSecret`, so an account with the flag on and no
      // secret silently downgraded a PERMANENT credential mint to password-only.
      // No writer produces that state today (confirm sets both in one UPDATE,
      // disable/reset-2fa clear both atomically), which is why this is defense
      // in depth — but a hand-edited row or a future writer must not be able to
      // weaken the second factor by accident. The operator script
      // scripts/reset-2fa.ts clears the flag so the owner can re-enrol.
      if (!user.totpSecret) {
        return fail(
          new ApiError(
            403,
            "2fa-unavailable: the account has 2FA enabled but no enrolment secret — ask the operator to run scripts/reset-2fa.ts",
          ),
        );
      }
      // normalizeBackupCode(undefined) would throw a TypeError → masked 500.
      if (!body.token && !body.backupCode) return fail(new Error("2fa-code-required"));
      // The TOTP branch claims the code here: a code observed inside its ±1
      // step window must not also be able to mint a permanent credential. The
      // Redis claim cannot be transactional, but a TOTP code rotates every 30
      // seconds, so a refused mint costs at most the current step.
      if (body.token) {
        const ok2 = verifyTotp(user.totpSecret, body.token) && (await claimTotpCode(userId, body.token));
        if (!ok2) {
          await recordTwoFactorFailure(userId);
          return fail(new Error("invalid-code"));
        }
        await clearTwoFactorFailures(userId);
      }
      // A BACKUP code is deliberately not spent here (pass 77). It is a scarce,
      // persistent recovery artifact, and everything between this line and the
      // mint can still refuse — an sv rotation (password reset or revoke
      // sessions, the remediation an owner runs after a suspected theft), a
      // concurrent tab winning the tenth key, or a lock fault. Consuming it
      // first burned one code per refusal, eventually leaving a TOTP-only
      // account; pass 70 made erasure verify without spending for exactly this
      // reason. It is spent inside the mint transaction below, which rolls the
      // spend back with the mint whenever anything refuses.
    }
    // Cap active keys: unbounded creation bloats the table and each key adds
    // its own per-key v1 rate budget. Count-then-create is a TOCTOU, so it runs
    // under a per-account advisory lock (same pattern as the job inflight cap):
    // without it N parallel re-auth'd requests all read the same pre-insert
    // count, all pass, and each mints a permanent credential.
    const key = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;
      // Serialize with account erasure before minting (pass 44). ApiKey has no
      // foreign key to User on purpose (it is a hash-only table), so this INSERT
      // is invisible to the erasure transaction's locks: an erasure that has
      // already deleted the account's keys but not yet the User row could commit
      // without this one, leaving key metadata behind for an account that no
      // longer exists — a GDPR/PIPL completeness hole. FOR KEY SHARE conflicts
      // with the erasure's User FOR UPDATE (it waits, then sees no row and
      // refuses) and deliberately does NOT conflict with the ordinary
      // FOR NO KEY UPDATE taken by every credits/plan write, so the money path
      // gains no contention.
      const owner = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`SELECT id FROM "User" WHERE id = ${userId} FOR KEY SHARE`,
      );
      if (owner.length === 0) throw new ApiError(401, "unauthorized");
      // Re-read the version INSIDE the transaction and stamp it on the row. The
      // gate at the top of this handler cannot see a revocation that commits
      // while we are here, and a key minted by a session revoked mid-request
      // would outlive the reset its owner just performed — a permanent
      // pd_live_ credential, which is the one thing this route's re-auth exists
      // to prevent. The stamp makes the ordering irrelevant: a later bump
      // invalidates this key whenever it commits (authenticateApiKey).
      const fresh = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { sessionVersion: true },
      });
      if (fresh.sessionVersion !== sv) throw new ApiError(401, "unauthorized");
      const active = await tx.apiKey.count({ where: { userId, revokedAt: null } });
      if (active >= MAX_ACTIVE_KEYS) {
        throw new Error("too-many-keys: revoke one before creating another");
      }
      // Spend the backup code in the SAME transaction as the mint (pass 77).
      // The CAS still makes it single-use; the rollback puts it back if anything
      // below refuses. The failure counter is Redis and survives the rollback
      // on purpose: the caller presented a wrong code.
      if (user.totpEnabled && !body.token) {
        if (!(await useBackupCode(userId, body.backupCode!, tx))) {
          await recordTwoFactorFailure(userId);
          throw new ApiError(400, "invalid-code");
        }
        await clearTwoFactorFailures(userId);
      }
      return createApiKey(userId, body.name ?? "default", fresh.sessionVersion, tx);
      // ADMIN_TX_OPTIONS is a LOCK WAIT budget, not an admin concern (pass 66):
      // the FOR KEY SHARE above is documented to wait for an in-flight erasure
      // of this same account (up to 60s). With Prisma's 5s default the wait it
      // counts on cannot complete — the mint died with P2028, masked as a 500
      // and a captured incident, instead of the intended "wait, then no row →
      // 401".
    }, ADMIN_TX_OPTIONS);
    // Minting is the one write this account makes repeatedly, so it is also the
    // natural place to retire the history revocation leaves behind (pass 52) —
    // revoked rows used to accumulate without any bound and the list endpoint
    // returned all of them. It runs AFTER the mint transaction, best-effort:
    // the same per-account advisory lock guards job creation, and a slow batch
    // inside the 5s transaction budget must not be able to fail the mint (or
    // block a generation) for exactly the accounts this cleanup targets.
    await pruneRevokedApiKeys(userId).catch((e) => captureError(e, { scope: "apikey-prune" }));
    return ok({ ...key, note: "copy now — the full key is shown only once" });
  } catch (e) {
    if (e instanceof z.ZodError) return fail(zodMessage(e));
    return fail(e);
  }
}
