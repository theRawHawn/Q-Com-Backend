# QCOM Security & Access-Control Architecture (`SECURITY`)

**Last Hardened:** Sprint 16.6.1 — Real-Service CI Closure, Geographic Concurrency, Fail-Closed `allowedCityIds`, Seller Deactivation Lifecycle & `036` Spatial Index Hardening  
**Scope:** Unified Backend Engine (`QCOM/backend`) serving Customer, Seller, Delivery Partner, and Admin Operations applications.

---

## 1. Defense-in-Depth Trust Boundaries

| Boundary | Enforcement Mechanism | Source |
| :--- | :--- | :--- |
| **Environment & Secrets** | Zod v4 (`^4.6.7`) schema with strict boolean coercion (`parseStrictBooleanEnv`), `DEPLOYMENT_STAGE` vs `NODE_ENV` consistency & cross-stage resource isolation (blocking staging->prod / prod->staging URLs), `DATABASE_URL !== DATABASE_MIGRATION_URL !== DATABASE_REPORTING_URL`, non-local DB strong password & SSL (`DATABASE_SSL_MODE=verify-full`, `DATABASE_SSL_REJECT_UNAUTHORIZED=true`, optional `DATABASE_CA_CERT`), non-local Redis `rediss://` + `REDIS_TLS_REJECT_UNAUTHORIZED=true` + optional `REDIS_CA_CERT`, distinct JWT secrets, `PAYMENT_SECRET >= 32`, `COD_ONLY_MODE` fail-closed online guard, wildcard `*` CORS rejection, and `https://` `ALERT_WEBHOOK_URL` | `src/config/env.ts`, `src/database/connection.ts`, `src/database/redis.ts` |
| **Container Runtime** | Multi-stage `node:22-alpine` image (`Dockerfile`, `.dockerignore`), non-root `USER node`, zero `devDependencies`/tests/dotenv files, out-of-band `dist/scripts/migrate.js`, direct `node dist/src/server.js` PID 1 | `Dockerfile`, `.dockerignore`, `tsconfig.build.json` |
| **PostgreSQL Privilege Isolation** | Separated `qcom_migrator` (`NOSUPERUSER` DDL owner; PostGIS pre-installed by admin via `prepareMigratorSchemaAndExtensions()`), `qcom_app_runtime` (`NOSUPERUSER`, DML-only, no `UPDATE`/`DELETE`/`TRUNCATE` on `general_ledger_entries`, `ledger_journal_batches`, `seller_ledgers`, `rider_ledgers`, `geographic_boundary_versions`, `geographic_audit_events`; no `DELETE`/`TRUNCATE` on `orders`, `invoices`, `credit_notes`, `audit_logs`, `payment_intents`, `refunds`, `cod_collections`, `cod_remittances`, `operational_alert_events`, `cities`, `operational_zones`, `delivery_areas`, `store_delivery_area_assignments`, zero DDL, no `qcom_internal`/`schema_migrations`), and `qcom_readonly` (reporting/reconciliation; denied `webhook_events`, `auth_sessions`, `refresh_tokens`, `otp_challenges`, and `users` secret columns) | `migrations/033_*.sql`, `migrations/034_*.sql`, `migrations/035_*.sql`, `migrations/036_*.sql`, `scripts/provision-db-roles.ts` |
| **Transport, Timeouts & CORS** | Helmet + HSTS (`Strict-Transport-Security` in prod) + `Permissions-Policy` + `X-Frame-Options: DENY` + `X-Content-Type-Options: nosniff`; `CORS_ALLOWED_ORIGINS='*'` enforces `credentials: false`; CIDR-verified proxy IP (`TRUST_PROXY_CIDRS`); HTTP `requestTimeout` / `headersTimeout` / `keepAliveTimeout` bounds | `src/app.ts`, `src/middleware/securityHeaders.ts`, `src/server.ts`, `src/utils/network.ts` |
| **Authentication & Erasure Blocking** | Bearer JWT HS256 (`JWT_ACCESS_SECRET` + `JWT_ACCESS_SECRET_PREVIOUS`), live `auth_sessions`, `is_suspended = FALSE`, `deleted_at`/`anonymized_at` fail-closed blocks, `token_version` parity | `src/middleware/auth.ts`, `src/modules/auth/*`, `src/modules/rbac/rbacService.ts` |
| **Cross-Instance Revocation** | PostgreSQL `auth_sessions` + `refresh_tokens` revocation synced across nodes via Redis `qcom:ws:broadcast` `SESSION_REVOKED` / `USER_LOGOUT_ALL` | `src/modules/auth/authService.ts`, `src/modules/realtime/websocketServer.ts` |
| **Rate Limiting** | Redis-backed sliding-window limiters; security-sensitive OTP/payment/COD/return/pricing endpoints fail closed (`503`), general API fails open with `X-RateLimit-Status: unavailable` | `src/middleware/rateLimiter.ts`, `src/database/redis.ts` |
| **Log, URL & Audit Redaction** | `redactSensitiveText()` scrubs PostgreSQL/Redis embedded passwords, `Bearer` tokens, and `secret/password/api_key/token/signature` values across DB/Redis/HTTP/alert logs; strips sensitive query params and PII (`pan_number`, `bank_account_number`, `upi_vpa`, `password_hash`, `salt`, `otp`) in `audit_logs` | `src/config/env.ts`, `requestLogger.ts`, `errorHandler.ts`, `auditService.ts`, `connection.ts`, `redis.ts`, `alertService.ts` |

