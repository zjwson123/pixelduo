import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pass 72 — two defects on the video lane and one scheduling defect.
//
//  - The i2v first frame was the one delivered content with NO gate: the image
//    lanes audit their output, the video lane has no output audit, and the text
//    filter never sees the pixels. The worker now audits the supplied frame
//    before the billed create; the tests below drive processVideoJob with the
//    audit mocked, and assert the two refusal verdicts settle the job exactly
//    like an output refusal (terminal, refunded, object reclaimed).
//  - claimNextJob drained the queued (image) lane before ever polling a video
//    task, so a sustained image backlog starved polls until the 30-minute
//    budget failed and refunded a job the provider had already billed. The
//    worker now asks for pollFirst; these tests pin the preference and that the
//    historical default is unchanged.
//  - A provider JSON body with a non-string error message made errText throw;
//    pollSeedanceTask caught it as "unknown", so a permanently failed task was
//    polled for the rest of its budget.

// Mock BEFORE importing the worker: scripts/worker.ts imports analyzeImage at
// module load, and the point of these tests is the worker's verdict handling,
// not the detector's HTTP plumbing (which lib/safety's own tests cover).
vi.mock("../lib/safety", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/safety")>();
  return { ...actual, analyzeImage: vi.fn() };
});

// The route test at the bottom drives the real /api/video handler; next-auth's
// session helper reaches for next/headers' request store, which does not exist
// under vitest. Same stub shape as tests/pass70-hardening.test.ts.
const getServerSession = vi.fn();
vi.mock("next-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-auth")>();
  return {
    ...actual,
    default: () => async () => new Response("{}", { status: 200 }),
    getServerSession: (...args: unknown[]) => getServerSession(...args),
  };
});

import { prisma } from "../lib/prisma";
import { createMediaJob, claimNextJob, POLL_LEASE_MS } from "../lib/queue";
import { grantCreditsTx } from "../lib/ledger";
import { getStorage } from "../lib/storage";
import {
  analyzeImage,
  MODERATION_REFUSAL_LIMIT,
  MODERATION_REFUSAL_MESSAGE,
  SAFETY_UNAVAILABLE_MESSAGE,
} from "../lib/safety";
import { pollVideoTask } from "../lib/providers";
import { processVideoJob } from "../scripts/worker";
import { POST as videoPOST } from "../app/api/video/route";

const analyzeImageMock = vi.mocked(analyzeImage);

let seq = 0;

async function makeUser(tag: string, credits = 5000) {
  const user = await prisma.user.create({
    data: { email: `p72-${tag}-${Date.now()}-${seq++}@test.dev`, passwordHash: "x", name: tag },
  });
  await prisma.$transaction((tx) => grantCreditsTx(tx, user.id, "SIGNUP_BONUS", credits, null));
  return user;
}

/** The state a claim leaves behind (see tests/pass15-worker-recovery.test.ts). */
async function claimed(jobId: string, worker: string) {
  return prisma.job.update({
    where: { id: jobId },
    data: { status: "running", worker, startedAt: new Date(), heartbeatAt: new Date() },
  });
}

/** Park every job another file may have left due, in both lanes. */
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

async function makeVideoJobWithRef(tag: string) {
  const user = await makeUser(tag);
  const refKey = `img/p72-${tag}-${Date.now()}-${seq++}.png`;
  // The bytes never reach a detector here (analyzeImage is mocked); they only
  // have to exist so phase 1's "reference image is missing from storage" guard
  // does not fire before the audit.
  await getStorage().put(refKey, Buffer.from("p72-reference-frame"), "image/png");
  const { job } = await createMediaJob({
    userId: user.id,
    model: "seedance",
    mediaType: "video",
    quality: "standard",
    count: 1,
    prompt: "a person dancing",
    durationSec: 5,
    refImageKey: refKey,
  });
  return { user, job: await claimed(job.id, "p72-worker"), refKey };
}

beforeEach(() => {
  analyzeImageMock.mockReset();
  // A stub provider would "succeed" if the audit gate were skipped, which is
  // exactly the pre-fix behaviour these tests must fail on.
  vi.stubEnv("MOCK_IMAGE_PROVIDER", "1");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "p72-" } } });
  await prisma.$disconnect();
});

describe("pass 72 — the i2v reference frame is audited before the billed create", () => {
  it("refuses a flagged frame, refunds, and reclaims the upload", async () => {
    const { user, job, refKey } = await makeVideoJobWithRef("flagged");
    const charged = (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits;
    expect(charged).toBe(5000 - job.costCredits);

    analyzeImageMock.mockResolvedValue({ checked: true, flagged: true, provider: "vision:test" });
    expect(await processVideoJob(job, "p72-worker")).toBe(true);

    expect(analyzeImageMock).toHaveBeenCalledWith(refKey);
    const after = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.status).toBe("failed");
    expect(after.error?.startsWith("image-flagged:")).toBe(true);
    // The marker the route-side refusal budget counts, in the same family as a
    // flagged generation so an upload loop is bounded like a prompt loop.
    expect(after.attempts).toBe(1);
    // failJob's terminal branch refunds in full and reclaims refImageKey.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(5000);
    expect(await getStorage().get(refKey)).toBeNull();
    // It never reached the provider: no task id, no polling status.
    expect(after.providerTaskId).toBeNull();
    expect(after.status).not.toBe("polling");
  });

  it("fails closed when a requested audit cannot run, instead of delivering the frame", async () => {
    const { user, job } = await makeVideoJobWithRef("unavailable");
    analyzeImageMock.mockResolvedValue({ checked: false, unavailable: true });
    expect(await processVideoJob(job, "p72-worker")).toBe(true);

    const after = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.status).toBe("failed");
    expect(after.error).toBe(SAFETY_UNAVAILABLE_MESSAGE);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(5000);
  });

  it("proceeds when no audit was requested (both settings off), as every lane does", async () => {
    const { user, job } = await makeVideoJobWithRef("unchecked");
    analyzeImageMock.mockResolvedValue({ checked: false });
    await processVideoJob(job, "p72-worker");

    const after = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    // The mock provider accepted the create, so phase 1 completed and armed the
    // first poll — the job was NOT refused by an audit nobody asked for.
    expect(after.status).toBe("polling");
    expect(after.providerTaskId).toBeTruthy();
    expect(analyzeImageMock).toHaveBeenCalled();
    expect(await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toBeTruthy();
  });
});

