# QCOM Platform — External Integrations & Service Adapters (INTEGRATIONS)

---

## 1. Primary Infrastructure Integrations

### 1.1 PostgreSQL 16 + PostGIS 3.4 (Authoritative Database & Spatial Engine)
- **Status:** **REAL INTEGRATION (ACTIVE)**
- **Role:** Authoritative ACID storage for financial ledgers, catalog, inventory, orders, auth sessions, idempotency records, and GiST-indexed WGS84 (`SRID 4326`) PostGIS geofence boundaries (`ST_Covers`, `ST_Intersects`, `ST_Touches`, `ST_Distance`). Fails closed with `503 POSTGIS_UNAVAILABLE` if `postgis` is missing on PostgreSQL (no silent TS fallback in production/staging).
- **Connection Management & TLS:** `pg.Pool` defaults to 10 maximum clients per process, a 30,000ms idle timeout, and a 5,000ms connection-acquisition timeout. Non-local production/staging connections enforce SSL/TLS (`DATABASE_SSL_MODE=verify-full`, `DATABASE_SSL_REJECT_UNAUTHORIZED=true`, optional `DATABASE_CA_CERT`). Configure `DATABASE_MAX_POOL_SIZE` against the total deployment connection budget; all in-process workers share this pool.

### 1.2 Redis 7.0.15 (Caching, Rate Limiting & Pub/Sub)
- **Status:** **REAL INTEGRATION (EPHEMERAL DATA AND DISTRIBUTED ADMISSION)**
- **Pinned Version (Dev / Docker / CI):** Strictly pinned to **Redis `7.0.15`** (`redis:7.0.15-alpine`, defined in `src/config/redisVersion.ts` and enforced via `scripts/verify-redis-version.ts`). Production deployments should use a Managed Redis HA Cluster (`>= 7.0.15`) over TLS (`rediss://`, `REDIS_TLS_REJECT_UNAUTHORIZED=true`, optional `REDIS_CA_CERT`).
- **Role:** Caching, WebSocket pub/sub, and distributed Lua sliding-window rate-limit counters.
- **Fail-Safe:** Standalone local development (`NODE_ENV=development` without `FORCE_REDIS=1`) may gracefully fall back when Redis is absent. **Integration tests and CI (`FORCE_REDIS=1`) never use in-memory fallbacks** and abort immediately if Redis is unreachable or does not report `redis_version:7.0.15`. Production rate-limit counters never fall back to process-local state: sensitive route policies return `503` when Redis is unavailable. The general request guard logs and marks its fail-open behavior. Cache reads may still fall back to PostgreSQL; PostgreSQL remains authoritative.

---

## 2. Payment Gateway Integration Posture

- **Current Status:** **PROVIDER-AGNOSTIC ABSTRACTION WITH MOCK SANDBOX**
- **Live Payment Gateway:** **NOT SELECTED / NOT INTEGRATED (BY DESIGN)**
- **Implementation Detail:**
  - `PaymentProvider` interface (`src/modules/payments/provider/PaymentProvider.ts`) defines payment creation, capture, verification, refund, and webhook signature validation contracts.
  - `MockPaymentProvider` (`src/modules/payments/provider/MockPaymentProvider.ts`) executes local deterministic simulations for all test and sandbox environments.
  - In production (`NODE_ENV=production`), `validateProductionSecurity()` explicitly forbids `PAYMENT_MODE=mock` (`none` pre-PSP mode fails closed cleanly on online checkouts before stock/coupon/`idempotency_keys` allocation until a PSP is selected and onboarded; setting `COD_ONLY_MODE=true` further defaults omitted `paymentMethod` to `'Pay on Delivery'` and blocks non-COD checkout with `503 ONLINE_PAYMENT_DISABLED_COD_ONLY`).
  - Manual COD return refunds use `provider_id = 'MANUAL_COD_BANK_TRANSFER'` and stage as `PENDING` on COA `2090` with zero external payout calls; `COMPLETED` settlement occurs solely after finance enters a unique bank `utrNumber` via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement`.
  - Webhook processing handles HMAC-SHA256 signature verification and durable deduplication.

---

## 3. Telephony & Notification Adapters

- **Current Status:** **DECOUPLED OUTBOX PATTERN WITH MOCK PROVIDER**
- **SMS / Push Provider:** Handled through `notificationService.ts`.
- **Telephony Mode:** Set to `mock` by default in development and test environments to prevent SMS leakage (`validateProductionSecurity()` forbids `mock` in production). Real integration adapters are pluggable via outbox event subscribers (`ORDER_CREATED`, `OrderPlaced`, `ReturnCompleted`).

---

## 4. Real-Time Telemetry & WebSockets

- **Status:** **ACTIVE NATIVE INTEGRATION**
- **Technology:** `ws` WebSocket library mounted on HTTP server at `/ws/v1`.
- **Pub/Sub Cluster Backplane:** Redis pub/sub backplane relays broadcast events across horizontal backend instances.

---

## 5. External Operational Alerting Webhook Sink

- **Current Status:** **IMPLEMENTED CLIENT & HMAC SIGNING — EXTERNAL ENDPOINT `UNCONFIGURED` BY DEFAULT**
- **Implementation:** `src/modules/observability/alertService.ts` (`OperationalAlertService`) persists firing/resolved alerts to PostgreSQL `operational_alert_events` (`Migration 034`) with anti-storm deduplication (`ALERT_COOLDOWN_SECONDS`).
- **Transport:** When `ALERT_WEBHOOK_URL` (`https://` required in `NODE_ENV=production`) and `ALERT_WEBHOOK_SECRET` (>= 16 chars) are provided, dispatches bounded retries with `X-QCOM-Alert-Signature: sha256=<hex>` (`HMAC-SHA256`) to any compatible webhook/incident-management receiver (Slack, PagerDuty bridge, Opsgenie, custom receiver). When unset, `externalDelivery.status` reports `UNCONFIGURED`.
