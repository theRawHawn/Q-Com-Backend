# QCOM Platform — Troubleshooting & Operational Debugging Guide (DEBUGGING)

---

## 1. Health & Readiness Diagnostics

| Endpoint | Expected Status | Troubleshooting Action on Failure |
| :--- | :--- | :--- |
| `GET /health/live` | `200 OK` | Process is unresponsive or Node.js event loop blocked. Check heap dumps or process restart logs. |
| `GET /ready` (`GET /health/ready`) | `200 OK` | PostgreSQL database connection or Redis cluster failed (`NOT_READY`), or instance is actively draining `SIGTERM` (`503 DRAINING`). Check `DATABASE_URL` connectivity, pool saturation, and `/api/v1/admin/observability/alerts`. |

---

## 2. Common Operational Issues & Remediation

### 2.1 Database Advisory Lock Deadlock
- **Symptom:** Migration script hangs on startup waiting for `pg_advisory_lock(42424242)`.
- **Cause:** Previous deployment worker crashed or timed out mid-migration.
- **Resolution:**
  ```sql
  SELECT pg_advisory_unlock(42424242);
  ```

### 2.2 Payment State Machine Re-query
- **Symptom:** Payment intent stuck in `PROCESSING` state.
- **Diagnostics:** Check `payment_intent_recovery_leases` table to verify whether a recovery worker holds an active lease:
  ```sql
  SELECT * FROM payment_intent_recovery_leases WHERE status = 'ACTIVE';
  ```
- **Resolution:** `financialRecoveryWorker` will automatically claim expired leases with bounded jitter backoff (`computeWorkerBackoff`: 5s–30m) and re-query provider status.

### 2.3 Webhook Deduplication & Signature Errors
- **Symptom:** Webhook returns `400 Bad Request: INVALID_WEBHOOK_SIGNATURE`.
- **Diagnostics:** Verify that the incoming `X-Razorpay-Signature` matches the computed HMAC-SHA256 signature using `RAZORPAY_WEBHOOK_SECRET`.
- **Symptom:** Webhook returns `{ success: true, duplicate: true }`.
- **Diagnostics:** Normal behavior. An event with the same `event_id` was already processed, and duplicate side-effects were prevented.

### 2.4 WebSocket Handshake Failure
- **Symptom:** Client connection to `/ws/v1` receives `401 Unauthorized`.
- **Resolution:** Ensure client includes `?token=<valid_jwt>` in query parameters or passes `Authorization: Bearer <jwt>`. Query params are redacted from HTTP logs (`sanitizeUrlForLog`). Expired, revoked, suspended, or DPDP-erased sessions will be rejected.

---

## 3. Security Warning

**Never log raw passwords, OTP codes, bearer tokens, session keys, PANs, bank accounts, UPI VPAs, DB/Redis URLs, or payment gateway secrets.**  
`requestLogger.ts`, `errorHandler.ts`, `redis.ts`, and `auditService.ts` automatically scrub query parameters, connection credentials, production stack traces, and sensitive audit payload fields before writing logs or `audit_logs`.

## 4. Rate-Limiter Degradation

- `429 RATE_LIMIT_EXCEEDED`: inspect the route's `Retry-After` header and verify whether the client is retrying across equivalent aliases, which share a policy scope.
- `503 RATE_LIMIT_UNAVAILABLE`: Redis could not enforce a security-sensitive distributed limit (`otpRequest`, `otpVerify`, `paymentMutation`, `codRemittanceVerification`, `pricingCouponReturn`). Check Redis connectivity and latency (`runbooks/02-redis-outage.md`); do not disable the fail-closed route policy to restore traffic.
- `X-RateLimit-Status: unavailable`: Redis is unavailable for the general availability guard, which is intentionally fail-open. Sensitive endpoint guards still reject requests if their distributed check fails.
- Check `TRUST_PROXY_CIDRS` against the actual ingress peer addresses. If unset, `X-Forwarded-For` is ignored and rate limiting uses the direct peer address.

## 5. Pricing, GST, Return QC & Check 14 Diagnostics (Sprint 16.1)

