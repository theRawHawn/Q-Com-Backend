# QCOM Automated Testing Architecture & Suite Guide (TESTING)

**Test Framework:** Node.js Native Test Runner / `tsx` Execution  
**Current Test Coverage:** 67 Comprehensive Test Suites + Real PostgreSQL 16 (PostGIS 3.4) / Redis 7.0.15 Integration Harness (incl. Multi-Process Workers) + Container Verification  
**Required Real Services:** PostgreSQL 16 + PostGIS (`>= 3.4`, `postgis/postgis:16-3.4-alpine`) & Redis **7.0.15** (`redis:7.0.15-alpine`)  

---

## 1. Preflight Service & Version Requirements

Integration tests execute against real PostgreSQL 16 with PostGIS 3.4 and Redis **7.0.15** (`FORCE_REDIS=1`)—no in-memory SQL, mocked PostGIS, or Redis mocks are substituted for real-service integration suites.

Before running `tests/run-all-tests.ts`, a mandatory preflight check (`verifyRedisExactVersion()` in `scripts/verify-redis-version.ts`) runs `INFO server` against `REDIS_URL` and asserts exact `redis_version:7.0.15`:
- If Redis is unreachable or reports any version other than `7.0.15` (or if `EXPECTED_REDIS_VERSION` conflicts with `7.0.15`), the test runner aborts immediately with exit code `1` and displays expected (`7.0.15`), actual version, and remediation commands.
- You can run the Redis preflight check independently:
  ```bash
  npm --prefix QCOM/backend run verify:redis
  ```

---

## 2. Test Commands

- **Run Complete Master Test Battery (from `QCOM/backend`):**
  ```bash
  npm test
  ```

- **Run Real-Service Integration Harness (isolated disposable PG 16 DB + Redis 7.0.15):**
  ```bash
  npm --prefix QCOM/backend run test:integration:real-services
  ```

- **Run Automated PostgreSQL Backup, Corruption-Rejection & Restore Drill:**
  ```bash
  npm --prefix QCOM/backend run db:backup:verify
  ```

- **Run Isolated Container WAL Archiving & PITR Verification Drill (requires Docker daemon):**
  ```bash
  npx tsx QCOM/backend/scripts/pitr-verify.ts
  ```

- **Run Reproducible Staging Load, Burst, Soak & Financial Suite:**
  ```bash
  npm --prefix QCOM/backend run load:staging -- --mode=all
  ```

- **Provision Least-Privilege PostgreSQL Roles (`qcom_migrator`, `qcom_app_runtime`, `qcom_readonly`):**
  ```bash
  npm --prefix QCOM/backend run db:roles:provision
  ```

- **Run Production Dependency Security Audit:**
  ```bash
  npm --prefix QCOM/backend audit --omit=dev --audit-level=high
  ```

- **Run an Individual Test Suite:**
  ```bash
  npx tsx QCOM/backend/tests/<test-suite-name>.test.ts
  ```

---

## 3. Test Battery Organization & Suite Matrix (67 Suites)

