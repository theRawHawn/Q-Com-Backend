# Runbook 03 — Background Worker Failure & Outbox Dead-Letter Backlog

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `BACKGROUND_WORKER_STOPPED` (`CRITICAL`, active worker heartbeat stale > threshold)
- `OUTBOX_PENDING_BACKLOG` (`WARNING` >= 500, `CRITICAL` >= 5000 on `metrics.queues.outboxPending`)
- `REPEATED_WORKER_FAILURES` (`CRITICAL`, `metrics.workers.workerFailuresTotal >= 5`)
- `OUTBOX_DEAD_LETTER_BACKLOG` (`CRITICAL`, `metrics.queues.outboxDeadLetter > 0`)

---

## 1. Architecture Context
- **Outbox Relayer (`src/modules/outbox/outboxService.ts`):** Uses lease-fenced PostgreSQL polling (`idx_outbox_pending_lease` / `idx_outbox_status_next_attempt`) with bounded jittered exponential backoff and `DEAD_LETTER` after max retries (`attempt_count`), plus active worker heartbeat tracking (`metricsService.recordWorkerHeartbeat('outbox_relayer')`). Core domain consumers (`ORDER_CREATED`, `OrderPlaced`, `OrderCancelled`, `PaymentConfirmed`, `ReturnCompleted`, etc.) are registered idempotently on startup (`registerCoreConsumersIdempotent()`).
- **Financial Recovery Worker (`src/modules/recovery/financialRecoveryWorker.ts`):** Claims expired leases with bounded jitter backoff (`computeWorkerBackoff`: `5s` min to `30m` max), records heartbeats (`financial_recovery_worker`), and records worker errors via `metricsService.recordWorkerFailure()`.
- **Inventory Reservation Reaper:** Reaps expired `inventory_reservations` on a 30s `.unref()` interval cleanly drained on `SIGTERM`.

---

## 2. Diagnosis Steps
1. Inspect queue and worker heartbeat metrics via `GET /api/v1/admin/observability/metrics`.
2. Query dead-lettered and failing outbox events using `qcom_readonly` (`DATABASE_REPORTING_URL`):
   ```sql
   SELECT id, event_type, aggregate_type, aggregate_id, status, attempt_count, last_error, created_at, next_attempt_at
   FROM outbox_events
   WHERE status IN ('DEAD_LETTER', 'FAILED')
   ORDER BY next_attempt_at DESC NULLS LAST, created_at DESC
   LIMIT 50;
   ```
3. Check if `last_error` shows `NO_REGISTERED_CONSUMER:<eventType>` vs transient downstream failure (DB timeout, WebSocket fanout, etc.).

---

## 3. Mitigation & Safe Replay
1. **If `NO_REGISTERED_CONSUMER` for a legitimate event:** Deploy a code fix registering that handler in `registerCoreConsumersIdempotent()` BEFORE replaying.
2. **If transient downstream error is resolved:** Reset only verified recoverable `DEAD_LETTER` rows to `PENDING` cleanly inside an authorized maintenance transaction:
   ```sql
   UPDATE outbox_events
   SET status = 'PENDING',
       attempt_count = 0,
       next_attempt_at = NOW(),
       lease_token = NULL,
       lease_expires_at = NULL
   WHERE id = '<verified-event-uuid>'
     AND status = 'DEAD_LETTER';
   ```
3. **Never delete dead-lettered financial/order events blindly**, as downstream notifications, stock alerts, or read-model consumers may rely on them.

---

## 4. Verification Before Closing
- `metrics.queues.outboxDeadLetter === 0` (`OUTBOX_DEAD_LETTER_BACKLOG` returns `triggered: false`).
- `BACKGROUND_WORKER_STOPPED` and `OUTBOX_PENDING_BACKLOG` return `triggered: false`.
- `outboxPending` drains back to baseline (< 10 during idle traffic).
