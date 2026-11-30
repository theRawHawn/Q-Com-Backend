# Runbook 10 — Security Incident Response, Account Lockout & DPDP Erasure Handling

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `AUTH_ABUSE_DETECTED` (`WARNING` >= 20, `CRITICAL` >= 100 on `metrics.security.authFailuresTotal`)
- `RATE_LIMITER_UNAVAILABLE` (`CRITICAL`, `metrics.security.rateLimitUnavailableTotal > 0`)

**Related Controls:**
- Request/Query/Audit Redaction (`src/middleware/requestLogger.ts`, `errorHandler.ts`, `modules/audit/auditService.ts`, `database/redis.ts`)
- DB Privilege Isolation (`Migrations 033 & 034`, `qcom_internal.security_privilege_canary`, `qcom_app_runtime`, `qcom_readonly`)
- DPDP Privacy & Erasure (`src/modules/customers/customerService.ts`, `routes/customerRoutes.ts`, `authService.ts`, `rbacService.ts`)

---

## 1. Immediate Triage & Containment
1. Check `GET /api/v1/admin/observability/metrics` and `/alerts` (`metrics.security.authFailuresTotal`, `rateLimitRejectionsTotal`, `rateLimitUnavailableTotal`) and structured logs.
2. **Suspected Token / Account Compromise:**
   - Revoke all active sessions for the compromised `user_id` (`auth_sessions.revoked_at = NOW()`) and increment `users.token_version = token_version + 1` so issued JWTs fail immediately (`auth.ts` checks `token_version` & `deleted_at`/`anonymized_at`).
3. **Suspected Brute Force / Credential Stuffing:**
   - Verify `TRUST_PROXY_CIDRS` matches ingress proxy CIDR so client source IPs are not spoofed.
   - Verify Redis distributed rate limiter is healthy (`REDIS_UNHEALTHY === false`) — OTP, login, payment, and verification endpoints remain fail-closed (`503`) if Redis fails.
4. **Suspected Privilege Escalation / DB Intrusion:**
   - Inspect PostgreSQL logs for permission-denied probes against `qcom_internal.security_privilege_canary`, `schema_migrations`, `ALTER TABLE`, or `DELETE` attempts on `general_ledger_entries`, `ledger_journal_batches`, `orders`, `invoices`, `credit_notes`, `audit_logs`, `payment_intents`, `refunds`, `cod_collections`, `cod_remittances`, or `operational_alert_events`.
   - Trigger emergency secret/credential rotation per **Runbook 09**.

---

## 2. DPDP Act Privacy & Erasure Incident / Escalation
- **Blocked Erasure (`409 ERASURE_BLOCKED_ACTIVE_LIABILITIES`):** Normal behavior when a user has active/in-flight orders, pending returns/refunds, or unresolved rider COD cash liability (`floating_cash_balance > 0` or pending remittances/disputes). Do NOT bypass this guard until financial custody is settled.
- **Completed Erasure Verification:** Confirms `users.deleted_at` & `anonymized_at` stamped, direct PII replaced (`Deleted User`, `DEL-<uuid>`, `email=NULL`), saved addresses/carts/consents cleared, active `auth_sessions` revoked, and existing/refreshed tokens rejected (`401` across `auth.ts`, `authService.ts`, `rbacService.ts`), while statutory GST `orders`, `invoices`, `credit_notes`, and `general_ledger_entries` stay intact.
- **Breach Notification Escalation:** Any confirmed unauthorized exposure of personal data must be escalated to Security Lead & Data Protection Officer (DPO) within statutory DPDP notification timelines alongside immutable `audit_logs` evidence.