---

## 2. Authentication & Credential Hardening

### 2.1 Admin Authentication
- **Mandatory Password + Exact Lookup:** `POST /api/auth/admin/login` and `POST /api/admin/auth/login` validate `employeeCode` against `^[A-Z0-9_-]{3,32}$`, query strictly via `LOWER(email) = LOWER($1)` (wildcard `ILIKE` matching and silent user auto-provisioning removed), verify Scrypt `password_hash`, and perform constant-work dummy Scrypt verification when accounts do not exist or lack credentials.
- **Brute-Force Lockout:** 5 consecutive invalid attempts lock the account for 15 minutes (`users.password_locked_until`) and emit `ADMIN_LOGIN_FAILED` audit records.
- **Password Rotation Revocation:** `set-password` and `change-password` revoke all active `auth_sessions`, revoke all active `refresh_tokens`, and publish `USER_LOGOUT_ALL` to close live WebSocket connections.

### 2.2 Per-Challenge Salted OTP & Single-Use Concurrency
- `requestOtp` generates a uniform 6-digit code (`crypto.randomInt`) hashed with a unique 16-byte per-challenge `salt`.
- `verifyOtp` executes inside a PostgreSQL transaction with `FOR UPDATE` row locking on `otp_challenges`. Failed verification atomically commits `attempt_count + 1` and logs `OTP_VERIFICATION_FAILED` before returning error `400`. Valid verification marks `is_consumed = TRUE` once, preventing concurrent races or replays.

### 2.3 Refresh Token Family & `token_version` Preservation
- Refresh tokens execute single-use family rotation inside PostgreSQL transactions (`FOR UPDATE`). Replaying an already-rotated token revokes the entire token family and session (`SESSION_REVOKED`).
- `executeRefreshTokens` preserves the session's `auth_sessions.token_version` in newly minted access JWTs.

---

## 3. Authorization, RBAC & Multi-Tenant IDOR Isolation

