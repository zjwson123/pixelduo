// Provider layer — unified interface for all generation models.
// Supports: gpt-image-2, doubao-seedream, wan2.7-image(-pro) [image]
//            doubao-seedance, wan2.7-t2v/i2v [video, async task-based]

import { getModelVerseConfig, getArkKey, getArkBaseUrl, getArkVideoConfig, getAliyunKey, getAliyunBaseUrl, getAliyunTaskUrl } from "../keys";
import { isProductionRuntime } from "../runtime-env";
import { saveBase64Image, saveRemoteImage, fetchPublicBuffer, readBodyCapped, outboundTimeoutMs } from "../store";
import { getStorage } from "../storage";
import { getModel, type ModelInfo } from "../model-registry";
import { upstreamFor } from "../model-upstream";
import { storeContentType, extensionForContentType, sniffContentType } from "../media-type";
import { looksLikeIsoBmffMedia } from "../video-concat";
import { sliceCodePoints } from "../untrusted-text";
import type { Quality } from "../cost";

export interface ProviderImage {
  key: string;
  model: string; // model id from registry
  // Set by the worker once the free-tier badge has been baked into this object,
  // and persisted in Job.images. A retry resumes from that checkpoint and skips
  // what a previous attempt already badged — without it the badge was composited
  // onto the badge (and, since bakeWatermark preserves the container, re-encoded
  // a lossy file a second time over the only copy).
  baked?: boolean;
}

// Fired after each individual image is safely persisted to storage, so the
// worker can checkpoint progress — a retry (transient provider failure on
// image 4 of 4) then regenerates only the missing images instead of re-billing
// the whole batch.
export type ImageProgress = (img: ProviderImage) => Promise<void>;

export interface ProviderVideoResult {
  key: string; // storage key for the downloaded video
  model: string;
  durationSec: number;
}

export interface VideoTaskResult {
  taskId: string;
  model: string;
}

// Cap on any single provider response body. Image endpoints legitimately
// return b64_json payloads (~4-34 MB); anything larger is a hostile or
// malfunctioning provider and must be cut off mid-stream, not buffered.
const MAX_PROVIDER_RESPONSE_BYTES = 40 * 1024 * 1024;

// The one place an image lane reads the b64 out of a provider response (pass
// 70). Truthiness was not enough: `{"b64_json":123}` passed `!b64`, reached
// Buffer.from(number) as a TypeError, and isPermanentProviderError saw nothing
// it recognised — so the worker retried the BILLED call to maxAttempts. A
// non-string or empty value is a broken 2xx response and terminal. The message
// deliberately keeps the `returned no b64_json` shape the classifier matches.
export function requireB64(
  items: Array<Record<string, unknown>> | undefined,
  label: string,
): string {
  const value = items?.[0]?.b64_json;
  if (typeof value !== "string" || !value) {
    throw new Error(`${label} returned no b64_json`);
  }
  return value;
}

// Provider-supplied text that ends up in Job.error (read back by
// /api/jobs/[id] and rendered in the workbench) must be bounded at EVERY
// site, not just the ones that happened to slice it: Job.error is an
// unbounded text column, so one hostile/garbled response could otherwise
// store ~1 MB per job.
//
// The bound is on code points (pass 31): slicing at 240 UTF-16 units could land
// between the halves of an astral character, and the resulting lone surrogate
// made failJob's Job.error write throw InvalidArg — so the worker's catch block
// (whose FIRST statement is that failJob call) lost the provider's error, the
// retry/terminal classification AND reclaimStoredArtifact for everything the
// attempt had already stored, and the job sat running until the reaper. The
// offset is discoverable by a hostile gateway: echo the prompt back on a 4xx
// with an emoji straddling 240.
const ERR_TEXT_MAX = 240;
// `value` is UNTRUSTED JSON, not a string (pass 72). Every call site reads it
// off a provider response (`data.error?.message`, `data.message`), and the
// cast at each site is a claim about the wire, not a fact about it: a provider
// that puts a number or an object there made `sliceCodePoints` throw a
// TypeError. In `pollSeedanceTask` the throw was caught two lines down as
// `status: "unknown"`, which processVideoJob answers with schedulePoll — so a
// permanently FAILED task kept polling for the rest of its 30-minute budget
// (~180 requests) before the refund; in `createWanVideoTask` it escaped as a
// transient error and re-POSTed a potentially billed create. Coercing here
// keeps every caller's shape while making the error path unable to throw.
function errText(value: unknown): string {
  if (typeof value === "string") return sliceCodePoints(value, ERR_TEXT_MAX);
  if (value === undefined || value === null) return "";
  return sliceCodePoints(typeof value === "object" ? JSON.stringify(value) : String(value), ERR_TEXT_MAX);
}

async function readTextCapped(res: Response, maxBytes = MAX_PROVIDER_RESPONSE_BYTES): Promise<string> {
  const buf = await readBodyCapped(res, maxBytes);
  return buf.toString("utf8");
}

