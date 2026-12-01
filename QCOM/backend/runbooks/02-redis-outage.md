# Runbook 02 — Redis Outage & Degradation Matrix

**Alert Triggers (`GET /api/v1/admin/observability/alerts`):**
- `REDIS_UNHEALTHY` (`CRITICAL`, `cache.alive === false`)
- `RATE_LIMITER_UNAVAILABLE` (`CRITICAL`, `metrics.security.rateLimitUnavailableTotal > 0` — Redis failed on live requests, sensitive routes fail-closed `503`)

---

## 1. Authoritative Behavior Matrix (`REDIS_FAILURE_MATRIX`)
QCOM treats Redis as an **ephemeral coordination/rate-limit/cache plane**, never an authoritative financial ledger:

| Capability | Behavior When Redis Is Down | Customer / Financial Impact |
| :--- | :--- | :--- |
| `otpRequest` & `otpVerify` | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** | Prevents brute-force OTP abuse without distributed counters. |
| `paymentMutation` | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** | Protects checkout/payment intent endpoints from unbounded replay load. |
| `codRemittanceVerification` | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** | Prevents unthrottled verification attempts against hub cash endpoints. |
| `pricingCouponReturn` | **Fail Closed (`503 RATE_LIMIT_UNAVAILABLE`)** | Prevents unthrottled coupon/return probing. |
| `generalApi` | **Fail Open (`X-RateLimit-Status: unavailable`)** | Read/browsing traffic continues; PostgreSQL protects stock/money invariants. |
| `websocketPubSub` | **Local In-Memory Fallback** | Single-node WebSocket fan-out works; cross-instance fan-out paused until reconnect. |
| `inventoryLocks` | **PostgreSQL Authoritative (`SELECT ... FOR UPDATE`)** | Zero oversell guaranteed solely by PostgreSQL row locks. |
| `financialState` | **PostgreSQL Authoritative** | Orders, GL, settlements, COD balances remain 100% intact. |

---

## 2. Diagnosis Steps
1. Inspect `GET /ready` (in non-prod shows `cache.mode`; in prod returns `{ alive, latencyMs }`) and `GET /api/v1/admin/observability/metrics`:
   - Check `metrics.security.rateLimitUnavailableTotal`.
2. From inside the backend host/VPC, test Redis ping & exact version:
   ```bash
   npm --prefix QCOM/backend run verify:redis
   ```
   (Remember integration/CI pins `redis:7.0.15-alpine`; production requires managed HA `>= 7.0.15`.)
3. Check whether Redis logs contain masked URL auth errors (`AUTH`/`WRONGPASS`), `OOM`, or `commandTimeout` (default `1500` ms in `src/database/redis.ts`).

---

## 3. Mitigation & Recovery
1. Restore managed Redis primary/Sentinel failover or verify security group / TLS (`rediss://`, `REDIS_TLS_REJECT_UNAUTHORIZED=true`, optional `REDIS_CA_CERT`) credentials; Redis error logs automatically scrub passwords via `redactSensitiveText()`.
2. **Never switch fail-closed rate limiters (`otpRequest`, `otpVerify`, `paymentMutation`, `codRemittanceVerification`) to fail-open** as a shortcut — restore Redis instead.
3. Verify Redis `maxmemory-policy` and memory usage; clear stale cache keys only if `OOM` is blocking rate-limit Lua `EVAL` writes.

---

## 4. Verification Before Closing
- `REDIS_UNHEALTHY` clears (`triggered: false`).
- Smoke-test an OTP request and read-only rate-limited endpoint; confirm `X-RateLimit-Status: unavailable` disappears.
