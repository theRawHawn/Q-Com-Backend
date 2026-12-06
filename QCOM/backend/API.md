# QCOM REST & Realtime API Contract Specification (API)

**Base URL:** `http://localhost:3000/api` (Production: HTTPS)  
**Realtime WebSocket URL:** `ws://localhost:3000/ws` (also accepts `/ws/v1`)  
**Authentication Scheme:** Bearer JWT (`Authorization: Bearer <accessToken>`)  

---

## 1. Authentication & Session Endpoints (`/api/auth`)

| Path | Method | Auth Required | Description |
| :--- | :--- | :--- | :--- |
| `/request-otp` | POST | None (OTP Rate Limited) | Dispatches 6-digit numeric OTP with per-challenge salt & Redis rate limiting |
| `/verify-otp` | POST | None (Auth Rate Limited) | Validates OTP atomically (`FOR UPDATE`) and returns access token + refresh token + session |
| `/refresh` | POST | None (Auth Rate Limited) | Rotates single-use refresh token, preserves `token_version`, detects replay reuse |
| `/logout` | POST | Bearer | Revokes current session record in `auth_sessions` and emits WS disconnect |
| `/logout-all` | POST | Bearer | Revokes all active `auth_sessions` & `refresh_tokens` and severs all user WebSockets |
| `/me` | GET | Bearer | Returns authenticated user profile, roles, permissions, and tenant scope |
| `/admin/login` (`/admin/auth/login`) | POST | None (Auth Rate Limited) | Admin login requiring employee code + Scrypt password (5-fail lockout, no auto-create) |
| `/admin/set-password` | POST | Bearer (Admin) | Sets Scrypt password and revokes active sessions, refresh tokens & WebSockets |
| `/admin/change-password` | POST | Bearer (Admin) | Verifies current Scrypt password, updates hash, revokes sessions/refresh/WebSockets |

---

## 2. Customer, Pricing & Order Endpoints (`/api/catalog`, `/api/checkout`, `/api/pricing`, `/api/orders`, `/api/invoices`)