describe("pass 72 — a due poll outranks the image queue for the worker", () => {
  it("pollFirst claims the due polling job before the older queued job", async () => {
    const user = await makeUser("fair");
    const { job: image } = await createMediaJob({
      userId: user.id,
      model: "gpt",
      mediaType: "image",
      quality: "medium",
      count: 1,
      prompt: "queued image",
    });
    await prisma.job.update({
      where: { id: image.id },
      // Older than the video job, so the queued lane would take it first.
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    const { job: video } = await createMediaJob({
      userId: user.id,
      model: "seedance",
      mediaType: "video",
      quality: "standard",
      count: 1,
      prompt: "billed video",
      durationSec: 5,
    });
    await prisma.job.update({
      where: { id: video.id },
      data: {
        status: "polling",
        providerTaskId: "task-p72-fair",
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    });

    const parked = await parkOthers([image.id, video.id]);
    try {
      const first = await claimNextJob("p72-fair-a", { pollFirst: true });
      expect(first?.id).toBe(video.id);
      expect(first?.status).toBe("polling");
      // The claim took the poll lease, so the image lane is not blocked for
      // long: the next tick has no due poll and takes the queued job.
      expect(first!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + POLL_LEASE_MS - 5_000);

      const second = await claimNextJob("p72-fair-b", { pollFirst: true });
      expect(second?.id).toBe(image.id);
      expect(second?.status).toBe("running");
    } finally {
      await unpark(parked);
    }
  });

  it("keeps the historical queued-first order when the caller does not ask", async () => {
    const user = await makeUser("default");
    const { job: image } = await createMediaJob({
      userId: user.id,
      model: "gpt",
      mediaType: "image",
      quality: "medium",
      count: 1,
      prompt: "queued image",
    });
    await prisma.job.update({
      where: { id: image.id },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    const { job: video } = await createMediaJob({
      userId: user.id,
      model: "seedance",
      mediaType: "video",
      quality: "standard",
      count: 1,
      prompt: "billed video",
      durationSec: 5,
    });
    await prisma.job.update({
      where: { id: video.id },
      data: {
        status: "polling",
        providerTaskId: "task-p72-default",
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    });

    const parked = await parkOthers([image.id, video.id]);
    try {
      const first = await claimNextJob("p72-default-a");
      expect(first?.id).toBe(image.id);
      // ...and the due poll is still reachable on the next call.
      const second = await claimNextJob("p72-default-b");
      expect(second?.id).toBe(video.id);
    } finally {
      await unpark(parked);
    }
  });
});

describe("pass 72 — a non-string provider error message is not a polling loop", () => {
  it("reads a numeric error.message as failed, not unknown", async () => {
    vi.stubEnv("MOCK_IMAGE_PROVIDER", "0");
    vi.stubEnv("ARK_IMAGE_API_KEY", "p72-test-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ status: "failed", error: { message: 123 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const status = await pollVideoTask("seedance", "task-p72-bad-message");
    // Pre-fix: errText(123) threw a TypeError, the catch turned it into
    // "unknown", and the worker kept polling a permanently failed task for the
    // rest of the 30-minute budget (~180 requests) before refunding.
    expect(status.status).toBe("failed");
    expect(status.error).toContain("123");
  });
});

describe("pass 72 — a refused frame is refused before it costs storage", () => {
  it("answers 429 on a spent refusal budget without creating a job", async () => {
    const user = await makeUser("budget");
    // The guard re-reads the account: a verified address and the session's
    // version must match the row (lib/api sessionUser).
    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: new Date() },
    });
    // Ten terminal refusals is the documented cap (MODERATION_REFUSAL_LIMIT),
    // counted from finishedAt on the database clock.
    await prisma.job.createMany({
      data: Array.from({ length: MODERATION_REFUSAL_LIMIT }, () => ({
        userId: user.id,
        model: "gpt",
        mediaType: "image",
        quality: "medium",
        count: 1,
        prompt: "flagged prompt",
        costCredits: 2,
        images: "[]",
        status: "failed",
        error: MODERATION_REFUSAL_MESSAGE,
        finishedAt: new Date(),
      })),
    });
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: false },
    });

    const before = await prisma.job.count({ where: { userId: user.id } });
    const creditsBefore = (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits;
    const res = await videoPOST(
      new Request("http://localhost/api/video", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `10.${(seq++ % 250) + 1}.${(seq++ % 250) + 1}.1`,
        },
        body: JSON.stringify({
          prompt: "a person dancing",
          model: "seedance",
          duration: 5,
          // Length is all the schema checks before the budget gate; the bytes
          // would only be decoded/stored on the path this test refuses.
          image: "A".repeat(200),
        }),
      }),
    );

    // Pre-fix the request reached saveBase64Image + createMediaJob and answered
    // 200 (an arbitrary non-empty base64 decodes to bytes), i.e. a flagged
    // uploader kept buying storage and detector work on every attempt.
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("moderation-cooldown");
    expect(await prisma.job.count({ where: { userId: user.id } })).toBe(before);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits,
    ).toBe(creditsBefore);
  });
});
