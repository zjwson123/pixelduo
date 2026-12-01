import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";

// Pass 74, auth lane (defense in depth). Two credential/erasure paths gated the
// second factor on `totpEnabled && totpSecret`: an account whose flag is on and
// whose secret is missing skipped the check entirely and fell back to
// password-only. No writer in the app produces that state today (2fa/confirm
// sets both in one UPDATE; 2fa/disable and scripts/reset-2fa clear both), so
// this is the fail-closed rule for a hand-edited row or a future writer — and
// the two actions it protected are the ones that matter most: minting a
// permanent API key and irreversible erasure.
const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));

delete process.env.REDIS_URL;

const { prisma } = await import("../lib/prisma");
const { POST: mintKey } = await import("../app/api/account/keys/route");
const { POST: deleteAccount } = await import("../app/api/account/delete/route");

const tag = `pass74-auth-${Date.now()}`;
let seq = 0;

async function makeInconsistentUser(label: string): Promise<{ id: string; email: string; password: string }> {
  const email = `${tag}-${label}-${seq++}@test.dev`;
  const password = "pass74-pw";
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await bcrypt.hash(password, 10),
      name: label,
      emailVerified: new Date(),
      // The corrupt pair: the flag says a second factor exists, the secret is
      // gone. Pre-fix this read as "no 2FA" on both routes below.
      totpEnabled: true,
      totpSecret: null,
    },
  });
  return { id: user.id, email, password };
}

function req(body: unknown): Request {
  return new Request("http://localhost/api/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  getServerSession.mockReset();
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.$disconnect();
});

describe("pass 74 — an enabled-2FA account with no secret fails closed", () => {
  it("refuses to mint an API key instead of downgrading to password-only", async () => {
    const user = await makeInconsistentUser("key");
    getServerSession.mockResolvedValue({ user: { id: user.id, sv: 0, totpPending: false } });

    const res = await mintKey(req({ name: "p74", password: user.password }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("2fa-unavailable");

    // No permanent credential exists. (Pre-fix the route answered 200 and this
    // row was created.)
    expect(await prisma.apiKey.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.user.count({ where: { id: user.id } })).toBe(1);
  });

  it("refuses irreversible erasure instead of dropping the second factor", async () => {
    const user = await makeInconsistentUser("delete");
    getServerSession.mockResolvedValue({ user: { id: user.id, sv: 0, totpPending: false } });

    const res = await deleteAccount(req({ confirm: true, password: user.password }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("2fa-unavailable");

    // Pre-fix the account was erased with the password alone.
    expect(await prisma.user.count({ where: { id: user.id } })).toBe(1);
  });
});