- **Header Spoofing Eliminated:** All `/api/admin/*` compatibility endpoints require valid Bearer JWTs and explicit role guards (`ANY_ADMIN_ROLES`, `OPS_ADMIN_ROLES`, `SELLER_OPS_ROLES`, `FINANCE_ROLES`, `AUDIT_VIEW_ROLES`, `PROMO_ROLES`, `SUPER_ADMIN`). Client headers (`x-admin-role`, `x-admin-id`, `x-user-id`) are never trusted. `DELETE /api/admin/sellers/:id` enforces `SELLER_OPS_ROLES`, validates `UUID_REGEX` (`400 INVALID_ID`), transactional `FOR UPDATE` soft-deactivation (`SUSPENDED` + `is_online=false` + `is_paused=true`, preserving financial history), `SELLER_DEACTIVATED` audit logging, and `bumpGeoCatalogVersion()`.
- **Privilege Escalation Prevention:** Non-`SUPER_ADMIN` actors cannot create, update, delete, or assign `SUPER_ADMIN` / `ADMIN` / `FINANCE_ADMIN` / `OPERATIONS` / `SYSTEM` roles, nor elevate themselves. Blocked attempts return `403 PRIVILEGE_ESCALATION_DENIED` and persist `PRIVILEGE_ESCALATION_BLOCKED`.
- **Customer Isolation:** Customer reads and mutations across `/api/orders/*`, `/api/invoices/order/*`, `/api/orders/:orderId/returns`, `/api/returns/:returnId`, `/api/dispatch/orders/:orderId`, `/api/dispatch/assignments/:assignmentId`, and `/api/payments/reconcile/:orderId` strictly enforce `requireOrderOwnership` / actor checks.
- **Merchant / Seller Isolation:** `SELLER` role no longer bypasses order ownership in `orderService.getOrderById`. Merchant return workflows (`/review`, `/receive`, `/qc-inspect`) ignore forged `req.body.merchantId` and enforce authoritative store staff ownership (`CROSS_MERCHANT_RETURN_MUTATION_BLOCKED` audit on mismatch). Pricing geofence and settlement preview routes enforce merchant ownership.
- **Delivery Partner Isolation & Delivery OTP Integrity:** Partner routes (`/api/partner/duty-status`, `/api/tasks/:id/arrived-pickup`, `/api/tasks/:id/pickup-confirm`, `/api/tasks/:id/verify-otp`) enforce JWT identity and `delivery_trips.rider_id` ownership (`403 RIDER_ACCESS_DENIED`). Hardcoded delivery OTP backdoors (`1234`, `123456`, suffix matching) are removed in favor of exact-length `constantTimeCompare` and `409` replay rejection. Dispatch offer expiry, COD remittance, and routing telemetry enforce rider binding.
- **Geographic Admin RBAC, City Scope & Spatial DoS Bounds (`/api/v1/admin/geo/*`, `/api/v1/serviceability/check`):** Level 1 city mutations restrict strictly to `SUPER_ADMIN`. Zone, delivery area, boundary, and store-assignment mutations allow `SUPER_ADMIN`, `OPERATIONS`, and `ADMIN` with fail-closed `allowedCityIds` enforcement (`allowed_city_ids: []` yields zero access and `403 FORBIDDEN_CITY_ACCESS` across all `/cities`, `/zones`, `/delivery-areas`, `/stores`, `/stats`, and `/preview` endpoints, never escalating to global scope) and strict UUID parameter guards (`400 INVALID_ID`). `STORE_OWNER`/`STORE_MANAGER` are blocked from global geo mutations (`403`) and IDOR-scoped on read endpoints strictly to areas mapped to their `merchantIds`. Boundary uploads cap payloads at `512 KB` (`413`) and `5,000` vertices, and sliding-window rate limiters (`serviceabilityCheckRateLimiter` 60/min user / 120/min IP; `geoAdminMutationRateLimiter` 30/min admin) prevent spatial query saturation.

---

## 4. DPDP Privacy Controls & Known Dependency Audit Status
- **DPDP Act 2023 Baseline (`src/modules/customers/customerService.ts`):** Granular opt-in/opt-out consent tracking (`user_privacy_consents` + immutable `user_privacy_consent_history`), portable user data export (`/api/v1/profile/data-export`), and financial-safe erasure (`/api/v1/profile/erasure`) blocking active/in-flight orders or unsettled rider COD liabilities (`409`) while retaining statutory GST invoices, credit notes, and GL records under explicit legal retention basis. Legal privacy notice copy and DPO escalation workflows remain subject to legal/DPO sign-off before public launch.
- **Dependency Audit (`npm audit`):** Upgraded `zod` (`^4.6.7`, `GHSA-mrhx-c7xc-m3w5`), `ws` (`^8.23.1`, `GHSA-37g9-w4hg-h9qr`), and optional transitive `dompurify` (`3.5.1` in `package-lock.json`), so `npm --prefix QCOM/backend audit --omit=dev --audit-level=high` reports `0 vulnerabilities` (enforced on every CI run).
- **Third-Party OAuth / SSO:** OAuth2/OIDC social or enterprise SSO flows are not implemented in QCOM; authentication uses Phone OTP (Customer/Seller/Rider) and Employee Code + Scrypt password (Admin).