async function readJsonCapped(res: Response, maxBytes = MAX_PROVIDER_RESPONSE_BYTES): Promise<Record<string, unknown>> {
  const parsed = JSON.parse(await readTextCapped(res, maxBytes)) as unknown;
  // A JSON PRIMITIVE is not a response body (pass 71). Every caller reads
  // fields off the result, so a 2xx whose body is `null` — a gateway's empty
  // 200, a truncated proxy answer, a relay that models a failed job as `null` —
  // threw a raw TypeError from `data.data`. That message matched no permanent
  // branch in isPermanentProviderError, so the attempt was classified
  // TRANSIENT and retried up to maxAttempts (probed: `new Response("null",
  // {status: 200})` → "Cannot read properties of null (reading 'data')" →
  // transient), re-POSTing the billed create for output nobody could parse. The
  // sibling shapes (`[]`, `{}`, `123`, `"ok"`) already fail downstream as
  // permanent ("returned no b64_json"), so only `null` was actually open — the
  // refusal here makes all of them one intentional, classified message instead
  // of a TypeError that depends on the reader's field access.
  //
  // Arrays still pass: a future endpoint may legitimately answer a list, and the
  // call sites' own shape checks produce the specific permanent message.
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`provider returned no usable JSON body (${parsed === null ? "null" : typeof parsed})`);
  }
  return parsed as Record<string, unknown>;
}

// Inline a reference frame as a data URL whose declared type is the BYTES'.
//
// The worker hands providers raw base64 read back out of storage
// (scripts/worker.ts reads the object the caller uploaded), and the sniffed
// type lives only in the storage key/metadata the read path does not carry —
// so four call sites hardcoded `image/png` and a JPEG or WebP first frame
// travelled under a PNG label. Probed against the live Ark gateway
// (2026-10-05): it does NOT validate the label today — the same JPEG bytes
// under image/png and image/jpeg both answered 200 — and ModelVerse's edit
// path sniffed already (below), so this was a correctness fix, not an outage.
// It stays because the claim is one other consumers DO act on: the S3
// driver's presigned Content-Type, the external moderation detector and
// /api/files all read a type that must be the bytes'. Same rule the multipart
// edit path states below and storeContentType enforces at PUT time. Only the
// leading bytes of the payload are decoded — the sniff reads at most 12 bytes
// (lib/media-type.ts), so a prefix is exact and the multi-megabyte copy a full
// decode would make is pointless. Already-prefixed data URLs pass through
// untouched (the caller knew its own type). Exported for
// tests/pass28-hardening.test.ts.
export function refImageDataUrl(imageBase64: string): string {
  if (imageBase64.startsWith("data:")) return imageBase64;
  const head = Buffer.from(imageBase64.slice(0, 64), "base64");
  const mime = storeContentType(head, "image/png");
  return `data:${mime};base64,${imageBase64}`;
}

// Provider task ids come from the provider's own JSON and are stored, logged
// and interpolated into poll URLs every 10s for up to 30 minutes. A hostile or
// compromised gateway answering `{"id": "<40 MB string>"}` would otherwise put
// that string in Job.providerTaskId (an unbounded text column), in ~180 log
// lines and in a URL rebuilt on every poll — amplification with no useful
// effect, since a real task id is a UUID. Bounded like errText() bounds every
// other provider string that reaches us.
//
// Pass 39 tightened this from "a non-empty short string" to a conservative
// charset, and the error is now classified PERMANENT (lib/worker-errors.ts).
// The old check ran AFTER the billed create call and accepted U+0000, so:
//   - `{"id": 123}`, `{"id": ""}` or a 201-char value threw a message no
//     classifier matched — the job retried and created (and paid for) three
//     upstream tasks, none of them pollable;
//   - a NUL passed type/length, reached setJobPolling's raw UPDATE, and died
//     with SQLSTATE 22021 — also "transient", so three more billed creates.
// Ark ids are `cgt-…`/UUID-shaped and DashScope's are UUIDs, so the charset
// costs nothing real; anything else is a gateway we cannot poll.
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
function boundedTaskId(raw: unknown, label: string): string {
  const id = typeof raw === "string" ? raw : "";
  // `.` and `..` satisfy the charset above, and encodeURIComponent leaves them
  // alone — so `${tasksUrl}/..` normalizes to the PARENT path and the poll GET
  // still carries the provider credential. A hostile or compromised gateway
  // could retarget the credentialed call to an ancestor endpoint on its own
  // origin (not SSRF into our network — the origin cannot change, hence P4).
  // A real task id (`cgt-…`, a UUID) never contains a dot pair or is a lone dot.
  if (!TASK_ID_RE.test(id) || id === "." || id.includes("..")) {
    throw new Error(`${label} returned an unusable task id`);
  }
  return id;
}

// Mock mode is for tests and demos: it returns stub output for real credits, so
// it must never be reachable from a production deployment by accident. Same
// gate (and same escape hatch) as lib/payments/index.ts's provider selection:
// CI and ci-local.sh mark themselves with PAYMENT_ALLOW_MOCK=1. Throwing rather
// than returning false keeps a misconfigured deployment loud — silently taking
// the paid path instead would bill the operator for what the operator believed
// was mock traffic.
export function mockImageProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MOCK_IMAGE_PROVIDER !== "1") return false;
  // The escape hatch has to name a TEST DEPLOYMENT, not just carry the flag
  // (pass 62). instrumentation.ts was hardened to require the mock payment
  // provider alongside PAYMENT_ALLOW_MOCK (pass 51), but this adjacent gate
  // still accepted the flag alone: a stale PAYMENT_ALLOW_MOCK in the environment
  // of a deployment taking real money from Stripe/Paddle made the worker serve
  // 1×1 stub images (and stub videos) for real credits — the exact fail-open
  // the boot gate exists to stop, one gate over.
  const testDeployment =
    env.PAYMENT_ALLOW_MOCK === "1" &&
    (env.PAYMENT_PROVIDER === undefined || env.PAYMENT_PROVIDER === "" || env.PAYMENT_PROVIDER === "mock");
  if (isProductionRuntime(env) && !testDeployment) {
    throw new Error(
      "mock-image-provider-not-allowed: MOCK_IMAGE_PROVIDER=1 is only allowed in production alongside PAYMENT_ALLOW_MOCK=1 and the mock payment provider — it would serve stub images for real credits",
    );
  }
  return true;
}

