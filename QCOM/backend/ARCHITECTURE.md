# QCOM Backend Architecture Specification

**Architecture Style:** Modular Monolith (Single-Process, Multi-Domain Engine)  
**Authoritative Store:** PostgreSQL 16 + PostGIS (`>= 3.4`, WGS84 / SRID 4326)  
**Ephemeral / PubSub Cache:** Redis 7.0.15 (`redis:7.0.15-alpine` pinned for dev/CI; Managed HA Redis `>= 7.0.15` in production)  
**Gateway & Real-Time:** Express 4.x + `ws` WebSocket Server  
**Target Environment:** Standalone Non-Root Container (`QCOM/backend/Dockerfile`, `node:22-alpine`, provider-neutral)  

---

## 1. System Topology & Architecture Diagram

```mermaid
graph TD
    subgraph Clients
        CA[Customer App]
        SP[Seller Portal]
        DA[Delivery App]
        AP[Admin Portal]
    end

    subgraph QCOM_Backend_Modular_Monolith [QCOM Backend Engine]
        API_GW[Express REST Router & Security Middleware]
        WS_GW[WebSocket Gateway /ws]
        
        subgraph Domain_Modules [Domain Modules]
            AUTH[Auth & RBAC Module]
            CAT[Catalog & Pricing]
            INV[Inventory Engine]
            ORD[Orders & Checkout]
            DISP[Dispatch & Delivery]
            PAY[Payment & Webhooks]
            SETT[Settlement & Ledger Engine]
            NOTIF[Notification & Outbox Bus]
        end

        subgraph Background_Workers [Background Workers]
            REC_W[Financial Recovery Worker]
            OUT_W[Outbox Event Relayer]
            STK_W[Stock Alert Consumer]
        end
    end

    subgraph Infrastructure
        PG[(PostgreSQL 16 Authoritative DB)]
        RD[(Redis 7 Ephemeral Cache & PubSub)]
    end

    CA -->|HTTP / JSON| API_GW
    SP -->|HTTP / JSON| API_GW
    DA -->|HTTP / JSON| API_GW
    AP -->|HTTP / JSON| API_GW

    CA -.->|WSS / Realtime| WS_GW
    DA -.->|WSS / Realtime| WS_GW

    API_GW --> Domain_Modules
    WS_GW --> Domain_Modules

    Domain_Modules -->|ACID SQL & Row Locks| PG
    Domain_Modules -->|Ephemeral GPS & Subscriptions| RD
    Background_Workers -->|Poll & Lease Execution| PG
    Background_Workers -->|PubSub Event Delivery| RD
```

---

## 2. Component Inventory & Module Responsibilities

