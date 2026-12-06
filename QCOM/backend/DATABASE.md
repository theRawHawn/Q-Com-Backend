# QCOM Database & Schema Architecture Specification (DATABASE)

**Engine Requirement:** PostgreSQL 16+ with PostGIS (`postgis` extension >= 3.4, `postgis/postgis:16-3.4-alpine` for Dev/CI)  
**Migration Tool:** Custom Idempotent Advisory-Locked Migrator (`scripts/migrate.ts`)  
**Migrations Applied:** 001 through 037 (Forward-Only, Advisory-Locked)  
**Least-Privilege Role Architecture:** `qcom_migrator` (DDL owner), `qcom_app_runtime` (DML runtime), `qcom_readonly` (Read-only reporting)  

---

## 1. Schema Migration Registry

| Migration | File | Key Tables / Constraints |
| :--- | :--- | :--- |
| **001** | `001_enable_extensions.sql` | `uuid-ossp` (required; built-in PG16 `gen_random_uuid()`), optional `postgis` |
| **002** | `002_create_users_and_auth.sql` | `users`, `roles`, `permissions`, `role_permissions`, `user_roles` |
| **003** | `003_create_merchants_and_catalog.sql`| `merchants`, `merchant_stores`, `store_staff`, `products`, `store_inventory` |
| **004** | `004_create_orders_and_trips.sql` | `orders`, `order_items`, `riders`, `delivery_trips` |
| **005** | `005_create_financial_ledgers.sql` | `general_ledger_accounts`, `general_ledger_entries`, `seller_ledgers`, `rider_ledgers` |
| **006** | `006_create_idempotency_and_webhooks.sql`| `idempotency_keys`, `webhook_events` (UNIQUE `event_id`) |
| **007** | `007_create_statutory_tax_rules.sql` | `statutory_tax_rules`, `withholding_rules` |
| **008** | `008_create_auth_and_sessions.sql` | `auth_sessions`, `otp_challenges` |
| **009** | `009_create_pricing_snapshots_and_rules.sql` | `pricing_rules`, `order_pricing_snapshots` |
| **010** | `010_create_seller_product_tax.sql` | `merchant_tax_configs`, `product_tax_overrides` |
| **011** | `011_create_coupons_and_promotions.sql` | `coupons`, `coupon_redemptions` |
| **012** | `012_create_migration_extensions.sql` | Advisory lock compatibility & health probes |
| **013** | `013_create_dispatch_tables.sql` | `dispatch_broadcasts`, `rider_duty_sessions` |
| **014** | `014_update_payment_state_machine.sql`| `payment_intents` state enum expansion |
| **015** | `015_create_settlement_and_payout_tables.sql`| `seller_payouts`, `rider_payouts` |
| **016** | `016_create_realtime_outbox_and_notifications.sql`| `outbox_events`, `notifications` |
| **017** | `017_create_returns_and_refunds.sql` | `refunds`, `order_returns`, `order_return_items` |
| **018** | `018_enforce_general_ledger_uniqueness.sql` | Idempotent unique ledger constraints on `general_ledger_entries` |
| **019** | `019_enforce_payout_idempotency_uniqueness.sql` | UNIQUE constraint on `seller_payouts(idempotency_key)` & `rider_payouts(idempotency_key)` |
| **020** | `020_add_financial_recovery_metadata.sql` | Stalled state recovery columns and retry counters |
| **021** | `021_create_selective_reservations_and_stock_alerts.sql` | `seller_stock_alerts` and reservation expiry metadata |
| **022** | `022_create_payment_attempts_and_provider_agnostic_schema.sql`| `payment_attempts` with `UNIQUE (order_id, attempt_number)` |
| **023** | `023_add_payment_intent_recovery_leases.sql`| `payment_intent_recovery_leases` for distributed worker fencing |
| **024** | `024_add_password_hash_and_otp_salt.sql`| `salt` on `otp_challenges`; `password_hash`, `password_updated_at`, `failed_password_attempts`, `password_locked_until` on `users` |
| **025** | `025_add_outbox_worker_leases.sql` | Durable outbox relay leases across workers |
| **026** | `026_sprint15_2_capacity_indexes_and_concurrency.sql` | Hot-path indexes and capacity concurrency optimizations |
| **027** | `027_sprint15_5_financial_ledger_settlement_integrity.sql` | `ledger_journal_batches` atomic claim registry, FIFO `settled_amount` & `refunded_amount` on `order_settlement_allocations`, `seq_no` triggers on `seller_ledgers`/`rider_ledgers`, `REVERSED` status on `seller_payouts`, append-only `UPDATE`/`DELETE`/`TRUNCATE` triggers (`LEDGER_IMMUTABLE`), and `PUBLIC` mutation revocations |
| **028** | `028_sprint15_7_transaction_cod_reverse_trip_integrity.sql` | Partial unique trip indexes (`uq_delivery_trips_forward_order`, `uq_delivery_trips_reverse_return`, `uq_delivery_trips_active_reverse_order`), GPS candidate index `idx_riders_dispatch_candidates` |
| **029** | `029_sprint15_8_gateway_agnostic_payment_integrity.sql` | Normalized payment integrity indexes (`uq_payment_intents_single_active_per_order`, `uq_payment_intents_single_captured_per_order`, `uq_payment_attempts_single_active_per_order`, `uq_payment_attempts_single_succeeded_per_order`, `uq_payment_tx_single_capture_per_order`, `uq_payment_receipts_order_success`), `reconciliation_runs`, `reconciliation_discrepancies` |
| **030** | `030_sprint15_9_cod_cash_accountability.sql` | `cod_collections` (1:1 per COD order), `cod_remittances` with DB `CHECK` separation of duties (`submitted_by <> received_by <> verified_by`), `cod_remittance_allocations`, `cod_cash_disputes`, `riders.cod_restricted` & ceiling override columns, and COA accounts `1050`, `2080`, `5030` |
| **031** | `031_sprint16_0_pricing_gst_coupons_promotions.sql` | `indian_states` (37 state/UT codes), `pricing_calculation_snapshots` & `seller_product_tax` extensions, `promotions`, `promotion_applications`, `coupon_redemptions` (`RESERVED`/`REDEEMED`/`RELEASED`/`REVERSED`), `carts`, `cart_items`, `credit_notes`, `credit_note_line_items`, COA `5040` (`Platform Promotion Subsidy`), `products.pricing_mode`/`cess_rate_percent`/`tax_category`/`is_tax_classification_verified`, `merchants.state_code`, `orders` Place of Supply & price-drift columns, `gst_invoices` honest `irn` (`NULL` default) & `e_invoicing_status` |
| **032** | `032_sprint16_1_financial_integrity_remediation.sql` | `pricing_calculation_snapshots.converted_at` + `idx_snapshots_order_converted`, `order_settlement_allocations.reversed_platform_subsidy` (`CHECK >= 0`), unique partial index `uq_credit_notes_return_type` (`return_id, credit_note_type`), DB ceiling constraints `chk_coupons_usage_within_limit`, `chk_promotions_usage_within_limit`, and `chk_order_items_refund_qty_bound` |
| **033** | `033_sprint16_2_operational_resilience.sql` | DPDP columns (`users.deleted_at`, `anonymized_at`, `deletion_reason`), `user_privacy_consents`, `user_privacy_consent_history`, `user_erasure_requests` (`anonymized_fields JSONB`), `idx_outbox_status_next_attempt`, `qcom_internal.security_privilege_canary`, `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, and idempotent least-privilege grants for `qcom_app_runtime`/`qcom_readonly` |
| **034** | `034_sprint16_3_readiness_alerts_and_privileges.sql` | Durable `operational_alert_events` (`dedupe_key`, cooldown suppression & delivery status), `DELETE`/`TRUNCATE` revocations for `qcom_app_runtime` on `orders`, `invoices`, `credit_notes`, `audit_logs`, `payment_intents`, `refunds`, `cod_collections`, `cod_remittances`, and `operational_alert_events`, `schema_migrations` revocation from `qcom_app_runtime`, `webhook_events` revocation & `users` non-credential column restriction on `qcom_readonly` |
| **035** | `035_sprint16_5_geographic_serviceability.sql` | Normalized 4-tier geo hierarchy (`cities`, `operational_zones`, `delivery_areas`, `geographic_boundary_versions`, `store_delivery_area_assignments`, `geographic_audit_events`); `saved_addresses`, `carts`, `pricing_calculation_snapshots`, and `orders` geo snapshot bindings (`resolved_city_id`, `resolved_zone_id`, `resolved_delivery_area_id`, `resolved_boundary_version_id`, `serviceability_snapshot`); PostGIS `geom geometry(MultiPolygon, 4326)`, `geog geography(MultiPolygon, 4326)`, `centroid_geog geography(Point, 4326)`, `merchants.geog geography(Point, 4326)`, GiST indexes (`idx_geo_boundary_versions_geom_gist`, `idx_geo_boundary_versions_geog_gist`, `idx_merchants_geog_gist`), `chk_geo_boundary_geom_valid`, `GEO_HISTORY_IMMUTABLE` triggers, and `qcom_app_runtime`/`qcom_readonly` grants (zero real cities/polygons seeded) |
| **036** | `036_sprint16_6_geo_integrity_and_indexes.sql` | Adds `idx_delivery_areas_active_boundary` on `delivery_areas(active_boundary_version_id)` so unforced PG16 query planning joins `idx_geo_boundary_versions_geom_gist` without `enable_seqscan = off` (verified on real `PostgreSQL 16.4` + `PostGIS 3.4.3` at `239` / `1,000` / `10,000` polygons in CI Run `47388950173`), plus `idx_sdaa_delivery_area_active` covering store assignment lookups and `FOR SHARE` locking; fresh `001–036` and `035 -> 036` upgrade verified under `NOSUPERUSER qcom_migrator` |
| **037** | `037_sprint16_7_cod_pilot_safety.sql` | Guarded seed of COA `2090` (`Customer Refund Payable (Manual COD Disbursement)`, `LIABILITY`, `CREDIT`) for manual COD refund liability staging; adds `manual_utr_number VARCHAR(80)`, `manual_disbursement_channel VARCHAR(30)`, `disbursed_by UUID REFERENCES users(id)`, `disbursement_notes TEXT` to `refunds`; adds partial unique index `uq_refunds_manual_utr` on `refunds(manual_utr_number) WHERE manual_utr_number IS NOT NULL` |

---

## 2. Critical Database Invariants

1. **Zero Oversell Invariant:**  
   Store inventory quantity check: `CHECK (stock_count >= 0)`, `CHECK (reserved_count >= 0)`, and `CONSTRAINT chk_reserved_le_stock CHECK (reserved_count <= stock_count)` on `store_inventory`. Concurrency is managed via `SELECT ... FOR UPDATE` row locks inside explicit transactions during checkout.
2. **Double-Entry General Ledger Balance:**  
   Every posted transaction batch in `general_ledger_entries` enforces:
   $$\sum \text{DEBIT Amounts} == \sum \text{CREDIT Amounts}$$
3. **Idempotency Guarantees:**  
   - Webhook events: `UNIQUE (event_id)`.
   - Payment attempts: `UNIQUE (order_id, attempt_number)` and `UNIQUE (provider_id, provider_reference)`.
   - Payout releases: `UNIQUE (idempotency_key)`.
4. **Advisory Lock Migrations:**  
   Migrations use a serialized advisory lock (`SELECT pg_advisory_lock(42424242)`) to ensure multiple backend instances starting concurrently do not run race-conditioned migrations.
5. **Security & Suspension Schema:**  
   User suspension state is stored authoritatively on `users.is_suspended` / `users.suspension_reason`, session versioning on `auth_sessions.token_version`, return requests on `order_returns`, and refund records on `refunds`.
6. **Append-Only Ledger Immutability & Deterministic Ordering:**  
   PostgreSQL triggers (`fn_prevent_gl_mutation` on `general_ledger_entries`/`ledger_journal_batches`, `fn_prevent_subledger_mutation` on `seller_ledgers`/`rider_ledgers`, and `fn_prevent_ledger_truncate` on all four tables) block historical `UPDATE`, `DELETE`, and `TRUNCATE` mutations with `LEDGER_IMMUTABLE`, reinforced by `REVOKE UPDATE, DELETE, TRUNCATE ... FROM PUBLIC`. Monotonic `seq_no` triggers guarantee deterministic balance snapshot reads even under identical millisecond timestamps. *(Security boundary: while triggers fire for normal SQL sessions, PostgreSQL database owners and superusers technically retain DDL/trigger-disable privileges, so production deployments must connect using a dedicated `NOSUPERUSER` non-owner application role.)*
7. **COD Cash Custody & Separation-of-Duties Constraints (Migration 030):**  
   `cod_collections` enforces `UNIQUE (order_id)` and `allocated_amount + cleared_amount <= collected_amount`. `cod_remittances` enforces `chk_cod_remit_receiver_not_submitter`, `chk_cod_remit_verifier_not_submitter`, and `chk_cod_remit_verifier_not_receiver` at the database layer alongside partial idempotency uniqueness `uq_cod_remittances_idempotency`. `cod_cash_disputes` enforces single open shortage/excess dispute per remittance (`uq_cod_disputes_remit_type_open`).
8. **Pricing Snapshot Immutability, Coupon Slot Integrity & GST Credit Notes (Migrations 031 & 032):**  
   `coupons` and `promotions` enforce `usage_limit IS NULL OR usage_count <= usage_limit` (`chk_coupons_usage_within_limit` / `chk_promotions_usage_within_limit`) and `usage_count >= 0`, mutated atomically under `users FOR UPDATE` + row-level coupon/promotion locks with `coupon_redemptions` (`RESERVED` -> `REDEEMED` / `RELEASED` / `REVERSED`). `order_items` enforces `refunded_quantity >= 0 AND refunded_quantity <= quantity` (`chk_order_items_refund_qty_bound`). `credit_notes` enforces `UNIQUE (return_id, credit_note_type) WHERE return_id IS NOT NULL` (`uq_credit_notes_return_type`). `pricing_calculation_snapshots` enforces single-use conversion via `converted_at` + ownership/merchant matching, and `order_settlement_allocations.reversed_platform_subsidy` tracks COA `5040` unwinding on returns.
9. **Least-Privilege PostgreSQL Roles & Internal Schema Isolation (Migrations 033 & 034 + `provision-db-roles.ts`):**  
   Production connections separate `DATABASE_MIGRATION_URL` (`qcom_migrator` — schema owner), `DATABASE_URL` (`qcom_app_runtime` — `NOSUPERUSER`, DML-only on `public` with `DELETE`/`TRUNCATE` denied on `general_ledger_entries`, `ledger_journal_batches`, `seller_ledgers`, `rider_ledgers`, `orders`, `invoices`, `credit_notes`, `audit_logs`, `payment_intents`, `refunds`, `cod_collections`, `cod_remittances`, and `operational_alert_events`, zero DDL on `public`, and denied access to `qcom_internal` & `schema_migrations`), and `DATABASE_REPORTING_URL` (`qcom_readonly` — `SELECT`-only excluding `users` secret columns and `otp_challenges`/`auth_sessions`/`refresh_tokens`/`webhook_events`). Real PostgreSQL 16 integration verifies `LEDGER_IMMUTABLE` triggers cannot be bypassed by `qcom_app_runtime`.
10. **DPDP Consent Ledger & Financial-Safe Erasure Schema (Migration 033):**  
   `user_privacy_consents` and immutable `user_privacy_consent_history` record granular consent opt-in/opt-out transitions (`ORDER_FULFILLMENT`, `PROMOTIONAL_MARKETING`, `ANALYTICS_OPTIMIZATION`), while `user_erasure_requests` audits anonymization runs without violating statutory GST order/invoice/GL retention.
11. **Operational Alerting Durability Schema (Migration 034):**  
   `operational_alert_events` persists firing/resolved operational alerts keyed by `dedupe_key`, storing `delivery_status` (`UNCONFIGURED` / `DELIVERED` / `SUPPRESSED_COOLDOWN` / `FAILED`), `delivery_attempts`, `suppressed_count`, and cooldown dispatch timestamps (`last_dispatched_at`).
12. **Geographic Hierarchy, PostGIS Spatial Integrity, Locking DAG & Boundary Immutability (Migrations 035–036):**  
    `cities -> operational_zones -> delivery_areas` enforce referential parent links (`ON DELETE RESTRICT`) and lifecycle states (`DRAFT | ACTIVE | SUSPENDED | INACTIVE`, with zero real pilot zones seeded). `geographic_boundary_versions` stores SRID `4326` (`[longitude, latitude]` GeoJSON ordering) normalized `MultiPolygon` geometries with PostGIS `CHECK (geom IS NULL OR ST_IsValid(geom))`, GiST spatial indexes (`idx_geo_boundary_versions_geom_gist`, `idx_geo_boundary_versions_geog_gist`, `idx_merchants_geog_gist`), Migration `036` join/lookup indexes (`idx_delivery_areas_active_boundary`, `idx_sdaa_delivery_area_active`), and append-only `prevent_geo_history_mutation()` triggers (`GEO_HISTORY_IMMUTABLE`) blocking `UPDATE`/`DELETE` on `geographic_boundary_versions` and `geographic_audit_events`. Concurrent geographic mutations and checkout share an acyclic top-down lock DAG (`cities FOR SHARE` -> `operational_zones FOR SHARE` -> `delivery_areas FOR UPDATE` -> `store_delivery_area_assignments FOR SHARE` -> `merchants FOR SHARE / FOR NO KEY UPDATE`), while per-city polygon overlap creation/activation serializes via `pg_advisory_xact_lock` (`acquireCityOverlapLock`). On fresh databases with separated `NOSUPERUSER` roles, DB admin/superuser must invoke `prepareMigratorSchemaAndExtensions()` (`CREATE EXTENSION IF NOT EXISTS "postgis"`) prior to `qcom_migrator` running `035–036`. Historical `orders` preserve `resolved_boundary_version_id` and `serviceability_snapshot` across subsequent boundary edits.

