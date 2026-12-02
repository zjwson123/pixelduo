import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pass 75, media lane: an extend whose source object is gone must not create a
// billed provider task.
//
// The extend route checked only the SOURCE JOB ROW (`status: "done"` and
// `images[0]`). Gallery DELETE removes the object and its Image row but leaves
// the Job row done, so a clip the user had deleted stayed a valid extend
// source: the job was created and the credits pre-authed, the worker presigned
// a URL for an object that no longer existed, and Ark was asked to run (and
// fail) a task it could never fetch. The hold is refunded on failure, so the
// loop was free to repeat. The route now checks the object before charging and
// the worker repeats the check before the billed create.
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
import { grantCreditsTx } from "../lib/ledger";
import { POST as videoPOST } from "../app/api/video/route";
import { processVideoJob } from "../scripts/worker";

const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const SOURCE_KEY = `vid/p75-missing-${stamp}.mp4`;

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: "p75-extend-" } } });
  await prisma.$disconnect();
});

afterEach(() => {
  getServerSession.mockReset();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // Never reach a real provider in this file; the pre-fix run of the worker
  // test would otherwise dial Ark with a missing source.
  vi.stubEnv("MOCK_IMAGE_PROVIDER", "1");
});

async function makeUser(tag: string) {
  const user = await prisma.user.create({
    data: {
      email: `p75-extend-${tag}-${stamp}@test.dev`,
      passwordHash: "x",
      name: tag,
      emailVerified: new Date(),
    },
  });
  await prisma.$transaction((tx) => grantCreditsTx(tx, user.id, "SIGNUP_BONUS", 5000, null));
  return user;
}

async function makeFinishedVideo(userId: string) {
  // Status done, images = the storage keys delivered — exactly what
  // completeJob writes. The object itself deliberately does not exist (the
  // gallery-delete case).
  return prisma.job.create({
    data: {
      userId,
      status: "done",
      model: "seedance",
      mediaType: "video",
      quality: "standard",
      count: 1,
      prompt: "a dancer in a studio",
      costCredits: 40,
      images: JSON.stringify([SOURCE_KEY]),
      durationSec: 5,
      finishedAt: new Date(),
    },
  });
}

describe("pass 75 — a deleted extend source is refused before the charge", () => {
  it("answers 400 and creates no job when the delivered object is gone", async () => {
    const user = await makeUser("route");
    const source = await makeFinishedVideo(user.id);
    getServerSession.mockResolvedValue({
      user: { id: user.id, sv: user.sessionVersion, totpPending: false },
    });

    const before = (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits;
    const res = await videoPOST(
      new Request("http://localhost/api/video", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "continue the dance", extendOf: source.id, duration: 4 }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toContain("source video file is missing");

    // Nothing was charged and no extension job row exists.
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).credits).toBe(before);
    expect(
      await prisma.job.count({ where: { userId: user.id, extendOfJobId: source.id } }),
    ).toBe(0);
  });
});

describe("pass 75 — the worker refuses a vanished extend source before the provider create", () => {
  it("fails terminally with source-video-missing and never arms a poll", async () => {
    const user = await makeUser("worker");
    // A claimed attempt (the state claimNextJob leaves): running, owned by this
    // worker. The source key names an object that is not in storage.
    const job = await prisma.job.create({
      data: {
        userId: user.id,
        status: "running",
        worker: "p75x-worker",
        model: "seedance",
        mediaType: "video",
        quality: "standard",
        count: 1,
        prompt: "continue the dance",
        costCredits: 40,
        images: "[]",
        durationSec: 4,
        sourceVideoKey: SOURCE_KEY,
        startedAt: new Date(),
        heartbeatAt: new Date(),
      },
    });

    expect(await processVideoJob(job, "p75x-worker")).toBe(true);

    const after = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.status).toBe("failed");
    expect(after.error?.startsWith("source-video-missing:")).toBe(true);
    // Never reached createVideoTask: no upstream task id, no polling lane.
    expect(after.providerTaskId).toBeNull();
    expect(after.status).not.toBe("polling");
  });
});