// === Image generation ===

async function callWithKeys(
  url: string,
  body: Record<string, unknown>,
  keys: string[],
  opts?: { headers?: Record<string, string>; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  // Image models are slow: gpt-image-2 high quality routinely takes 2-5 min
  // (a 120s cap aborted every attempt and burned the retries). Default
  // 300s for image work; callers doing fast calls pass a shorter one.
  const timeoutMs = opts?.timeoutMs ?? outboundTimeoutMs(300_000);
  let lastErr: unknown;
  for (const key of keys) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...(opts?.headers ?? {}) },
        body: JSON.stringify(body),
        signal: controller.signal,
        // No provider endpoint legitimately redirects, and following one turns a
        // compromised gateway into a blind SSRF primitive: the follow-up
        // request is issued from inside our network to an address we never
        // validated (any host, any port — the isPublicPort allowlist applies to
        // provider-returned artifact URLs, not here). undici drops the
        // Authorization header on a cross-origin redirect, so this is SSRF and
        // internal port probing rather than key theft — still not something a
        // 307 should be able to trigger. A 3xx now simply fails the call.
        redirect: "manual",
      });
      // The abort timer must stay armed until the BODY is read, not just until
      // the headers arrive. Disarming it here left the body read unbounded:
      // undici's own bodyTimeout is an idle timer that every chunk resets, so a
      // provider answering 200 and then dribbling one byte at a time held the
      // connection — and this worker's single tick loop — open forever, with
      // the job never recovering because its heartbeat was still being
      // refreshed. readBodyCapped bounds memory, not time.
      if (res.ok) return await readJsonCapped(res);
      const text = await readTextCapped(res, 64 * 1024);
      const err = new Error(`${res.status}: ${errText(text)}`);
      if (res.status === 401 || res.status === 403) {
        lastErr = err;
        continue;
      }
      throw err;
    } finally {
      // No catch: ONLY a 401/403 rotates to the next credential (pass 72).
      // This loop used to swallow its own `throw err` into `lastErr` and try
      // the next key, so a 5xx, a timeout, an aborted body or an unparseable
      // response re-POSTed the create with the next key — a second billed
      // creation for a request the provider may already have accepted (and,
      // with two keys configured, a way to spend both). Every call site passes
      // one key today, which is the only reason this was latent; the contract
      // the signature advertises (`keys: string[]`) now behaves as stated.
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("provider call failed");
}

// === GPT Image 2 (ModelVerse) ===

export async function generateWithGpt(
  prompt: string,
  quality: Quality,
  count: number,
  onImage?: ImageProgress,
): Promise<ProviderImage[]> {
  const cfg = getModelVerseConfig();
  if (!cfg) throw new Error("modelverse key missing — set MODELVERSE_IMAGE_API_KEY or ensure ~/.cc-proxy/config.json has modelverse gateway");
  const out: ProviderImage[] = [];
  for (let i = 0; i < count; i++) {
    const data = await callWithKeys(
      `${cfg.baseUrl}/images/generations`,
      { model: "gpt-image-2", prompt, size: "1024x1024", quality, n: 1 },
      [cfg.key],
    );
    const items = (data.data as Array<Record<string, unknown>> | undefined) ?? [];
    const b64 = requireB64(items, "gpt-image-2");
    const img = { key: await saveBase64Image(b64, "png", { requireRaster: true }), model: "gpt" };
    out.push(img);
    if (onImage) await onImage(img);
  }
  return out;
}

