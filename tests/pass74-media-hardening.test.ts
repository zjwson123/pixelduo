import { afterAll, describe, expect, it, vi } from "vitest";

// Pass 74, media lane. Two response-property refusals:
//
//  1. The image lane trusted a 2xx response shape: a gateway answering
//     `{"data":[{"b64_json":"<base64 HTML/junk>"}]}` had the bytes stored under
//     .png, the job completed and the credits settled. The video lane has
//     refused non-container bytes since pass 70; lib/store now refuses the image
//     half at the same place (provider outputs only — a user's edit reference
//     may legitimately be an SVG), and the classifier makes it terminal.
//  2. A video attempt's checkpoint write that is SWALLOWED (a transient DB
//     fault) left the superseded object named by nothing once completeJob
//     overwrote Job.images: erasure only walks keys, so up to 100 MB per
//     occurrence stayed in the bucket for ever. checkpointJobArtifact now
//     records it as stale when the checkpoint did not actually move.
const storageStub = vi.hoisted(() => ({
  put: async () => undefined,
  get: async () => null,
  getStream: async () => null,
  size: async () => null,
  delete: async () => undefined,
  publicUrl: async () => "",
  health: async () => true,
}));
vi.mock("../lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/storage")>();
  return { ...actual, getStorage: () => storageStub };
});

const { prisma } = await import("../lib/prisma");
const { saveBase64Image } = await import("../lib/store");
const { isPermanentProviderError } = await import("../lib/worker-errors");
const { checkpointJobArtifact } = await import("../lib/queue");

const tag = `pass74-media-${Date.now()}`;

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.$disconnect();
});

describe("pass 74 — a provider 2xx is not an image", () => {
  it("refuses non-raster provider bytes as a permanent response property", async () => {
    const junk = Buffer.from("<html><body>blocked by CDN</body></html>").toString("base64");
    await expect(saveBase64Image(junk, "png", { requireRaster: true })).rejects.toThrow(/not-an-image/);
    // The retry would re-call the billed endpoint for the same unusable body.
    expect(isPermanentProviderError("not-an-image: the provider's image is not a PNG/JPEG/WebP payload")).toBe(true);
  });

  it("still accepts a real raster (and the reference-upload path is unchanged)", async () => {
    // 1×1 transparent PNG.
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5e0000000049454e44ae426082",
      "hex",
    ).toString("base64");
    await expect(saveBase64Image(png, "png", { requireRaster: true })).resolves.toMatch(/^img\//);
    // The edit/video routes call this without the flag and may store an SVG ref.
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
    await expect(saveBase64Image(svg)).resolves.toMatch(/^img\//);
  });
});

describe("pass 74 — a swallowed checkpoint fault still names the superseded artifact", () => {
  it("records the old key as stale when the checkpoint write does not land", async () => {
    const user = await prisma.user.create({
      data: { email: `${tag}@test.dev`, passwordHash: "x", name: "media" },
    });
    const job = await prisma.job.create({
      data: {
        userId: user.id,
        model: "seedance",
        mediaType: "video",
        prompt: "p74",
        costCredits: 0,
        status: "running",
        worker: "p74-w1",
        images: JSON.stringify([{ key: "img/p74-prev.mp4", model: "seedance", quality: "standard", credits: 0, prompt: "p74" }]),
      },
    });

    const spy = vi.spyOn(prisma.job, "updateMany").mockRejectedValueOnce(new Error("simulated transient db fault"));
    await checkpointJobArtifact(job.id, "img/p74-prev.mp4", "img/p74-new.mp4", "p74-w1");
    spy.mockRestore();

    const after = await prisma.job.findUniqueOrThrow({
      where: { id: job.id },
      select: { images: true, staleArtifacts: true },
    });
    // The checkpoint did not move, so the retry still resumes from the old key.
    expect(after.images).toContain("img/p74-prev.mp4");
    // ...and the key is named as stale, so erasure/terminal reclaim can find it
    // once completeJob overwrites the checkpoint. Pre-fix this stayed null and
    // the object became unreachable.
    expect(JSON.stringify(after.staleArtifacts)).toContain("img/p74-prev.mp4");

    await prisma.job.delete({ where: { id: job.id } });
    await prisma.user.delete({ where: { id: user.id } });
  });
});