| Module | Source Path | Primary Responsibility | Authoritative Tables |
| :--- | :--- | :--- | :--- |
| **Auth & RBAC** | `src/modules/auth`, `src/modules/rbac` | Phone OTP / Admin Scrypt authentication, JWT & session versioning, dynamic RBAC | `users`, `auth_sessions`, `refresh_tokens`, `otp_challenges`, `roles`, `permissions` |
| **Catalog & Pricing** | `src/modules/catalog`, `src/modules/pricing` | Product master, decimal-safe (`bignumber.js`) GST/Cess pricing (`tax_inclusive`/`tax_exclusive`), dynamic `indian_states` Place of Supply, atomic coupons & promotions (`couponPromotionService`), DB carts (`cartService`) | `products`, `merchants`, `indian_states`, `tax_rate_configs`, `pricing_calculation_snapshots`, `coupons`, `coupon_redemptions`, `promotions`, `promotion_applications`, `carts`, `cart_items` |
| **Inventory** | `src/modules/inventory` | Multi-store stock tracking, selective reservations, zero-oversell row locking | `store_inventory`, `inventory_reservations`, `seller_stock_alerts` |
| **Orders & Invoices** | `src/modules/orders`, `src/modules/invoices` | Checkout orchestration with fail-closed `COD_ONLY_MODE` / `PAYMENT_MODE=none` route & service gate, COD alias normalization, single-use quote (`converted_at`), quote ownership/merchant/`409 PRICE_CHANGED` protection, crash-safe 3-phase return QC (`RETURN_QC_IN_PROGRESS`), prorated credit notes (`uq_credit_notes_return_type`), fail-closed service GST & honest `irn: null` | `orders`, `order_items`, `order_returns`, `order_return_items`, `gst_invoices`, `invoices`, `credit_notes`, `credit_note_line_items` |
| **Dispatch & Delivery**| `src/modules/dispatch`, `src/modules/delivery` | Rider proximity discovery, trip broadcasting, atomic admin rider assignment (`orders -> delivery_trips -> riders FOR UPDATE` with COD restriction checks), constant-time 6-digit delivery OTP handshakes & 1:1 `cod_collections` | `delivery_trips`, `riders`, `dispatch_assignments`, `dispatch_offers`, `cod_collections` |
| **Payments** | `src/modules/payments` | Payment provider abstraction (no gateway selected; `PAYMENT_MODE=none`), durable webhook deduplication, fail-closed online vs COD refund state machine (`MANUAL_COD_BANK_TRANSFER` `PENDING` -> `COMPLETED` on UTR confirmation, `uq_refunds_manual_utr`) | `payment_intents`, `payment_attempts`, `webhook_events`, `refunds` |
| **Settlement & Ledger**| `src/modules/settlements`, `src/modules/ledger` | Double-entry journal accounting (including COA `5040` subsidy grant, `2090` Pending COD Return Refunds Payable, and return reversal `reversed_platform_subsidy`), 3-stage SoD COD remittance (`SUBMITTED -> RECEIVED -> VERIFIED`), merchant payouts, rider earnings, statutory withholding (TDS/TCS) | `general_ledger_accounts`, `general_ledger_entries`, `order_settlement_allocations`, `seller_payouts`, `rider_payouts`, `cod_remittances`, `cod_cash_disputes` |
| **Outbox & Events** | `src/modules/outbox`, `src/modules/notifications` | Transactional outbox event publishing, push notification queues | `outbox_events`, `notification_campaigns`, `notification_deliveries` |
| **Realtime** | `src/modules/realtime` | WebSocket connection lifecycle, private channel authorization, ephemeral GPS telemetry | Ephemeral (Redis / Memory) |
| **Recovery & Reconciliation** | `src/modules/recovery`, `src/modules/reconciliation` | Lease-based financial recovery worker (`computeWorkerBackoff` bounded jitter) and read-only audit reconciliation via `getReportingPool()` (Checks 1–14: payment, unified 7-alias COD `13–13F`, pricing/GST/coupons/invoices/credit notes/COA 5040/GL `14A–14J`) | `payment_intents`, `reconciliation_runs`, `reconciliation_discrepancies` |
| **Customer Privacy (DPDP)** | `src/modules/customers`, `src/routes/customerRoutes.ts` | DPDP consent history ledger (`ORDER_FULFILLMENT`, `PROMOTIONAL_MARKETING`, `ANALYTICS_OPTIMIZATION`), portable data export, and financial-safe erasure with active liability blocks | `user_privacy_consents`, `user_privacy_consent_history`, `user_erasure_requests` |
| **Geographic Serviceability & Geofencing** | `src/modules/geo`, `src/routes/geoRoutes.ts` | Hierarchical `City -> Operational Zone -> Delivery Area -> Store` management, server-side GeoJSON `Polygon`/`MultiPolygon` validator (`512 KB` / `5000` vertices cap), PostGIS `ST_Covers`/`ST_Intersects`/`ST_Touches`/`ST_Distance` evaluation, per-city overlap advisory locks, deterministic store ranking, top-down DAG parent-child locking (`cities -> zones -> areas -> assignments -> merchants`) in `assertCheckoutServiceable`, and race-safe/restart-tolerant `toFixed(6)` versioned Redis cache (`geo:catalog_version`) | `cities`, `operational_zones`, `delivery_areas`, `geographic_boundary_versions`, `store_delivery_area_assignments`, `geographic_audit_events` |
| **Observability, Alerting & Drain** | `src/modules/observability/metricsService.ts`, `alertService.ts`, `src/server.ts` | Rolling HTTP/DB/pool/queue percentiles, 21 alert rules, durable alert history & HMAC-SHA256 external webhook sink, readiness posture (`/ready` `payments.codOnlyMode`), `/ready` `503 DRAINING` shutdown coordination, and credential/query redaction | `operational_alert_events` + rolling histograms & PG queue queries |