| Path | Method | Auth / Role Required | Description |
| :--- | :--- | :--- | :--- |
| `/catalog/products` | GET | None | Browse geofenced catalog products |
| `/v1/cart` | GET | Bearer (`cartRateLimiter` — 60/min open) | Retrieves authenticated customer's DB-backed cart with authoritative GST/discount pricing preview |
| `/v1/cart/items` | POST | Bearer (`cartRateLimiter` — 60/min open) | Upserts/sets item quantity in customer's persistent cart |
| `/v1/cart/items/:productId` | DELETE | Bearer (`cartRateLimiter` — 60/min open) | Removes product from persistent cart |
| `/v1/cart/coupon` | POST / DELETE | Bearer (`cartRateLimiter` — 60/min open) | Attaches or clears coupon code on persistent cart |
| `/v1/cart` | DELETE | Bearer (`cartRateLimiter` — 60/min open) | Clears customer's persistent cart |
| `/v1/pricing/coupons/validate` | POST | Bearer (`couponValidationRateLimiter` — 20/min fail-closed) | Validates coupon applicability, user/global eligibility & discount preview without burning usage slot |
| `/v1/cart/delivery-location` (`/cart/delivery-location`) | POST | Bearer (`cartRateLimiter`) | Binds coordinate/address to cart and stores server-derived serviceability status |
| `/v1/profile/addresses` | GET / POST / PATCH / DELETE | Bearer | Saved address CRUD with server-side serviceability evaluation & boundary binding |
| `/v1/serviceability/check` (`/serviceability/check`, `POST /v1/serviceability`) | POST | Optional Bearer (`serviceabilityCheckRateLimiter`: 60/min user, 120/min IP) | Zero-trust server-authoritative coordinate serviceability check (ignores client-supplied `cityId`/`zoneId`/`areaId`); returns hierarchy, boundary version, selected store & `reasonCode` |
| `/checkout/quote` | POST | Optional Auth (`pricingQuoteRateLimiter` — 60/min open) | Calculates itemized quotation (duplicate-line merged, `distanceKm >= 0`, `tax_inclusive`/`tax_exclusive`, Cess, dynamic POS, server-side serviceability snapshot binding) |
| `/checkout/pricing-config` / `/pricing/pricing-config` | POST | Bearer (`SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS`) | Updates platform pricing rules |
| `/checkout/sellers-geofence/:sellerId` | POST | Bearer (`requireMerchantOwnership`) | Updates store availability & geofence radius |
| `/orders/delivery-economics/config` | POST | Bearer (`SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS`) | Updates delivery economics configuration |
| `/orders/create` | POST | Bearer (`checkoutRateLimiter`) | Places order with top-down lock DAG (`cities FOR SHARE -> operational_zones FOR SHARE -> delivery_areas FOR UPDATE -> sdaa FOR SHARE -> merchants FOR SHARE`), COD-only/fail-closed payment gate (`503 ONLINE_PAYMENT_DISABLED_COD_ONLY` / `503 PAYMENT_GATEWAY_NOT_CONFIGURED` prior to idempotency/stock/coupon writes), canonical COD alias normalization (`cash_on_delivery`/`Pay on Jobsite`/`Pay on Address`/`cod`/`cash` -> `'Pay on Delivery'`), under-lock operating-hours/capacity/store revalidation (`409 SERVICEABILITY_CHANGED_REQUOTE_REQUIRED`; `422` non-serviceable), single-use quote (`403`/`409 QUOTE_ALREADY_USED`/`PRICE_CHANGED`/`QUOTE_EXPIRED`), canonical payload fingerprint, and atomic `users FOR NO KEY UPDATE` + coupon locks |
| `/orders` | GET | Bearer | Retrieves authenticated customer's order history |
| `/orders/:orderId` | GET | Bearer (`requireOrderOwnership`) | Retrieves single order details (customer, merchant staff, assigned rider, or admin only) |
| `/orders/:orderId/cancel` | POST | Bearer (`requireOrderOwnership`) | Cancels unassigned/unpacked order with stock restitution and coupon/promo reservation release |
| `/invoices/order/:orderId` & `/text` | GET | Bearer (`requireOrderOwnership`) | Downloads GST tax invoice JSON/text (dynamic Indian FY, fail-closed GST, honest `irn: null` when IRP disabled) |
| `/invoices/order/:orderId/credit-notes` & `/text` | GET | Bearer (`requireOrderOwnership`) | Lists/prints GST Credit Notes (unique per return & type, sequential rounding parity) |
| `/v1/profile/consents` | GET / PUT | Bearer | Lists or updates DPDP consent preferences (`ORDER_FULFILLMENT`, `PROMOTIONAL_MARKETING`, `ANALYTICS_OPTIMIZATION`) with immutable history |
| `/v1/profile/data-export` | GET | Bearer | Returns portable JSON data export covering profile, saved addresses, consents, and statutory GST retention notice |
| `/v1/profile/erasure` (`DELETE /api/profile`) | POST / DELETE | Bearer | Anonymizes personal data and revokes sessions (`409 ERASURE_BLOCKED_ACTIVE_LIABILITIES` if open orders/returns or unresolved rider COD cash exist; retains immutable GL/orders/invoices) |

---

## 3. Merchant, Return & Settlement Endpoints (`/api/merchants`, `/api/returns`, `/api/settlements`)

