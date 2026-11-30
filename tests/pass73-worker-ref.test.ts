import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { fulfillOrder } from "../lib/ledger";
import { createMediaJob } from "../lib/queue";
import { processImageJob } from "../scripts/worker";

// Pass 73, media-domain finding: a retry whose checkpoint already holds the
// whole batch still read the reference image, and a fault there is classified
// PERMANENT (lib/worker-errors) — so a fully paid, fully checkpointed batch was
// failed, refunded and had its delivered keys reclaimed because of an object
// the delivery no longer needs. The read is now gated on `remaining > 0`.
//
// This file uses the REAL local storage driver (no module mock): the job needs
// no provider call and no object read at all when the checkpoint is complete,
// which is exactly the property under test.
delete process.env.REDIS_URL;

const tag = `pass73w-${Date.now()}`;
let seq = 0;

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { email: { startsWith: tag } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.image.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("pass 73 — a complete checkpoint does not need the reference image", () => {
  it("delivers the batch instead of failing on a vanished ref object", async () => {
    const user = await prisma.user.create({
      data: { email: `${tag}-${seq++}@test.dev`, passwordHash: "x", name: "p73w" },
    });
    const order = await prisma.order.create({
      data: {
        userId: user.id,
        kind: "pack",
        provider: "mock",
        amountUsd: 2,
        credits: 200,
        idempotencyKey: `${tag}-pack-${seq++}`,
      },
    });
    await fulfillOrder(user.id, order.id, "pack", 200);

    // The edit's reference object does NOT exist — and the checkpoint says the
    // whole batch is already stored and badged.
    const key = `img/${tag}-${seq++}.png`;
    const { job } = await createMediaJob({
      userId: user.id,
      model: "gpt",
      mediaType: "image",
      quality: "medium",
      count: 1,
      prompt: "restyle this photo",
      refImageKey: `p73/missing-${tag}.png`,
      maxAttempts: 1,
    });
    await prisma.job.update({
      where: { id: job.id },
      data: { images: JSON.stringify([{ key, model: "gpt", baked: true }]) },
    });
    const claimed = await prisma.job.update({
      where: { id: job.id },
      data: { status: "running", worker: `p73w-${tag}` },
    });

    await processImageJob(claimed, `p73w-${tag}`);

    const finished = await prisma.job.findUniqueOrThrow({
      where: { id: job.id },
      select: { status: true, error: true, images: true },
    });
    expect(finished.error).toBeNull();
    expect(finished.status).toBe("done");
    expect(finished.images).toContain(key);
    // The delivered image is a row the owner can actually fetch.
    expect(await prisma.image.count({ where: { userId: user.id, url: key } })).toBe(1);
  }, 20_000);
});