---

## 3. Request Flow & Transaction Boundaries

1. **Client Request & Transport Guards:** Requests pass Helmet/HSTS/`Permissions-Policy` headers, fail-closed CORS (`credentials: false` when wildcard `*`), CIDR-verified IP resolution (`TRUST_PROXY_CIDRS`), Redis-backed sliding-window rate limiters, explicit HTTP server timeouts (`HTTP_REQUEST_TIMEOUT_MS`), and URL/query parameter sanitization.
2. **Authentication & `token_version` Middleware:** Validates JWT signature (`JWT_ACCESS_SECRET` + zero-downtime `JWT_ACCESS_SECRET_PREVIOUS` fallback), checks active `auth_sessions` record, enforces `is_suspended = FALSE` and `deleted_at IS NULL AND anonymized_at IS NULL`, and validates `token_version` across both HTTP and WebSocket upgrades.
3. **RBAC & Object-Level Authorization:** Evaluates granular permissions (`RequirePermission` / `requireRole`), privilege-escalation boundaries (`SUPER_ADMIN` protection), city-level geo scoping (`allowedCityIds`), and strict object ownership (`requireOrderOwnership`, `requireMerchantOwnership`, `requireRiderOwnership`). RBAC denial audits bound `entity_id` to `VARCHAR(80)` (`audit_logs`) so long UUID paths never drop denial records.
4. **Service Execution & Least-Privilege DB Roles:** Production runtime executes via `qcom_app_runtime` (`DATABASE_URL`, `NOSUPERUSER`, no DDL, denied `DELETE`/`TRUNCATE` on financial/order/invoice/audit/alert/geo tables and denied `qcom_internal`/`schema_migrations`), reporting/reconciliation reads route through `qcom_readonly` (`DATABASE_REPORTING_URL`), and schema migrations run out-of-band via `qcom_migrator` (`DATABASE_MIGRATION_URL`, with `prepareMigratorSchemaAndExtensions()` installing `postgis` under admin prior to `035–037`). For critical updates, top-down parent-child row locks (`cities` -> `operational_zones` -> `delivery_areas FOR UPDATE` -> `store_delivery_area_assignments` -> `merchants`) are acquired prior to stock/coupon commits. PostGIS is strictly required on PostgreSQL (`503 POSTGIS_UNAVAILABLE` if missing — never silently mocked).
5. **Outbox Emission:** Event payloads are inserted into `outbox_events` as part of the same SQL transaction and processed via `registerCoreConsumersIdempotent()` with graceful `stopOutboxRelayer()` shutdown.
6. **Response Dispatch & Error Sanitization:** Production HTTP 500 errors and `/ready` error details omit internal metadata/stacks; audit logs automatically scrub credentials, OTPs, PANs, bank numbers, and UPI VPAs before persistence.

---

## 4. Multi-Instance & Scaling Strategy

- **Stateless HTTP Layer & Graceful Drain:** Backend instances run statelessly behind a standard load balancer. On `SIGTERM`/`SIGINT`, `metricsService.setShuttingDown(true)` immediately flips `GET /ready` to `503 DRAINING` (while `/health/live` stays `200 OK`), followed by draining HTTP keep-alive/in-flight requests (`SHUTDOWN_DRAIN_TIMEOUT_MS`), stopping timers/workers/outbox relayer, closing WebSockets, and ending PG/Redis pools cleanly (verified live in standalone `Dockerfile` container boot/shutdown check, CI Run `47609788512`, Job `145956589069`).
- **Distributed Lock Management:** PostgreSQL advisory locks (`pg_advisory_lock`) and leasing tables prevent concurrent worker conflicts across instances.
- **Redis Pub/Sub Backplane:** Multi-instance WebSocket broadcasting uses Redis Pub/Sub (`qcom:ws:broadcast`) both for real-time order telemetry and cross-instance `SESSION_REVOKED` / `USER_LOGOUT_ALL` WebSocket disconnect propagation.
- **Related Specifications:** See [SECURITY.md](./SECURITY.md) and [DEPLOYMENT.md](./DEPLOYMENT.md).