| Path | Method | Roles Allowed | Description |
| :--- | :--- | :--- | :--- |
| `/merchants/:id/inventory` | GET | Bearer (`requireMerchantOwnership`) | Store inventory levels query |
| `/merchants/:id/inventory/:productId/restock`| POST | Bearer (`requireMerchantOwnership`) | Restocks product and fires back-in-stock alerts |
| `/merchants/:id/orders/:orderId/pack` | POST | Bearer (`requireMerchantOwnership`) | Marks order packed and ready for rider pickup |
| `/orders/:orderId/returns` | GET | Bearer (`requireOrderOwnership`) | Lists return requests for an order |
| `/returns/:returnId` | GET | Bearer (Order owner / Merchant / Admin) | Reads specific return record |
| `/returns/:returnId/review` / `receive` / `qc-inspect` | POST | Bearer (Return merchant / Admin, `returnActionRateLimiter` — 30/min fail-closed) | Processes merchant return workflow with deterministic QC refund idempotency & crash recovery |
| `/settlements/allocate` | POST | Bearer (`SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS`) | Computes and stores post-delivery settlement allocation |
| `/settlements/order/:orderId/allocation` | GET | Bearer (Merchant / Rider / Admin) | Reads order settlement breakdown |
| `/settlements/cod/remit` | POST | Bearer (`requireRiderOwnership`, `codRemittanceRateLimiter`) | Submits rider COD remittance (`SUBMITTED`; does not clear liability until receipt + verification) |
| `/settlements/rider/:riderId/cod-summary` | GET | Bearer (`requireRiderOwnership`) | Authoritative PostgreSQL rider COD metrics (A–H), open collections, remittances & disputes |
| `/settlements/cod/observability` | GET | Bearer (`SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS`) | Portfolio-wide COD collection, unverified remittance & dispute monitoring metrics |
| `/settlements/cod/remittances` | POST | Bearer (`requireRiderOwnership`, `codRemittanceRateLimiter`) | Initiates `DRAFT` or `SUBMITTED` remittance with explicit order/collection IDs or FIFO reservation |
| `/settlements/cod/remittances/:remittanceId/submit` | POST | Bearer (Owning Rider / Admin, `codRemittanceRateLimiter`) | Finalizes `DRAFT` remittance to `SUBMITTED` |
| `/settlements/cod/remittances/:remittanceId/receive` | POST | Bearer (`OPERATIONS`, `DISPATCHER`, `FINANCE_ADMIN`, `SUPER_ADMIN`) | Acknowledges physical handover (`received_by <> submitted_by`) |
| `/settlements/cod/remittances/:remittanceId/verify` | POST | Bearer (`FINANCE_ADMIN`, `SUPER_ADMIN`) | Independent finance count & GL clearance (`verified_by <> received_by`, `verified_by <> submitted_by`) |
| `/settlements/cod/remittances/:remittanceId/reject` | POST | Bearer (`OPERATIONS`, `FINANCE_ADMIN`, `SUPER_ADMIN`) | Rejects unverified remittance and releases reserved collections |
| `/settlements/cod/remittances/:remittanceId/cancel` | POST | Bearer (Owning Rider / Admin) | Cancels `DRAFT`/`SUBMITTED` remittance prior to physical receipt |
| `/settlements/cod/remittances/:remittanceId/reverse` | POST | Bearer (`FINANCE_ADMIN`, `SUPER_ADMIN`) | Posts offsetting `COD_REVERSAL` GL batch and restores rider liability |
| `/settlements/cod/disputes` | POST | Bearer (`OPERATIONS`, `FINANCE_ADMIN`, `SUPER_ADMIN`) | Opens durable COD shortage/excess/missing-collection dispute |
| `/settlements/cod/disputes/:disputeId/resolve` | POST | Bearer (`FINANCE_ADMIN`, `SUPER_ADMIN`) | Resolves dispute with immutable GL recovery, wallet deduction, receivable, or write-off |
| `/settlements/cod/riders/:riderId/ceiling-override` | POST | Bearer (`FINANCE_ADMIN`, `SUPER_ADMIN`) | Grants time-bounded audited COD dispatch ceiling override (never clears liability) |

---