// GPT Image 2 — Edit (image-to-image)
export async function editWithGpt(
  prompt: string,
  imageBase64: string,
  quality: Quality,
  onImage?: ImageProgress,
): Promise<ProviderImage[]> {
  const cfg = getModelVerseConfig();
  if (!cfg) throw new Error("modelverse key missing");
  // ModelVerse's edits endpoint only accepts multipart/form-data with an
  // `image` file field. JSON bodies are rejected ("use 'images' (array)")
  // and every JSON object shape fails their gateway unmarshal — verified by
  // live probing 2026-08-23; multipart with a real-size image returns
  // b64_json normally.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  try {
    const key = cfg.key;
    const fd = new FormData();
    fd.append("model", "gpt-image-2");
    fd.append("prompt", prompt);
    fd.append("size", "1024x1024");
    fd.append("quality", quality);
    fd.append("n", "1");
    // The part's media type is the bytes', not a hardcoded PNG: the reference
    // frame is stored under a sniffed key (lib/store.ts) and this is the same
    // buffer, so a JPEG upload announced as image/png is a claim on the
    // payload's type that every reader of it — the gateway's own decode, the
    // S3 presigned Content-Type, the external detector — has to trust.
    const refBytes = Buffer.from(imageBase64, "base64");
    const refType = storeContentType(refBytes, "image/png");
    fd.append("image", new Blob([refBytes], { type: refType }), `input.${extensionForContentType(refType)}`);
    const res = await fetch(`${cfg.baseUrl}/images/edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: fd,
      signal: controller.signal,
      // Same no-redirect rule as callWithKeys.
      redirect: "manual",
    });
    if (!res.ok) throw new Error(`${res.status}: ${errText(await readTextCapped(res, 64 * 1024))}`);
    const data = await readJsonCapped(res);
    const items = (data.data as Array<Record<string, unknown>> | undefined) ?? [];
    const b64 = requireB64(items, "gpt-image-2 edit");
    const img = { key: await saveBase64Image(b64, "png", { requireRaster: true }), model: "gpt" };
    // Checkpoint the result like every other image lane. Without this the edit
    // path was the only one that remembered nothing: a transient failure after
    // the paid edits call (a watermark bake, a storage read, a lost
    // completeJob CAS) retried from zero and called the billed endpoint again —
    // up to maxAttempts paid edits for one charge — and a job that finally
    // failed for good left the generated object referenced by nothing, since
    // failJob only reclaims what Job.images checkpointed.
    if (onImage) await onImage(img);
    return [img];
  } finally {
    clearTimeout(timer);
  }
}

// === Seedream (Ark) ===

// `watermark` toggles Ark's baked-in "AI生成" mark: free plans keep it,
// paid plans get clean files. Passed explicitly so provider default
// changes can't flip the behavior.
export async function generateWithSeedream(
  prompt: string,
  count: number,
  imageBase64?: string,
  watermark = true,
  onImage?: ImageProgress,
): Promise<ProviderImage[]> {
  const keys = [getArkKey()].filter((k): k is string => Boolean(k));
  if (!keys.length) throw new Error("ark key missing — set ARK_IMAGE_API_KEY or ensure ~/.cc-proxy/config.json has ark gateway");
  const out: ProviderImage[] = [];
  // Built once, outside the loop: the sniff is per-payload, not per-image.
  const refImage = imageBase64 ? refImageDataUrl(imageBase64) : undefined;
  for (let i = 0; i < count; i++) {
    const body: Record<string, unknown> = {
      model: "doubao-seedream-5-0-260128",
      prompt,
      size: "1920x1920",
      response_format: "b64_json",
      n: 1,
      watermark,
    };
    if (refImage) {
      body.image = refImage;
    }
    const data = await callWithKeys(getArkBaseUrl(), body, keys);
    const items = (data.data as Array<Record<string, unknown>> | undefined) ?? [];
    const b64 = requireB64(items, "seedream");
    const img = { key: await saveBase64Image(b64, "png", { requireRaster: true }), model: "seedream" };
    out.push(img);
    if (onImage) await onImage(img);
  }
  return out;
}

// === Wan 2.7 Image / Image-Pro (Aliyun DashScope) ===

export async function generateWithWanImage(
  prompt: string,
  modelId: "wan2.7-image" | "wan2.7-image-pro",
  count: number,
  imageBase64List?: string[],
  watermark?: boolean,
  onImage?: ImageProgress,
): Promise<ProviderImage[]> {
  const keys = [getAliyunKey()].filter((k): k is string => Boolean(k));
  if (!keys.length) throw new Error("aliyun key missing — set ALIYUN_API_KEY or ensure ~/.cc-proxy/config.json has aliyun gateway");
  const out: ProviderImage[] = [];
  // DashScope image gen is synchronous via multimodal-generation endpoint
  const content: Array<Record<string, unknown>> = [{ text: prompt }];
  if (imageBase64List) {
    for (const img of imageBase64List) {
      content.push({ image: refImageDataUrl(img) });
    }
  }
  // Both wan image models are billed at 2K; `n` is the only size-ish knob the
  // caller controls.
  const size = "2K";
  const data = await callWithKeys(
    getAliyunBaseUrl("multimodal-generation"),
    {
      model: modelId,
      input: { messages: [{ role: "user", content }] },
      parameters: { size, n: count, watermark: watermark ?? true },
    },
    keys,
  );
  // Response format: { output: { choices: [{ message: { content: [{ image: "url" }] }] }] } }
  const choices = (data.output as { choices?: Array<{ message?: { content?: Array<{ image?: string }> } }> } | undefined)?.choices ?? [];
  // The loop is bounded by `count`: it walks a provider-supplied array, so a
  // hostile or garbled response carrying 10^5 items would otherwise drive 10^5
  // downloads, storage writes and DB rows (each re-serializing Job.images) for
  // a job the caller was charged `count` images for. Latent while wan is
  // disabled, live the moment DashScope access is restored.
  outer: for (const choice of choices) {
    const contentItems = choice.message?.content ?? [];
    for (const item of contentItems) {
      if (out.length >= count) break outer;
      if (item.image) {
        // Download the image from the temporary URL and store it
        const img = {
          key: await saveRemoteImage(item.image),
          model: modelId === "wan2.7-image-pro" ? "wan-image-pro" : "wan-image",
        };
        out.push(img);
        if (onImage) await onImage(img);
      }
    }
  }
  if (!out.length) throw new Error(`${modelId} returned no images`);
  // Charge-for-N-deliver-less (pass 31): `parameters.n` is a REQUEST, and the
  // loop above accepted any shorter response as success — so a job charged
  // `count` credits settled as done with fewer Image rows and no refund. The
  // gpt and seedream lanes throw on a missing image (their loops require one
  // result per call), so failing here is also the consistent classification:
  // retry, then refund. Latent only while both wan models are disabled
  // (scripts/worker.ts fails a disabled model before this is reached).
  if (out.length < count) {
    throw new Error(`${modelId} returned ${out.length} of ${count} images`);
  }
  return out;
}

// How many images ONE lane must produce for a job that still needs `total`
// images. "both" fans a single count out to two lanes (gpt + seedream), so it
// wants PAIRS: a job that owes 2N images costs N per lane. Every other model
// has exactly one lane and takes the number verbatim.
//
// The worker used to hand its resume counter straight to generateImages, which
// read it as the per-lane count: a count=1 "both" job (charged 14 credits =
// 1 gpt + 1 seedream) generated 2 gpt + 2 seedream and stored 4 images, so
// every "both" job was billed to the operator at roughly twice the price the
// caller paid. Nothing caught it because MOCK_IMAGE_PROVIDER short-circuits
// the "both" branch entirely — the mock returns `count` images for the model
// name it was handed, so the doubling never happens in tests.
export function laneCountFor(model: string, total: number): number {
  return model === "both" ? Math.max(1, Math.ceil(total / 2)) : total;
}

// === Unified image generation dispatcher ===

export async function generateImages(input: {
  model: string; // model id from registry
  quality: Quality;
  count: number;
  prompt: string;
  imageBase64?: string; // for image editing (reference image)
  imageBase64List?: string[]; // for multi-image reference (wan2.7-image-pro)
  watermark?: boolean; // free plans keep provider/baked marks, paid get clean files
  onImage?: ImageProgress; // checkpoint after each persisted image
  // Called for each object a FAILED "both" batch already stored (pass 67). The
  // two lanes cannot checkpoint (they would race on the caller's array), so this
  // layer only has a best-effort delete — and when the bucket's DeleteObject is
  // faulting (often the same outage that failed the lane) the key was recorded
  // NOWHERE: no checkpoint, no Image row, no staleArtifacts, no erasure path.
  // The caller knows the job id, so it reclaims with the durable witness this
  // layer cannot write.
  onOrphan?: (key: string) => Promise<void>;
}): Promise<ProviderImage[]> {
  // Mock mode for tests / demos
  if (mockImageProviderEnabled()) {
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const out: ProviderImage[] = [];
    // Tag each stub with a CONCRETE model, mirroring the real dispatcher. The
    // mock used to tag them with the requested id, so a "both" job produced
    // images labelled "both" — and the worker maps every image through
    // modelCost(img.model), which throws unknown-model:both. Every "both" job
    // under MOCK_IMAGE_PROVIDER therefore died terminally and refunded, which
    // is also why the 4N-for-2N over-delivery in the real "both" branch went
    // unnoticed for so long: the one configuration CI runs could not complete a
    // "both" job at all. "both" fans out to two lanes, so it emits `count` per
    // lane exactly like the real branch.
    const models = input.model === "both" ? ["gpt", "seedream"] : [input.model];
    for (let i = 0; i < input.count; i++) {
      for (const m of models) {
        const img = { key: await saveBase64Image(tinyPng, "png", { requireRaster: true }), model: m };
        out.push(img);
        if (input.onImage) await input.onImage(img);
      }
    }
    return out;
  }

  // Legacy "both" mode: generate with gpt + seedream in parallel. No per-image
  // checkpointing — the two lanes would race on the caller's persisted array.
  if (input.model === "both") {
    // Promise.all settles on the FIRST rejection, which left two problems
    // behind: the surviving lane kept running (still billing the provider, still
    // calling saveBase64Image) after the caller had already given up, and every
    // object either lane had stored became permanently unreferenced — the
    // failure path can only reclaim the images it was handed, and nothing
    // checkpoints this lane (onImage is deliberately not threaded here, because
    // the lanes would race on the caller's array). Wait for BOTH lanes to settle
    // and reclaim a partially-failed batch's objects before surfacing the error,
    // so a retry starts from a clean slate instead of stacking orphans.
    //
    // "The images it was handed" was the flaw (pass 31): a lane that stores k
    // images and THEN throws hands the caller nothing — its local accumulator
    // dies with the rejected promise — so those k objects were named by no
    // Image row, no checkpoint and no erasure path, and the retry re-billed the
    // lane from zero. The collector below is a per-call LOCAL array (no DB
    // write, so nothing races): every key EITHER lane stores lands in it the
    // moment it is stored, and the rejection path reclaims from it.
    const storedKeys: string[] = [];
    const collect = async (img: ProviderImage) => {
      storedKeys.push(img.key);
    };
    const [gpt, seed] = await Promise.allSettled([
      generateWithGpt(input.prompt, input.quality, input.count, collect),
      generateWithSeedream(input.prompt, input.count, undefined, input.watermark ?? true, collect),
    ]);
    if (gpt.status === "rejected" || seed.status === "rejected") {
      // Delete — or, when the caller can record them, reclaim with a durable
      // witness (pass 67). The bare delete's failure was swallowed, so a bucket
      // fault orphaned up to 2N objects beyond every reclaim and erasure path.
      await Promise.all(
        storedKeys.map((key) =>
          input.onOrphan
            ? input.onOrphan(key).catch(() => undefined)
            : getStorage().delete(key).catch(() => undefined),
        ),
      );
      throw gpt.status === "rejected" ? gpt.reason : (seed as PromiseRejectedResult).reason;
    }
    return [...gpt.value, ...seed.value];
  }

  switch (input.model) {
    case "gpt":
      if (input.imageBase64) {
        return editWithGpt(input.prompt, input.imageBase64, input.quality, input.onImage);
      }
      return generateWithGpt(input.prompt, input.quality, input.count, input.onImage);
    case "seedream":
      return generateWithSeedream(input.prompt, input.count, input.imageBase64, input.watermark ?? true, input.onImage);
    case "wan-image":
      return generateWithWanImage(input.prompt, "wan2.7-image", input.count, input.imageBase64List, input.watermark, input.onImage);
    case "wan-image-pro":
      return generateWithWanImage(input.prompt, "wan2.7-image-pro", input.count, input.imageBase64List, input.watermark, input.onImage);
    default: {
      // Check registry for new models
      const model = getModel(input.model);
      if (!model) throw new Error(`unknown-model:${input.model}`);
      // Which gateway serves this model is server-only data (lib/model-upstream).
      const upstream = upstreamFor(input.model);
      if (model.mediaType === "image") {
        // Route by gateway
        if (upstream?.gateway === "aliyun") {
          return generateWithWanImage(input.prompt, upstream.modelId as "wan2.7-image" | "wan2.7-image-pro", input.count, input.imageBase64List, input.watermark, input.onImage);
        }
        if (upstream?.gateway === "modelverse") {
          return generateWithGpt(input.prompt, input.quality, input.count, input.onImage);
        }
        if (upstream?.gateway === "ark") {
          return generateWithSeedream(input.prompt, input.count, input.imageBase64, input.watermark ?? true, input.onImage);
        }
      }
      throw new Error(`model-not-supported-for-image-gen:${input.model}`);
    }
  }
}

// === Video generation (async task-based) ===

export async function createVideoTask(input: {
  model: string;
  prompt: string;
  durationSec: number;
  imageBase64?: string; // for image-to-video
  extendVideoUrl?: string; // for extend: presigned web URL of the source video
}): Promise<VideoTaskResult> {
  const model = getModel(input.model);
  if (!model || model.mediaType !== "video") throw new Error(`not-a-video-model:${input.model}`);

  if (mockImageProviderEnabled()) {
    // Mock: return a fake task id
    return { taskId: `mock-task-${Date.now()}`, model: input.model };
  }

  switch (input.model) {
    case "seedance":
    case "seedance-2.5":
      return createSeedanceTask(input.model, input.prompt, input.durationSec, input.imageBase64, input.extendVideoUrl);
    case "wan-t2v":
      return createWanVideoTask("wan2.7-t2v-2026-06-12", input.prompt, input.durationSec);
    case "wan-i2v":
      return createWanVideoTask("wan2.7-i2v-2026-04-25", input.prompt, input.durationSec, input.imageBase64);
    default:
      throw new Error(`video-model-not-implemented:${input.model}`);
  }
}

async function createSeedanceTask(appModel: string, prompt: string, durationSec: number, imageBase64?: string, extendVideoUrl?: string): Promise<VideoTaskResult> {
  const info = getModel(appModel);
  const upstream = upstreamFor(appModel);
  if (!info || upstream?.gateway !== "ark") throw new Error(`not-an-ark-video-model:${appModel}`);
  // Key and endpoint from ONE source (pass 39 — see getArkVideoConfig): a
  // gateway credential must never travel to the vendor's host, and the poll
  // below derives the same origin from the same source.
  const ark = getArkVideoConfig();
  if (!ark) throw new Error("ark key missing for video generation");
  const keys = [ark.key];
  const tasksUrl = ark.tasksUrl;

  // Live-probed 2026-09-19: task_type=extend returns ONLY the new segment
  // (a 10s reference with duration=-1 yielded a 5.09s clip), and the
  // reference video must arrive as a web URL — base64 is rejected. Explicit
  // duration (15) is honored. Concatenation with the original is the
  // worker's job (ffmpeg), which is what turns 15s+15s into a 30s deliverable.
  if (extendVideoUrl) {
    const content: Array<Record<string, unknown>> = [
      { type: "video_url", video_url: { url: extendVideoUrl }, role: "reference_video" },
      { type: "text", text: prompt },
    ];
    const data = await callWithKeys(
      tasksUrl,
      {
        model: upstream.modelId,
        task_type: "extend",
        content,
        ratio: "adaptive",
        duration: durationSec,
      },
      keys,
    );
    const taskId = boundedTaskId((data as { id?: unknown }).id, "seedance");
    return { taskId, model: appModel };
  }

  const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
  if (imageBase64) {
    content.push({
      type: "image_url",
      image_url: { url: refImageDataUrl(imageBase64) },
      role: "first_frame",
    });
  }
  const data = await callWithKeys(
    tasksUrl,
    {
      model: upstream.modelId,
      content,
      resolution: "720p",
      ratio: "16:9",
      duration: durationSec,
    },
    keys,
  );
  const taskId = boundedTaskId((data as { id?: unknown }).id, "seedance");
  return { taskId, model: appModel };
}

async function createWanVideoTask(
  modelId: string,
  prompt: string,
  durationSec: number,
  imageBase64?: string,
): Promise<VideoTaskResult> {
  const keys = [getAliyunKey()].filter((k): k is string => Boolean(k));
  if (!keys.length) throw new Error("aliyun key missing for video generation");
  const inputObj: Record<string, unknown> = { prompt };
  if (imageBase64) {
    inputObj.media = [{ type: "first_frame", url: refImageDataUrl(imageBase64) }];
  }
  // DashScope async: POST + X-DashScope-Async: enable
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const key = keys[0];
    const res = await fetch(getAliyunBaseUrl("video-synthesis"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        "X-DashScope-Async": "enable",
      },
      body: JSON.stringify({
        model: modelId,
        input: inputObj,
        parameters: { duration: durationSec, resolution: "720P" },
      }),
      signal: controller.signal,
      // Same no-redirect rule as callWithKeys.
      redirect: "manual",
    });
    // The status check comes FIRST, like every sibling (callWithKeys,
    // pollSeedanceTask, pollWanVideoTask): parsing before it meant a non-JSON
    // error reply — an HTML 403 from a gateway or CDN — threw a SyntaxError
    // that replaced the real status in Job.error, and the transient-looking
    // message made the already-billed create call retry up to maxAttempts.
    // Unreachable today (the wan lanes are disabled and the worker fails such
    // jobs terminally before this), fixed so it stays that way when they are
    // re-enabled.
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`wan video task creation failed: HTTP ${res.status}`);
    }
    const data = (await readJsonCapped(res, 1024 * 1024)) as { output?: { task_id?: string }; code?: string; message?: string };
    if (!data.output?.task_id) {
      throw new Error(
        `wan video task creation failed: ${errText(String(data.code ?? res.status))} ${errText(data.message ?? "")}`,
      );
    }
    const taskId = boundedTaskId(data.output.task_id, "wan video");
    return { taskId, model: modelId === "wan2.7-t2v-2026-06-12" ? "wan-t2v" : "wan-i2v" };
  } finally {
    clearTimeout(timer);
  }
}

// Poll video task status
export interface VideoTaskStatus {
  status: "pending" | "running" | "succeeded" | "failed" | "unknown";
  videoUrl?: string;
  error?: string;
}

export async function pollVideoTask(model: string, taskId: string): Promise<VideoTaskStatus> {
  if (mockImageProviderEnabled()) {
    // Mock: simulate succeeded after first poll
    return { status: "succeeded", videoUrl: "mock://video.mp4" };
  }

  const modelInfo = getModel(model);
  if (!modelInfo) return { status: "unknown", error: "unknown-model" };
  const upstream = upstreamFor(model);

  if (upstream?.gateway === "ark") {
    return pollSeedanceTask(taskId);
  }
  if (upstream?.gateway === "aliyun") {
    return pollWanVideoTask(taskId);
  }
  return { status: "unknown", error: "unsupported-gateway" };
}

// Ark returns content.video_url as a plain string; tolerate an array of
// {url} too so an upstream shape change can't silently discard a finished
// video (this exact mismatch turned a real successful video into a
// "succeeded without URL" failure on 2026-08-23).
export function parseSeedanceVideoUrl(vu: string | Array<{ url?: string }> | undefined): string | undefined {
  if (typeof vu === "string") return vu || undefined;
  return vu?.[0]?.url;
}

async function pollSeedanceTask(taskId: string): Promise<VideoTaskStatus> {
  // The poll must go to the SAME source the task was created through (pass 39):
  // a gateway key is only valid on the gateway's own origin, and sending it to
  // the vendor (or polling a relay-created task on the vendor) both leak and
  // fail. See getArkVideoConfig.
  const ark = getArkVideoConfig();
  if (!ark) return { status: "unknown", error: "ark key missing" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const key = ark.key;
    // The id comes from the provider's own JSON and is interpolated into a URL
    // path while our Authorization header rides along, so it is percent-encoded:
    // a value containing "/", "?" or "#" would otherwise re-target the request
    // within the provider host.
    const res = await fetch(
      `${ark.tasksUrl}/${encodeURIComponent(taskId)}`,
      { headers: { Authorization: `Bearer ${key}` }, signal: controller.signal, redirect: "manual" },
    );
    // Cancel the body before returning: an undici response whose body is never
    // read keeps its socket out of the pool until GC. This runs every
    // POLL_INTERVAL_MS (10s) for up to 30 minutes per job, so a provider that
    // answers 4xx with a body during an incident accumulates hundreds of pinned
    // sockets per job — fd exhaustion in the worker exactly when the media
    // pipeline is already degraded.
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "unknown", error: `poll failed: ${res.status}` };
    }
    const data = (await readJsonCapped(res, 1024 * 1024)) as {
      status?: string;
      content?: { video_url?: string | Array<{ url?: string }> };
      error?: { message?: string };
    };
    const status = data.status ?? "unknown";
    if (status === "succeeded") {
      const url = parseSeedanceVideoUrl(data.content?.video_url);
      return url ? { status: "succeeded", videoUrl: url } : { status: "succeeded" };
    }
    if (status === "failed") return { status: "failed", error: errText(data.error?.message ?? "generation failed") };
    return { status: status === "running" ? "running" : "pending" };
  } catch (e) {
    return { status: "unknown", error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function pollWanVideoTask(taskId: string): Promise<VideoTaskStatus> {
  const keys = [getAliyunKey()].filter((k): k is string => Boolean(k));
  if (!keys.length) return { status: "unknown", error: "aliyun key missing" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const key = keys[0];
    // Percent-encoded for the same reason as pollSeedanceTask above, and
    // derived from the key's own source (pass 39): getAliyunTaskUrl follows
    // the gateway that supplied the credential instead of always dialing the
    // vendor host.
    const res = await fetch(getAliyunTaskUrl(taskId), {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
      redirect: "manual",
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { status: "unknown", error: `poll failed: ${res.status}` };
    }
    const data = (await readJsonCapped(res, 1024 * 1024)) as {
      output?: { task_status?: string; video_url?: string };
      request_id?: string;
    };
    const status = data.output?.task_status ?? "UNKNOWN";
    if (status === "SUCCEEDED") {
      const url = data.output?.video_url;
      return url ? { status: "succeeded", videoUrl: url } : { status: "succeeded" };
    }
    if (status === "FAILED") return { status: "failed", error: "generation failed" };
    return { status: status === "RUNNING" ? "running" : "pending" };
  } catch (e) {
    return { status: "unknown", error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

// Download a video from a provider-returned URL and store it. The SSRF guard
// (scheme, IP-literal + DNS validation per hop, manual redirects, size cap)
// lives in fetchPublicBuffer — identical hardening to saveRemoteImage.
export async function saveRemoteVideo(url: string): Promise<string> {
  // Mock provider URLs (e2e/CI) — store a stub instead of fetching. Gated on the
  // LOCAL mock flag, not on the URL: keying this on a provider-supplied string
  // let a hostile or compromised gateway answer a poll with "mock://x" and have
  // us store 10 bytes of junk under a real key while charging the caller for a
  // video (the worker then completes the job and delivers a broken file).
  if (mockImageProviderEnabled() && url.startsWith("mock://")) {
    const { getStorage, newStorageKey } = await import("../storage");
    const key = newStorageKey("mp4");
    await getStorage().put(key, Buffer.from("mock-video"), "video/mp4");
    return key;
  }
  const buf = await fetchPublicBuffer(url, { timeoutMs: 120_000, maxBytes: 100 * 1024 * 1024 });
  // The DELIVERED bytes must be a video container (pass 70). The poll only says
  // "succeeded" and hands back a URL; a CDN's HTML block page, an expired-token
  // page or a relay's JSON error body answers 200 with bytes, and
  // storeContentType's fallback used to record the declared video/mp4 anyway.
  // The worker then completed the job, charged the caller and delivered a file
  // no player opens — with no retry (the job had "succeeded") and no refund.
  // The image lane has an output audit and raster-only watermarking to notice;
  // the video lane has neither. Only ISO-BMFF (`ftyp`) and EBML (WebM/Matroska)
  // are containers this pipeline can serve and concatenate; anything else is a
  // broken provider response, and terminal so it is refunded immediately rather
  // than re-billed to maxAttempts.
  const sniffed = sniffContentType(buf);
  // A container signature is not a video (pass 72). `looksLikeIsoBmffMedia`
  // only compares bytes 4..8 against a box-type list, so an 8-byte
  // `00 00 00 08 "ftyp"` passed both checks: the job completed, the caller was
  // charged, and the gallery delivered a file no player opens — with no retry
  // and no refund (the job had "succeeded"). Every real clip of even one frame
  // is orders of magnitude larger than this floor, so a stub is classified
  // exactly like the HTML/JSON shapes the container check already refuses
  // (`not-a-video:` is in isPermanentProviderError, i.e. terminal + refunded).
  const MIN_VIDEO_BYTES = 1024;
  if (buf.length < MIN_VIDEO_BYTES) {
    throw new Error(`not-a-video: the provider's video is only ${buf.length} bytes`);
  }
  // `looksLikeIsoBmffMedia` tolerates the legal openers besides `ftyp` (moov,
  // mdat, styp…) that some encoders emit, so a real clip is not refunded for a
  // box-order quirk. Text/HTML/JSON cannot pass: their bytes 4..8 are not a box
  // type.
  const isMp4 = sniffed === "video/mp4" || looksLikeIsoBmffMedia(buf);
  if (!isMp4 && sniffed !== "video/webm") {
    throw new Error("not-a-video: the provider's video URL did not return an MP4/WebM container");
  }
  const type = sniffed === "video/webm" ? "video/webm" : "video/mp4";
  const { getStorage, newStorageKey } = await import("../storage");
  // The bytes decide the type and the extension, not the call site: put() used
  // to hardcode video/mp4, which is what a PRESIGNED url reports to an API
  // client (and what the external detector sees).
  const key = newStorageKey(extensionForContentType(type));
  await getStorage().put(key, buf, type);
  return key;
}