| Milestone / Sprint | Suite File | Scope Covered |
| :--- | :--- | :--- |
| **Foundations** | `migrations.test.ts`, `seeds.test.ts`, `constraints.test.ts`, `middleware.test.ts`, `redis-cache.test.ts`, `app-health.test.ts` | Schema integrity, foreign keys, seed data, Redis cache, health |
| **Security & Auth** | `auth-rbac.test.ts`, `jwt-security.test.ts`, `auth-remediation.test.ts` | Token lifecycle, RBAC enforcement, session security |
| **Domain Models** | `idor-resource.test.ts`, `pricing-tax.test.ts`, `business-model.test.ts` | Object-level authorization, Indian GST rules |
| **Domain & Dispatch** | `sprint4-migration.test.ts`, `sprint5-dispatch.test.ts`, `sprint8-realtime-notifications.test.ts`, `sprint9-returns-cancellations.test.ts` | Consolidated schema, rider assignment, WebSocket room subscriptions, returns |
| **Payments & Ledgers** | `sprint6-payments.test.ts`, `sprint7-settlements.test.ts` | Payment state machine, double-entry trial balance |
| **Cache & Overload Resilience** | `sprint9-1-bloom-resilience.test.ts`, `sprint9-1-remediation.test.ts`, `sprint9-2-subscriber-cache-resilience.test.ts` | Bloom filter, subscriber lifecycle, cache stampede protection |
| **Financial Recovery** | `sprint10-1a-decoupling.test.ts`, `sprint10-1c-recovery-webhooks.test.ts` | Recovery worker, webhook HMAC, outbox idempotency |
| **Inventory Integrity** | `sprint11-5-inventory-remediation.test.ts`, `sprint11-6-payment-inventory-remediation.test.ts`, `sprint11-7-selective-reservations-and-stock-alerts.test.ts`, `sprint11-8-concurrency-and-integrity.test.ts` | Concurrency contention, zero-oversell, cancellation |
| **Payment Neutrality** | `sprint12-payment-provider-agnostic.test.ts`, `sprint12-5-recovery-concurrency-and-provider-neutrality.test.ts` | Mock sandbox provider, recovery leases, state reconciliation |
| **Cross-Panel Orchestration**| `sprint13-cross-panel-integration.test.ts`, `sprint13-1-production-security-and-recovery.test.ts` | End-to-end multi-role workflows across all 4 apps |
| **PostgreSQL 16 Staging**| `four-app-compatibility.test.ts`, `sprint14-staging-validation.test.ts`, `sprint14-1-real-postgresql16.test.ts`, `sprint14-2-workflow-closure.test.ts`, `sprint14-3-staging-release-candidate.test.ts` | Real PostgreSQL 16 verification, advisory locks, release candidate |
| **Security & Scale Gates** | `sprint14-4-auth-idor-security-gate.test.ts`, `sprint14-5-payment-idempotency-and-integrity.test.ts`, `sprint14-6-scalability-and-multi-instance.test.ts`, `sprint14-7-authentication-and-credential-security.test.ts` | IDOR protection, WebSocket auth, multi-instance safety, password hashing |
| **Payment Integrity Audits** | `sprint15-1-payment-idempotency-and-integrity.test.ts` through `sprint15-1-8-build-failure-and-refund-integrity.test.ts` (8 suites) | Duplicate webhooks, transaction rollback, lease reclamation, refund integrity |
| **Capacity & Real DB Concurrency** | `sprint15-2-capacity-concurrency-and-resilience.test.ts`, `sprint15-2-1-concurrency-authorization-and-resilience.test.ts`, `sprint15-2-2-real-database-concurrency-and-sync.test.ts` | High-concurrency contention, RBAC, real DB sync |
| **PG 16 & Redis 7.0.15 Closure** | `sprint15-2-3-real-pg16-redis7-infrastructure.test.ts`, `sprint15-2-4-inventory-lifecycle-and-financial-integrity.test.ts`, `sprint15-2-5-git-sync-and-financial-integrity-closure.test.ts` | Exact Redis `7.0.15` & PG 16 verification, full inventory & ledger lifecycle |
| **Security & Access-Control Hardening** | `sprint15-4-security-and-access-control-hardening.test.ts` | Header spoofing, passwordless/auto-create login defense, salted OTP race, `token_version` HTTP/WS enforcement, IDOR across all 4 apps, RBAC escalation, suspension & CORS |
| **Financial Ledger & Settlement Integrity** | `sprint15-5-financial-ledger-settlement-integrity.test.ts` | PG 16 immutability triggers (`LEDGER_IMMUTABLE`), money validation, concurrent payout race, FIFO partial allocation settlement, post-payout partial/full clawbacks & `1040->2020` offset, post-`PAID` bank reversals, idempotent COD remittance, server-derived COD OTP verification, refund rollback & global trial balance |
| **Transaction, COD & Reverse-Trip Integrity** | `sprint15-7-transaction-cod-reverse-trip-integrity.test.ts` | Reverse logistics trip uniqueness, concurrent OTP completion & rollback recovery, lock-free external refund boundary, strict GPS candidate filtering |
| **Gateway-Agnostic Payment Infrastructure** | `sprint15-8-gateway-agnostic-payment-infrastructure.test.ts` | PaymentProvider boundary (`DisabledPaymentProvider`), CAS state machine, PG-backed idempotency keys, multi-partial refund ceilings, reconciliation discrepancies & recovery escalation |
| **COD Cash Accountability & Reconciliation** | `sprint15-9-cod-cash-accountability.test.ts` | Server-derived `cod_collections`, COD return refund staging on COA `2090` -> manual UTR payout on `1020`, decimal metrics A–H, ceiling blocking/overrides, 3-stage remittance SoD (`submitted <> received <> verified`), shortage/excess disputes, reversals, COD reconciliation checks 13–13F, Redis fail-closed rate limiting |
| **Pricing, GST, Coupons & Promotions Integrity** | `sprint16-0-pricing-gst-coupons-promotions.test.ts` | Decimal-safe `bignumber.js` GST (`tax_inclusive`/`tax_exclusive`, Cess, fail-closed `422`), dynamic POS (`indian_states`), coupon `FOR UPDATE` concurrency & slot release, promotions (`CART_SLAB`, `BOGO`, `FREE_DELIVERY`), DB carts & `409 PRICE_CHANGED`/`QUOTE_EXPIRED`, prorated partial/full returns & GST Credit Notes, honest `irn: null`, COA `5040` GL parity, Check 14 reconciliation & admin RBAC |
| **Independent Financial Integrity Verification & Remediation** | `sprint16-1-independent-financial-integrity.test.ts` | Duplicate-line merge & `distanceKm` bounds, quote ownership/merchant/single-use/drift checks, canonical POS idempotency fingerprint, discount remainder rounding, under-lock `PROMOTION_INACTIVE`, `FREE_DELIVERY` return safety, auto-linked parent invoice & 3-step sequential partial return ₹0.00 parity, 3-phase QC crash recovery, COA `5040` full unwind, Check `14E–14J` & Redis rate-limiter failure modes |
| **Production Security, Privilege Isolation & Resilience** | `sprint16-2-production-security-and-resilience.test.ts` | Zero-downtime JWT previous-secret overlap, fail-closed `DATABASE_URL !== DATABASE_MIGRATION_URL`, Redis/URL/audit scrubbing, idempotent outbox consumers & worker jitter backoff, `/ready` `503 DRAINING` & prod redaction, admin observability metrics/alerts RBAC, DPDP consents/data-export/erasure & active-liability blocks |
| **Production Infrastructure Readiness & Alerting** | `sprint16-3-production-readiness-and-alerting.test.ts` | Zod v4 validation, strict boolean `DATABASE_SSL_REJECT_UNAUTHORIZED`/`EINVOICING_ENABLED`, Phase E prod config checks & `provision-db-roles` prod guard, HSTS & `Permissions-Policy`, all 21 alert conditions, durable `operational_alert_events`, HMAC-SHA256 webhook sink & cooldown suppression, admin alert history/readiness RBAC, concurrent `Idempotency-Key` & worker heartbeat recovery |
| **Cloud Staging, Container, Alerting & DR Verification** | `sprint16-4-cloud-staging-dr-verification.test.ts` | `Dockerfile`/`.dockerignore`/`tsconfig.build.json`/standalone `ioredis` & compiled migrator paths, `DEPLOYMENT_STAGE` cross-resource isolation, DB `DATABASE_SSL_MODE` & Redis `rediss://` TLS CA/validation helpers, secret scrubbing (`redactSensitiveText`), all 12 webhook delivery failure/HMAC/retry/cooldown/recovery scenarios, `COD_ONLY_MODE`, and load/soak smoke tests |
| **Geographic Serviceability, Geofencing & Delivery Zones** | `sprint16-5-geographic-serviceability.test.ts` | WGS84/GeoJSON validation (`Polygon` w/ holes, `MultiPolygon`, self-intersection, `413` size guard, `[lng, lat]` order), RBAC/IDOR/cross-city isolation (`allowedCityIds`), adjacent vs overlapping area rules, inclusive boundary edge coverage, closed operating hours, store inventory/capacity/distance ranking, saved address + cart + quote + order checkout revalidation, anti-TOCTOU `409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`, `v1` order snapshot immutability, concurrent capacity/optimistic-lock races, zero-mutation failures, and rate limiting (`429`) |
| **Independent Geographic Integrity Verification & Remediation** | `sprint16-6-geographic-integrity-audit.test.ts` | Groups 1–6: Migration `036` indexes (`idx_delivery_areas_active_boundary`, `idx_sdaa_delivery_area_active`), `ensurePostGisExtension`/`prepareMigratorSchemaAndExtensions`, fail-closed `allowedCityIds: []` & cross-city sub-resource RBAC + `400 INVALID_ID`, under-lock operating hours check, seller geofence/lifecycle cache invalidation, cross-area shared-merchant `maxActiveOrdersOverride` capacity race & zero-orphan rollback, cancellation/OTP-delivery/reaped-reservation capacity release & cache bump, `toFixed(6)` key separation, cache read-vs-bump `expectedVersion` race guard, Redis restart recovery, atomic audit rollback, GL trial balance, and Group 6 seller `DELETE /api/admin/sellers/:id` (`SUSPENDED` + `is_online=false` + `is_paused=true`, RBAC/UUID/404, historical retention, geo invalidation & reactivation) |
| **End-to-End COD-Only Pilot Readiness & Operational Safety Gate** | `sprint16-7-cod-only-pilot-audit.test.ts` | Groups 1–7: COA `2090` + `uq_refunds_manual_utr`, fail-closed `PAYMENT_MODE=none` + `COD_ONLY_MODE=true` gating before `idempotency_keys`/inventory writes, COD alias normalization (`cash_on_delivery`/`Pay on Jobsite`/`Pay on Address`/`cod`/`cash` -> `'Pay on Delivery'`), zero-trust price/geo tamper rejection, inventory reaper safety on cancelled COD orders, full E2E COD order -> OTP delivery -> 1:1 collection -> return QC `PENDING` on `2090` -> RBAC/UTR/idempotent `confirm-cod-disbursement` -> 3-stage SoD remittance & shortage recovery -> trial balance `0` -> emergency suspension concurrency & audit |