## 4. Delivery Partner & Routing Endpoints (`/api/partner`, `/api/tasks`, `/api/dispatch`, `/api/routing`)

| Path | Method | Roles Allowed | Description |
| :--- | :--- | :--- | :--- |
| `/partner/duty-status` | POST | Bearer (`RIDER`) | Toggles authenticated rider online/offline duty status |
| `/tasks/:id/accept` | POST | Bearer (`RIDER`) | Atomically claims a broadcast trip leg |
| `/tasks/:id/arrived-pickup`| POST | Bearer (`RIDER` assigned / Dispatch Admin) | Records arrival at merchant warehouse (trip ownership enforced) |
| `/tasks/:id/pickup-confirm`| POST | Bearer (`RIDER` assigned / Dispatch Admin) | Confirms handover from merchant (trip ownership enforced) |
| `/tasks/:id/verify-otp` | POST | Bearer (`RIDER` assigned / Dispatch Admin) | Constant-time 6-digit delivery OTP completion & `409` replay protection |
| `/dispatch/orders/:orderId` | GET | Bearer (`requireOrderOwnership`) | Inspects dispatch offers for an order |
| `/dispatch/assignments/:assignmentId` | GET | Bearer (Customer / Merchant / Rider / Admin) | Reads dispatch assignment details |
| `/routing/reroute` / `entrance-correction` / `telemetry` | POST | Bearer (`RIDER`, Store, Dispatch Admin) | Real-time route adjustments & rider-bound telemetry |

---

## 5. Admin & Central Governance Endpoints (`/api/admin`)

All `/api/admin/*` endpoints require valid JWT `Authorization: Bearer <token>`; legacy `x-admin-role` / `x-admin-id` headers are ignored.

