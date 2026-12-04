-- Pass 77.
--
-- Four list/claim paths that run on the hottest loops had no supporting index:
--
-- 1. Job(status, nextAttemptAt). claimPollLane asks for
--        status = 'polling' AND (nextAttemptAt IS NULL OR nextAttemptAt <= now())
--        ORDER BY nextAttemptAt LIMIT 1
--    on every claim tick (~1.2s per worker; the documented deployment runs
--    three). None of (userId, createdAt), (status, createdAt),
--    (mediaType, status, createdAt) orders by nextAttemptAt, so each tick
--    scanned the polling set and sorted it — work proportional to a video
--    backlog, repeated continuously. A slowed poll lane pushes live upstream
--    tasks toward VIDEO_HARD_TIMEOUT_MS, where a finished task is failed and
--    refunded instead of delivered. Availability, not corruption.
--
-- 2-4. Image/Order/Feedback(createdAt). The admin console lists each table with
--    ORDER BY createdAt DESC and skip/take at 60 requests/minute. Image and
--    Order only carry userId-leading indexes, and Feedback's (status, createdAt)
--    cannot order the "all statuses" tab (where: {}). Each page therefore
--    sequential-scanned and top-N-sorted the table, and count() repeated the
--    scan; deeper pages deepen the OFFSET walk. Same class pass 70 fixed for
--    User(createdAt), extended to the three tables it did not cover.
--
-- Non-concurrent creation is the accepted residual (the migration runner owns
-- the transaction); see the note in the migration that added the other
-- admin-listing index.
CREATE INDEX "Job_status_nextAttemptAt_idx" ON "Job"("status", "nextAttemptAt");
CREATE INDEX "Image_createdAt_idx" ON "Image"("createdAt");
CREATE INDEX "Order_createdAt_idx" ON "Order"("createdAt");
CREATE INDEX "Feedback_createdAt_idx" ON "Feedback"("createdAt");