- **`409 QUOTE_ALREADY_USED` / `PRICE_CHANGED` / `QUOTE_EXPIRED`:** Quotes are single-use (`pricing_calculation_snapshots.converted_at`) and ownership-checked (`403 QUOTE_ACCESS_DENIED`). Re-fetch `/api/v1/pricing/quote` and retry with a fresh `Idempotency-Key`.
- **`422 TAX_RULE_NOT_FOUND` / `UNVERIFIED_TAX_CLASSIFICATION`:** Fail-closed guard indicating missing active rows in `statutory_tax_rules` (`DELIVERY_GST` / `HANDLING_GST`) or unverified `products.is_tax_classification_verified`. Configure statutory rules via SQL migration/seed — never hardcode rates.
- **`409 RETURN_QC_IN_PROGRESS`:** A 3-phase QC refund is currently `PROCESSING` for that return. Wait or inspect `refunds` by `order_returns.refund_id`; safe retry with the same returnId reuses a `COMPLETED` refund without double-refunding.
- **Check `14E–14J` (`ORDER_INVOICE_TOTAL_DRIFT`, `INVOICE_LINE_ITEMS_DRIFT`, `CREDIT_NOTE_INTEGRITY_DRIFT`, `COA_5040_SUBSIDY_DRIFT`, `UNBALANCED_JOURNAL_BATCH`):** Reconciliation is strictly read-only (`getReportingPool()`). Never mutate historical GL or credit-note rows directly; post an authorized adjusting entry or resolve after reviewing `reconciliation_discrepancies`.

## 6. Least-Privilege Roles, Observability, Backup/PITR & DPDP Diagnostics (Sprint 16.2–16.3)

- **`42501 permission denied` on `qcom_internal`, `schema_migrations`, or protected financial `DELETE` in runtime API:** Expected when `qcom_app_runtime` attempts DDL or unauthorized access/deletion on protected tables (`Migrations 033 & 034`). Run schema migrations solely using `DATABASE_MIGRATION_URL` (`qcom_migrator`) and re-run `npm --prefix QCOM/backend run db:roles:provision` after new migrations.
- **Observability, Durable Alerts & Runbook Triage:** Query `GET /api/v1/admin/observability/metrics`, `/alerts` (`?dispatch=true`), `/alerts/history`, and `/readiness` (Admin Bearer required). Follow the returned `runbooks/01-*.md` through `runbooks/14-*.md` guide for each active alert (`UNCONFIGURED` external delivery means `ALERT_WEBHOOK_URL` is unset). Connection-string/bearer credentials in DB/Redis/alert errors are automatically masked via `redactSensitiveText()`.
- **`409 ERASURE_BLOCKED_ACTIVE_LIABILITIES`:** User requested `POST /api/v1/profile/erasure` (`DELETE /api/profile`) while having open in-flight orders or unsettled rider COD cash liabilities (`floating_cash_balance > 0` or open `cod_remittances`). Clear order/COD custody before retrying erasure.
- **Database Backup, Isolated PITR & Load/Soak Drills (`db:backup:verify`, `scripts/pitr-verify.ts`, `load:staging`):** Uses `pg_dump`/`pg_restore` (or matching PostgreSQL 16 Docker binary via `PG_DOCKER_CONTAINER`) for SHA-256 + corruption rejection + row-count parity, isolated ephemeral `postgres:16.6-alpine` containers for WAL archiving + `pg_basebackup` + timestamp cutoff PITR verification, and `scripts/load-and-soak-test.ts` for staging baseline/burst/soak/financial load diagnostics.

---

## 7. Geographic Serviceability & PostGIS Diagnostics (Sprint 16.5–16.6)

