// Concurrency bound for the account data export (POST /api/account/export).
//
// The route bounds ROWS (5001 per table, so truncation is detectable) but not
// BYTES, and the two are not the same thing: Job.prompt may be 4000 characters
// and Image.prompt 2000, so a heavy account's five-thousand-row export is tens
// of megabytes of JS strings before JSON.stringify makes a second copy and the
// Response makes a third. That is a legitimate, already-rate-limited call; the
// route allows 3 per rolling hour, and all three may arrive in the same instant
// (the limiter counts requests in a window, not exports in flight). Three
// concurrent exports then hold several hundred megabytes in a container whose
// heap is also serving every user's media — an authenticated OOM reachable
// without spending anything new.
//
// One export at a time per process is the proportionate ceiling: export is a
// rare, user-initiated, seconds-long operation, and a refusal is the retryable
// 429 the route already speaks. Per-process (not per-account) also bounds the
// case where several accounts export at once, which per-account accounting
// would not.
//
// Deliberately process-local, like lib/stream-limit.ts's slot counter and the
// in-memory rate-limit fallback: with several app instances each has its own
// ceiling, and the deployment compose files run one web container.
const MAX_CONCURRENT_EXPORTS = 1;

let active = 0;

/**
 * Reserve the export slot. Returns a release function, or null when an export
 * is already being prepared. The release is idempotent so a `finally` that runs
 * after an early return cannot decrement twice.
 */
export function acquireExportSlot(): (() => void) | null {
  if (active >= MAX_CONCURRENT_EXPORTS) return null;
  active += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active -= 1;
  };
}

// How long a response body may go without the consumer accepting another chunk
// before the slot is reclaimed. The export is tens of MB at worst; a healthy
// client keeps pulling (the pauses are TCP backpressure, not minutes). This is
// the release valve for a caller that POSTs an export and never reads the body:
// without it the single process-wide slot would be parked forever, refusing the
// feature to every account. Same shape and value as lib/stream-limit.ts.
export const EXPORT_BODY_IDLE_TIMEOUT_MS = 120_000;

// Absolute lifetime of one export response (pass 76 review). The idle timer
// above is re-armed on every pull, so a caller can keep one export busy — and
// the single process-wide slot held — indefinitely by reading a chunk just
// under the idle deadline. Ten minutes covers a tens-of-MB export on a slow
// link while bounding the hold regardless of drain rate.
export const EXPORT_BODY_MAX_LIFETIME_MS = 10 * 60_000;

// Chunk size for the response body. A single enqueued string would be handed to
// the socket in one piece regardless of backpressure — the consumer "reads" the
// whole tens-of-MB view at once and Node buffers it. 64 KiB chunks let the
// socket's own backpressure gate the pull loop, so the release below tracks the
// body actually being drained rather than merely created.
const EXPORT_CHUNK_BYTES = 64 * 1024;

/**
 * The response body for a completed export, holding `release` until the body
 * has been handed to the consumer.
 *
 * Pass 75 released the slot in the handler's `finally`, i.e. as soon as the
 * payload had been BUILT. The serialized body then sat behind the pending
 * Response/socket write while the next caller was free to build another, so the
 * single-flight guard did not actually bound the concurrent heaps it was added
 * for. Releasing on end/cancel/idle ties the slot to the response lifetime;
 * `release` is idempotent and every path calls it exactly once.
 */
export function guardedExportResponse(
  payload: Record<string, unknown>,
  release: () => void,
  idleMs: number = EXPORT_BODY_IDLE_TIMEOUT_MS,
  maxLifetimeMs: number = EXPORT_BODY_MAX_LIFETIME_MS,
): Response {
  const bytes = new TextEncoder().encode(JSON.stringify({ ok: true, ...payload }));
  let offset = 0;
  let ended = false;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const finish = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (lifetimeTimer) {
      clearTimeout(lifetimeTimer);
      lifetimeTimer = null;
    }
    if (!released) {
      released = true;
      release();
    }
  };
  const retire = (reason: string) => {
    if (ended) return;
    ended = true;
    try {
      controllerRef?.error(new Error(reason));
    } catch {
      // already closed/cancelled
    }
    finish();
  };
  const arm = () => {
    if (ended) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => retire("export-body-idle-timeout"), Math.max(1, idleMs));
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  // Absolute lifetime, armed once and never reset by a pull (pass 76): a slow
  // reader cannot keep the single process-wide slot forever by draining one
  // chunk per idle window.
  lifetimeTimer = setTimeout(() => retire("export-body-lifetime-exceeded"), Math.max(1, maxLifetimeMs));
  (lifetimeTimer as unknown as { unref?: () => void }).unref?.();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      arm();
    },
    pull(controller) {
      controllerRef = controller;
      if (ended) return;
      arm();
      if (offset < bytes.byteLength) {
        const end = Math.min(offset + EXPORT_CHUNK_BYTES, bytes.byteLength);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
        return;
      }
      ended = true;
      controller.close();
      finish();
    },
    cancel() {
      if (ended) return;
      ended = true;
      finish();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      // Same rule as ok(): an export is user-scoped and must never be cached by
      // URL.
      "Cache-Control": "private, no-store",
    },
  });
}

/** Tests only: reset the process-local counter between cases. */
export function _resetExportSlotForTests(): void {
  active = 0;
}

export { MAX_CONCURRENT_EXPORTS };
