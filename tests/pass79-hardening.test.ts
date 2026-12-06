import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { _writeOffExcessTxForTests as writeOffExcessTx } from "../lib/ledger";
import { scrubSentryEvent } from "../lib/sentry-scrub";

// Pass 79, two small correctness/observability holes.
const stamp = Date.now();
let userId: string;
let grantId: string;

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: `p79-ledger-${stamp}@test.dev`, passwordHash: "x", credits: 0 },
  });
  userId = user.id;
  // A pre-CHECK over-holding row (the state the repair-on-touch path exists
  // for) can only exist in data written before the constraint: it is NOT VALID
  // for old rows but enforced on every write. Drop it inside the same
  // transaction as the INSERT so a crash cannot leave the table unguarded.
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      'ALTER TABLE "CreditGrant" DROP CONSTRAINT IF EXISTS "CreditGrant_remaining_range"',
    );
    const grant = await tx.creditGrant.create({
      data: { userId, source: "PURCHASE", amount: 5, remaining: 10 },
    });
    grantId = grant.id;
    await tx.$executeRawUnsafe(
      'ALTER TABLE "CreditGrant" ADD CONSTRAINT "CreditGrant_remaining_range" CHECK ("remaining" >= 0 AND "remaining" <= "amount") NOT VALID',
    );
  });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: `p79-ledger-${stamp}@test.dev` } });
  await prisma.$disconnect();
});

describe("pass 79 — a write-off cannot run on a zero balance", () => {
  it("leaves the row for the repair script instead of widening the drift", async () => {
    // Balance 0, grant holds 10 against an amount of 5: the write-off would
    // lower `remaining` to 5 while `User.credits` stays 0 (the clamped delta is
    // `max(-5, -0) = 0`, and addCreditsTx accepts a zero delta). That changes
    // SUM(remaining) without moving the balance — and when another legacy row
    // holds a negative `remaining`, it widens the dangerous credits > SUM
    // direction. Pre-fix the row came down; now it is deferred.
    await prisma.$transaction((tx) =>
      writeOffExcessTx(tx, userId, grantId, 10, 5, 5, "pass-79 test"),
    );
    const grant = await prisma.creditGrant.findUniqueOrThrow({ where: { id: grantId } });
    expect(grant.remaining).toBe(10);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.credits).toBe(0);
  });
});

describe("pass 79 — a scrubber budget overrun drops the tail instead of shipping it", () => {
  it("does not pass values beyond MAX_NODES through unmasked", () => {
    const event = {
      message: "budget probe",
      extra: {
        pad: Array.from({ length: 6_000 }, () => 0),
        secret: "plain-leaked-value",
      },
    };
    const scrubbed = JSON.stringify(scrubSentryEvent(event));
    // Pre-fix every value past the 5,000th node was returned untouched.
    expect(scrubbed).not.toContain("plain-leaked-value");
    expect(scrubbed).toContain("[Filtered]");
  });

  it("does not pass a too-deep subtree through unmasked", () => {
    type Node = { child?: Node; secret?: string };
    let deep: Node = { secret: "deep-leaked-value" };
    for (let i = 0; i < 12; i++) deep = { child: deep };
    const scrubbed = JSON.stringify(scrubSentryEvent({ extra: deep }));
    expect(scrubbed).not.toContain("deep-leaked-value");
  });
});
