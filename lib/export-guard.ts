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

/** Tests only: reset the process-local counter between cases. */
export function _resetExportSlotForTests(): void {
  active = 0;
}

export { MAX_CONCURRENT_EXPORTS };
