import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { REFUND_REPLACEMENT_GRACE_MS, refundCreditsTx } from "../lib/ledger";

// Pass 74, money lane. Two refund-path hardening cases, both reproduced here
// against the real SQL:
//
//  1. a consumption row naming a grant that does not belong to the refunding
//     account. The ids are server-written today, so this is defense in depth —
//     but one bad row (hand-edited data, a future writer) incremented another
//     account's grant while crediting the caller, breaking
//     `credits == SUM(remaining)` for both.
//  2. the vanished-grant fallback minted its replacement from dbNow(), i.e.
//     `now()` — the TRANSACTION start, the pre-wait instant pass 73 replaced
//     for the refund verdict. A refund that waited on a lock (another grant,
//     the job row, the user row) gave the replacement a lease shortened by the
//     wait. The fallback now reads clock_timestamp() in its own statement.
let seq = 0;

async function makeUser(label: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `p74-money-${label}-${Date.now()}-${seq++}@test.dev`,
      passwordHash: "x",
      name: label,
    },
  });
  return user.id;
}

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "p74-money-" } } });
  await prisma.$disconnect();
});

describe("pass 74 — a refund cannot move credits on another account's grant", () => {
  it("leaves the foreign grant untouched and replaces the portion for the caller", async () => {
    const victim = await makeUser("victim");
    const caller = await makeUser("caller");
    // Up to its cap, so the pre-fix path (an increment) would succeed and the
    // test would see the corruption rather than an incidental CHECK failure.
    const foreign = await prisma.creditGrant.create({
      data: {
        userId: victim,
        source: "PURCHASE",
        amount: 1000,
        remaining: 900,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    await prisma.$transaction(async (tx) => {
      await refundCreditsTx(tx, caller, 100, [{ grantId: foreign.id, amount: 100 }], "job", null);
    });

    const foreignAfter = await prisma.creditGrant.findUniqueOrThrow({ where: { id: foreign.id } });
    expect(foreignAfter.remaining).toBe(900);

    // The caller still gets the credits — a vanished/foreign id takes the
    // replacement path, not a silent loss.
    const replacement = await prisma.creditGrant.findFirst({
      where: { userId: caller, source: "REFUND" },
      orderBy: { createdAt: "desc" },
    });
    expect(replacement).not.toBeNull();
    expect(replacement?.amount).toBe(100);
    const callerRow = await prisma.user.findUniqueOrThrow({ where: { id: caller } });
    expect(callerRow.credits).toBe(100);
  });
});

describe("pass 74 — the vanished-grant replacement follows the post-wait clock", () => {
  it("mints the grace from after the transaction's wait, not from its start", async () => {
    const user = await makeUser("clock");
    const txStart = await prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`;
      // The wait pass 73's note is about: dbNow()/now() is frozen at the
      // transaction's start, while clock_timestamp() moves.
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(1.2)`;
      await refundCreditsTx(tx, user, 50, [{ grantId: `p74-missing-${Date.now()}`, amount: 50 }], "job", null);
      return row.now;
    });

    const replacement = await prisma.creditGrant.findFirstOrThrow({
      where: { userId: user, source: "REFUND" },
      orderBy: { createdAt: "desc" },
    });
    expect(replacement.expiresAt).not.toBeNull();
    // Pre-fix: exactly txStart + grace. Post-fix: after the 1.2s sleep.
    const leaseMs = replacement.expiresAt!.getTime() - txStart.getTime();
    expect(leaseMs).toBeGreaterThan(REFUND_REPLACEMENT_GRACE_MS + 800);
  });
});
