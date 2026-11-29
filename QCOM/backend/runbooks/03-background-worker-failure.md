# Runbook 03 — Background Worker Failure & Outbox Dead-Letter Backlog

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `OUTBOX_DEAD_LETTER_BACKLOG` (`CRITICAL`, `metrics.queues.outboxDeadLetter > 0`)
- Elevated `metrics.workers.workerFailuresTotal` or growing `metrics.queues.outboxPending`

---

## 1. Architecture Context
- **Outbox Relayer (`src/modules/outbox/outboxService.ts`):** Uses lease-fenced PostgreSQL polling (`idx_outbox_status_next_attempt`) with bounded jittered exponential backoff and `dead_letter` after max retries (`FAILED` / `DEAD_LETTER`). Core domain consumers (`ORDER_CREATED`, `OrderPlaced`, `OrderCancelled`, `PaymentConfirmed`, `ReturnCompleted`, etc.) are registered idempotently on startup (`registerCoreConsumersIdempotent()`).
- **Financial Recovery Worker (`src/modules/recovery/financialRecoveryWorker.ts`):** Claims expired leases with bounded jitter backoff (`computeWorkerBackoff`: `5s` min to `30m` max) and records worker errors via `metricsService.recordWorkerFailure()`.
- **Inventory Reservation Reaper:** Reaps expired `inventory_reservations` on a 30s `.unref()` interval cleanly drained on `SIGTERM`.

---

## 2. Diagnosis Steps
1. Inspect queue metrics via `GET /api/v1/admin/observability/metrics`.
2. Query dead-lettered and retrying outbox events using `qcom_readonly` (`DATABASE_REPORTING_URL`):
   ```sql
   SELECT id, event_type, aggregate_type, aggregate_id, status, retry_count, last_error, updated_at
   FROM outbox_events
   WHERE status IN ('DEAD_LETTER', 'FAILED')
   ORDER BY updated_at DESC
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
       retry_count = 0,
       next_attempt_at = NOW(),
       lease_owner = NULL,
       lease_expires_at = NULL
   WHERE id = '<verified-event-uuid>'
     AND status = 'DEAD_LETTER';
   ```
3. **Never delete dead-lettered financial/order events blindly**, as downstream notifications, stock alerts, or read-model consumers may rely on them.

---

## 4. Verification Before Closing
- `metrics.queues.outboxDeadLetter === 0` (`OUTBOX_DEAD_LETTER_BACKLOG` returns `triggered: false`).
- `outboxPending` drains back to baseline (< 10 during idle traffic).