---

## 4. Test Isolation & Database Fixtures

- Test suites execute against real PostgreSQL 16 + PostGIS (`qcom_test` or isolated schemas/databases) and real Redis **7.0.15** (or `pg-mem` + Express for local unit/regression execution when PG16/Redis 7.0.15 are not present locally, noting `run-all-tests.ts` preflight requires Redis `7.0.15`).
- Migrations `001`–`037` are applied in order using PostgreSQL advisory locks (`pg_advisory_lock`).
- Fixtures and initial seeds (`runSeeds()`) establish baseline roles, permissions, chart of accounts (incl. `2090`), statutory tax rules, and test merchants (including `EMP-001` with non-production Scrypt seed password `SEED_ADMIN_PASSWORD`).
- GitHub Actions CI (`.github/workflows/ci.yml`, verified in **Run `47609788512`** on commit `7271aed74b4b339391b6b357a805d45067777ca6`) provisions `postgis/postgis:16-3.4-alpine` (`PostgreSQL 16.4`, `PostGIS 3.4.3`) and `redis:7.0.15-alpine` (`7.0.15`), runs `verify-redis-version.ts`, applies migrations `001`–`037`, runs `seed.ts`, enforces `npm --prefix QCOM/backend audit --omit=dev --audit-level=high` (`0 vulnerabilities`), executes all 67 backend test suites (`run-all-tests.ts`, `75.44s`), compiles `dist/` (`build:dist`), builds & runs the standalone `QCOM/backend/Dockerfile` non-root container (`USER node`, zero devDeps/secrets, verified `app.js` + `ioredis` + `migrator.js` ESM load, `CONTAINER_MIGRATIONS_COUNT=37`, live boot `/health/ready` `200 READY` w/ `codOnlyMode: true`, and `SIGTERM` `ExitCode=0` — **Job `145956589069`**), and executes `npm --prefix QCOM/backend run test:integration:real-services` against isolated containers (**Job `145956589240`** — fresh `001–037` & `035 -> 036/037` upgrade under `NOSUPERUSER qcom_migrator`, PostGIS spatial & unforced planner `239`/`1,000`/`10,000` benchmarks, Sprint 16.7 multi-worker `COD_ONLY_MODE=true` + `PAYMENT_MODE=none` `50/10` inventory race, `100/20` capacity race, emergency suspension race, duplicate OTP race, concurrent `confirm-cod-disbursement` `[200, 409]`, 3-stage SoD remittance, `0.00` GL balance, Redis outage fallback, `pg_dump`/`pg_restore`, WAL/PITR, and load/soak checks).

