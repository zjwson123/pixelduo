import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { grantCreditsTx } from "../lib/ledger";
import { claimNextJob, createMediaJob } from "../lib/queue";

// Pass 79, queue fairness. pass 72 made a due video poll outrank the queued
// lane so an image backlog could not starve a billed video task to its refund.
// The mirror failure was unguarded: a funded attacker keeping enough video jobs
// in flight makes a poll due on every tick (each claim re-arms only +10 s), so
// the single-tick worker never reaches the queued lane — images wait forever and
// a queued video crossing its 30-minute wait budget is failed and refunded
// without ever being created. `fair` alternates the preferred lane per worker;
// the historical order stays for callers that do not ask for it.
const stamp = Date.now();
let seq = 0;

async function makeUser(tag: string) {
  const user = await prisma.user.create({
    data: { email: `p79-${tag}-${stamp}-${seq++}@test.dev`, passwordHash: "x", name: tag },
  });
  await prisma.$transaction((tx) => grantCreditsTx(tx, user.id, "SIGNUP_BONUS", 5000, null));
  return user;
}

async function parkOthers(excludeIds: string[]) {
  const others = await prisma.job.findMany({
    where: { status: { in: ["queued", "polling"] }, id: { notIn: excludeIds } },
    select: { id: true, nextAttemptAt: true },
  });
  if (others.length) {
    await prisma.job.updateMany({
      where: { id: { in: others.map((o) => o.id) } },
      data: { nextAttemptAt: new Date(Date.now() + 3_600_000) },
    });
  }
  return others;
}

async function unpark(others: Array<{ id: string; nextAttemptAt: Date | null }>) {
  for (const o of others) {
    await prisma.job
      .updateMany({ where: { id: o.id }, data: { nextAttemptAt: o.nextAttemptAt } })
      .catch(() => undefined);
  }
}

async function scene(tag: string) {
  const user = await makeUser(tag);
  const { job: image } = await createMediaJob({
    userId: user.id,
    model: "gpt",
    mediaType: "image",
    quality: "medium",
    count: 1,
    prompt: "queued image",
  });
  // Older than both videos, so a fair claim's queued turn must pick it.
  await prisma.job.update({
    where: { id: image.id },
    data: { createdAt: new Date(Date.now() - 3 * 3_600_000) },
  });
  const videos: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { job } = await createMediaJob({
      userId: user.id,
      model: "seedance",
      mediaType: "video",
      quality: "standard",
      count: 1,
      prompt: `billed video ${i}`,
      durationSec: 5,
    });
    await prisma.job.update({
      where: { id: job.id },
      data: {
        status: "polling",
        providerTaskId: `task-p79-fair-${stamp}-${tag}-${i}`,
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    });
    videos.push(job.id);
  }
  return { user, image, videos };
}

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: `p79-` } } });
  await prisma.$disconnect();
});

describe("pass 79 — the poll lane cannot starve the queued lane", () => {
  it("alternates: poll, queued, poll for one worker", async () => {
    const { user, image, videos } = await scene("alternate");
    const parked = await parkOthers([image.id, ...videos]);
    const worker = `p79-worker-${stamp}-a`;
    try {
      // Every claim below sees at least one due poll; without `fair` the queued
      // image would never be reached.
      const first = await claimNextJob(worker, { pollFirst: true, fair: true });
      expect(videos).toContain(first?.id);
      expect(first?.status).toBe("polling");

      const second = await claimNextJob(worker, { pollFirst: true, fair: true });
      expect(second?.id).toBe(image.id);
      expect(second?.status).toBe("running");

      const third = await claimNextJob(worker, { pollFirst: true, fair: true });
      expect(videos).toContain(third?.id);
      expect(third?.id).not.toBe(first?.id);
    } finally {
      await unpark(parked);
      await prisma.job.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
    }
  });

  it("keeps the historical poll-first order when fair is not requested", async () => {
    const { user, image, videos } = await scene("historical");
    const parked = await parkOthers([image.id, ...videos]);
    const worker = `p79-worker-${stamp}-b`;
    try {
      const first = await claimNextJob(worker, { pollFirst: true });
      expect(videos).toContain(first?.id);
      // Both polls are still due (each lease is 9 minutes), so the next claim
      // is the second poll — not the queued image.
      const second = await claimNextJob(worker, { pollFirst: true });
      expect(videos).toContain(second?.id);
      expect(second?.id).not.toBe(first?.id);
    } finally {
      await unpark(parked);
      await prisma.job.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
    }
  });
});