- **`503 POSTGIS_UNAVAILABLE` / Fresh `qcom_migrator` Schema Errors:** PostgreSQL 16 lacks `CREATE EXTENSION postgis` or `public` schema ownership was not handed to `NOSUPERUSER qcom_migrator`. Never silently approximate boundaries on PostgreSQL; run `db:roles:provision` (or `prepareMigratorSchemaAndExtensions()`) under superuser first, verify `SELECT PostGIS_Full_Version();`, and use `postgis/postgis:16-3.4-alpine` in Docker/CI.
- **`409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`:** A quote's resolved delivery area, boundary version, or assigned store changed prior to `POST /api/orders/create` (checked under top-down `cities -> operational_zones -> delivery_areas -> sdaa -> merchants` lock DAG). Prompt client to refresh `/api/v1/serviceability/check` + `/api/v1/pricing/quote`.
- **`409 OVERLAPPING_DELIVERY_AREA` / `VERSION_CONFLICT`:** Another active non-overlapping area in the same city shares interior space (`ST_Intersects AND NOT ST_Touches`, serialized by per-city `pg_advisory_xact_lock`), or `expectedVersion`/`expectedAreaVersion` is stale. Touching edges (`ST_Touches`) are allowed; intentional overlap requires `allowOverlap=true`.
- **`400 INVALID_ID` vs `403 FORBIDDEN_CITY_ACCESS`:** Non-UUID path parameters fail cleanly with `400 INVALID_ID`. `OPERATIONS`/`ADMIN`/`DISPATCHER` tokens with empty `allowedCityIds: []` are fail-closed (`0` cities visible, `403 FORBIDDEN_CITY_ACCESS` on city/zone/area/store/preview routes).
- **Redis Geo Cache Drift / Key Loss (`geo:catalog_version`):** Serviceability keys use `toFixed(6)` (~0.11 m resolution) and `expectedVersion` write-fencing so slow reads cannot poison bumped versions; capacity releases (cancel, OTP delivery, reservation expiry reap) trigger `bumpGeoCacheIfCapacityCapped()`. If Redis restarts and `geo:catalog_version` vanishes, `geoCache.ts` seeds a monotonic epoch value (`SET NX`) and flushes `pendingRedisBumpCount` on reconnect.
- **`422` Serviceability Rejections (`OUTSIDE_SERVICE_AREA`, `CITY_NOT_ACTIVE`, `ZONE_INACTIVE`, `DELIVERY_AREA_INACTIVE`, `STORE_UNAVAILABLE`, `DELIVERY_CAPACITY_EXHAUSTED`, `TEMPORARILY_UNAVAILABLE`):** Verify hierarchy activation chain, operating hours, and store coverage via `POST /api/v1/admin/geo/preview` (uncached); follow `runbooks/14-geographic-serviceability-activation.md`. Note that `DELETE /api/admin/sellers/:id` soft-deactivates a merchant (`status = 'SUSPENDED'`, `is_online = false`, `is_paused = true`) while preserving historical orders/invoices/ledgers and bumping `geo:catalog_version`, producing `STORE_UNAVAILABLE` until `POST /api/admin/sellers/:id/reactivate`.

---

## 8. COD-Only Pilot, Manual Refund & Rider Dispatch Diagnostics (Sprint 16.7)

- **`503 ONLINE_PAYMENT_DISABLED_COD_ONLY` / `503 PAYMENT_GATEWAY_NOT_CONFIGURED`:** Returned by `POST /api/orders/create` (and `/api/checkout`) **before** `idempotency_keys` insertion when `COD_ONLY_MODE=true` (non-COD method) or `PAYMENT_MODE=none` without COD selected. Supported COD aliases (`Pay on Delivery`, `Cash on Delivery`, `cash_on_delivery`, `Pay on Jobsite`, `cod`) are normalized server-side to `'Pay on Delivery'`.
- **`400 MISSING_UTR_NUMBER` / `409 DUPLICATE_MANUAL_UTR` on Admin Refund Completion:** COD return refunds stage as `PENDING` under `provider_id = 'MANUAL_COD_BANK_TRANSFER'` on COA `2090`. Finance staff (`SUPER_ADMIN` / `FINANCE_ADMIN`) must confirm real bank disbursement with a unique `utrNumber` via `POST /api/v1/admin/refunds/:refundId/confirm-cod-disbursement` (or `/api/admin/refunds/:id/approve` with `{ utrNumber }`). Duplicate UTR values fail cleanly via `uq_refunds_manual_utr`.
- **`409 RIDER_COD_RESTRICTED` / `409 RIDER_CASH_LIMIT_EXCEEDED` on Rider Assignment:** `POST /api/admin/orders/:orderId/assign-rider` acquires `orders -> delivery_trips -> riders FOR UPDATE` and blocks assigning restricted or over-ceiling riders to COD orders. Clear rider cash remittances/disputes (`runbooks/06-cod-reconciliation.md`) before reassigning.