| Path | Method | Roles Allowed | Description |
| :--- | :--- | :--- | :--- |
| `/admin/me` | GET | Any Admin role | Returns JWT-verified admin identity and permissions |
| `/admin/cities` | GET | Any Admin role | Operational hub configurations |
| `/admin/orders` | GET | Ops / Admin / Finance Admin | Real-time global order monitor |
| `/admin/orders/:orderId/assign-rider` | POST | Ops / Admin / Dispatch (`adminSensitiveRateLimiter`) | Transactional rider assignment (`orders FOR UPDATE` -> `delivery_trips` -> `riders FOR UPDATE`) enforcing `cod_restricted` / floating cash ceiling & dispatchable status |
| `/admin/riders` | GET | Ops / Admin / Finance Admin | Fleet monitor and cash collection balances |
| `/admin/sellers` | GET | Ops / Admin | Seller KYC and GSTIN compliance |
| `/admin/sellers/:id` | DELETE | `SELLER_OPS_ROLES` | Soft-deactivates seller within schema lifecycle (`status='SUSPENDED'`, `is_online=FALSE`, `is_paused=TRUE`, `400 INVALID_ID` / `404 SELLER_NOT_FOUND`), preserving historical orders/invoices/ledgers, recording `SELLER_DEACTIVATED` audit, and bumping `geo:catalog_version` |
| `/admin/sellers/:id/approve`, `suspend`, `reactivate` | POST | `SELLER_OPS_ROLES` | Transactional merchant lifecycle transitions (`400 INVALID_ID` / `404`), audit-logged with `oldState`/`newState` and geo cache bump |
| `/admin/settlements` | GET | Admin / Finance / Ops | Payout reconciliations and statutory withholding |
| `/admin/refunds` | GET | Admin / Finance / Ops | Customer refund status queue (`refunds` ledger) |
| `/v1/admin/refunds/:refundId/confirm-cod-disbursement` | POST | `SUPER_ADMIN`, `FINANCE_ADMIN` (`adminSensitiveRateLimiter`) | Records manual NEFT/IMPS/RTGS/UPI bank transfer UTR for a `PENDING` COD return refund (`MANUAL_COD_BANK_TRANSFER`), prevents duplicate UTR (`uq_refunds_manual_utr`), clears COA `2090 -> Cr 1020`, transitions refund to `COMPLETED`, and writes `MANUAL_COD_REFUND_DISBURSED` audit log |
| `/admin/refunds/:id/{approve,reject,hold,retry}` | POST | `SUPER_ADMIN`, `FINANCE_ADMIN` (`adminSensitiveRateLimiter`) | Transactional refund actions; COD refunds require `utrNumber` (`400 MISSING_UTR_NUMBER`) and delegate to `confirmManualCodRefundDisbursement` (legacy online/manual stubs no longer forge `200 OK` without DB updates) |
| `/admin/customers` & `PATCH /status` & `POST /reset-session` | GET/PATCH/POST | Ops / Admin (`adminSensitiveRateLimiter` on mutations) | Lists customers, suspends accounts (`is_suspended` + HTTP/Refresh/WS revocation), or revokes active sessions |
| `/admin/employees/list`, `/create`, `/:id/assign-roles` | GET/POST | List: Ops/Admin; Create/Assign: `SUPER_ADMIN` only | Manages internal employee RBAC roles (self-mutation blocked) |
| `/admin/audit-logs` | GET | Admin / Finance / Ops | Redacted immutable security and transaction audit trail |
| `/admin/riders/:id/release-payout`| POST | `SUPER_ADMIN`, `FINANCE_ADMIN` | Idempotently releases rider payout batch |
| `/v1/admin/coupons` (`GET`, `POST`, `PATCH /:id`) | GET/POST/PATCH | `SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Manages coupon definitions, usage limits, funding splits & conflict groups (audited) |
| `/v1/admin/promotions` (`GET`, `POST`, `PATCH /:id`, `DELETE /:id`) | GET/POST/PATCH/DELETE | `SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Manages promotional rules (`CART_SLAB`, `BOGO`, `CATEGORY_DISCOUNT`, `FREE_DELIVERY`) |
| `/v1/admin/discounts/report` | GET | `SUPER_ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Aggregated seller vs. platform discount funding & COA `5040` subsidy report |
| `/v1/admin/observability/metrics` | GET | `SUPER_ADMIN`, `ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Rolling HTTP latency/error percentiles, PG pool stats, queue/backlog depths, worker heartbeats, backup/WAL/PITR status, Redis policy matrix |
| `/v1/admin/observability/alerts` | GET | `SUPER_ADMIN`, `ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Evaluates 21 infrastructure/worker/financial/security/DR alert rules, persists state to `operational_alert_events`, returns `externalDelivery` (`UNCONFIGURED` or webhook dispatch result when `?dispatch=true`) & SLA `escalationPolicy` |
| `/v1/admin/observability/alerts/history` | GET | `SUPER_ADMIN`, `ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Queries durable alert firing/resolved history (`?status=FIRING\|RESOLVED&severity=WARNING\|CRITICAL&limit=50`) from PostgreSQL with in-memory fallback |
| `/v1/admin/observability/readiness` | GET | `SUPER_ADMIN`, `ADMIN`, `FINANCE_ADMIN`, `OPERATIONS` | Returns consolidated readiness posture (`deploymentStage`, `codOnlyMode`, payment mode, DB/Redis health, worker heartbeats, backup/DR status, external alerting config, escalation policy) |
| `/v1/admin/geo/cities` & `/:cityId` & `/:cityId/status` | GET / POST / PATCH | Reads: Admin/Ops/Dispatcher (fail-closed `allowedCityIds` scoped; `[]` sees 0 cities); Writes: `SUPER_ADMIN` (`geoAdminMutationRateLimiter`, `400 INVALID_ID` on invalid UUIDs) | Creates, updates, and activates/suspends/deactivates Level 1 cities (audit-logged; bumps `geo:catalog_version`) |
| `/v1/admin/geo/zones` & `/:zoneId` & `/:zoneId/status` | GET / POST / PATCH | Reads: Admin/Ops/Dispatcher; Writes: `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` (strict `allowedCityIds` enforced across reads/mutations -> `403 FORBIDDEN_CITY_ACCESS`) | Creates, updates, and changes lifecycle status of Level 2 operational zones within a city (`400 INVALID_ID` on malformed UUIDs) |
| `/v1/admin/geo/delivery-areas` & `/:areaId` & `/:areaId/status` & `/:areaId/boundary` & `/:areaId/boundaries` | GET / POST / PATCH | Reads include assigned `STORE_OWNER`/`STORE_MANAGER` (IDOR-scoped to assigned areas); Writes: `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` (`allowedCityIds` enforced on `?zoneId=` / `?cityId=` & sub-resources; `512 KB` cap) | Manages Level 3 delivery areas, immutable `Polygon`/`MultiPolygon` GeoJSON (`SRID 4326`) boundary versioning, optimistic `expectedAreaVersion` locking, per-city overlap advisory locks, and adjacent/overlap checks |
| `/v1/admin/geo/boundaries/validate` | POST | `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` | Server-side dry-run GeoJSON validation (ring closure, duplicate vertices, self-intersection, holes, `MultiPolygon` disjointness, area > 1 m², `<= 5000` vertices, `512 KB` limit) |
| `/v1/admin/geo/delivery-areas/:areaId/stores` & `/:merchantId` | GET / POST / PATCH / DELETE | Reads include assigned `STORE_OWNER`/`STORE_MANAGER`; Writes: `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` (`allowedCityIds` + `400 INVALID_ID` enforced) | Assigns, updates priority/SLA/capacity overrides, pauses, or unlinks stores for a delivery area |
| `/v1/admin/geo/stats` & `/v1/admin/geo/preview` | GET / POST | `SUPER_ADMIN`, `OPERATIONS`, `ADMIN` (`allowedCityIds` scoped -> `403 FORBIDDEN_CITY_ACCESS` on cross-city coordinates/areas) | Delivery area operational metrics and uncached admin coordinate preview (`/v1/geo/*` alias supported) |

