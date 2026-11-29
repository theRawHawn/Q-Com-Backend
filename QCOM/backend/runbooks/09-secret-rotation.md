# Runbook 09 — Zero-Downtime Secret, JWT & DB Credential Rotation

**Related Code:**
- `QCOM/backend/src/config/env.ts` (`validateProductionSecurity`)
- `QCOM/backend/src/modules/auth/jwt.ts` (`JWT_ACCESS_SECRET_PREVIOUS`)
- `QCOM/backend/scripts/provision-db-roles.ts`

---

## 1. Zero-Downtime JWT Secret Rotation (`ACCESS` / `REFRESH`)
`env.ts` enforces in production that `JWT_ACCESS_SECRET_PREVIOUS !== JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET_PREVIOUS !== JWT_REFRESH_SECRET`.

### Dual-Key Overlap Window Procedure
1. **Generate** a new cryptographically random secret (>= 32 chars, distinct from all other secrets).
2. **Stage Overlap Config:**
   - Set `JWT_ACCESS_SECRET_PREVIOUS = <current JWT_ACCESS_SECRET>`
   - Set `JWT_ACCESS_SECRET = <new secret>`
   (Same pattern for `JWT_REFRESH_SECRET_PREVIOUS` / `JWT_REFRESH_SECRET`.)
3. **Rolling Restart API Instances:** New tokens sign with the new `JWT_ACCESS_SECRET` (`HS256` via `crypto.timingSafeEqual`), while in-flight client tokens signed under the previous key continue verifying seamlessly until `ACCESS_TOKEN_TTL_MINUTES` (default 15m) expires.
4. **Drop Previous Key:** Once >= `ACCESS_TOKEN_TTL_MINUTES` has elapsed (or after planned refresh window), unset `JWT_ACCESS_SECRET_PREVIOUS` and perform a rolling restart.

### Emergency Compromise Cutover
If a signing key is leaked:
- **Do NOT set `*_PREVIOUS`.** Rotate `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` immediately, and revoke active sessions in `auth_sessions` (`UPDATE auth_sessions SET revoked_at = NOW(), revocation_reason = 'EMERGENCY_KEY_ROTATION' WHERE revoked_at IS NULL;`).

---

## 2. Database Role Password Rotation (`qcom_app_runtime`, `qcom_readonly`, `qcom_migrator`)
1. Rotate role passwords via your secret manager and SQL (`ALTER ROLE qcom_app_runtime WITH PASSWORD '...';`).
2. Update `DATABASE_URL` (`qcom_app_runtime`), `DATABASE_REPORTING_URL` (`qcom_readonly`), and CI/migration runner `DATABASE_MIGRATION_URL` (`qcom_migrator`). Never allow runtime `DATABASE_URL` to match `DATABASE_MIGRATION_URL` in production (`validateProductionSecurity` will fail closed).
3. Perform rolling instance replacement (graceful `SIGTERM` drain preserves in-flight HTTP requests while new instances open pools with rotated credentials).

---

## 3. Webhook / Internal HMAC Secrets
- Rotate `PAYMENT_WEBHOOK_SECRET` / `PAYMENT_SECRET` only in coordination with future PSP configuration (while `PAYMENT_MODE=none` in pre-PSP state, keep high-entropy distinct secrets configured per environment).