> **Checkout Rollout Flags (`COD_ONLY_MODE` & `PAYMENT_MODE=none`):** When `COD_ONLY_MODE=true`, omitted `paymentMethod` defaults to `'Pay on Delivery'` and any non-COD rail fails closed with `503 ONLINE_PAYMENT_DISABLED_COD_ONLY` before `idempotency_keys`, inventory, or coupon mutations; when `PAYMENT_MODE=none` (`COD_ONLY_MODE=false`), non-COD rails fail closed with `503 PAYMENT_GATEWAY_NOT_CONFIGURED`. `/ready` and `/health/ready` expose `payments.codOnlyMode` boolean for client gating.

---

## 6. Financial Webhook Ingestion (`/api/payments/webhook/:providerId`, `/api/webhooks/razorpay`, `/api/settlements/webhooks/payouts`, `/api/refunds/webhooks/refunds`)

- **Method:** `POST` (protected by `paymentWebhookRateLimiter`)
- **Headers:** Provider HMAC signature headers (`X-Razorpay-Signature`, etc.)
- **Behavior:** Validates cryptographic HMAC signature, performs durable deduplication, processes refunds/payouts in atomic database transactions, and returns HTTP 200 with `{ success: true, duplicate?: boolean }`.

---

## 7. Health & Telemetry Probes

- `GET /health/live`: Process liveness probe (remains `200 OK` during graceful drain until server closes).
- `GET /ready` & `GET /health/ready`: Database and Redis readiness check (returns `200 READY` or `503 NOT_READY`; immediately returns `503 DRAINING` once `SIGTERM` shutdown starts). In `NODE_ENV=production`, strips internal `error`, `warning`, `payments.mode`, and `payments.provider` details.

