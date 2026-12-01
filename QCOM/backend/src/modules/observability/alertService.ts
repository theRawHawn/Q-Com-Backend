import crypto from 'node:crypto';
import pg from 'pg';
import { env, redactSensitiveText } from '../../config/env.js';
import { checkDatabaseHealth, getPool } from '../../database/connection.js';
import { checkRedisHealth } from '../../database/redis.js';
import { AlertEvaluation, metricsService } from './metricsService.js';

export type ExternalAlertDeliveryStatus = 'UNCONFIGURED' | 'DELIVERED' | 'SUPPRESSED_COOLDOWN' | 'FAILED';

export interface ExternalDeliveryConfigurationStatus {
  configured: boolean;
  transport: 'NONE' | 'WEBHOOK_HMAC_SHA256';
  status: 'UNCONFIGURED' | 'CONFIGURED';
  targetHost?: string;
  signed: boolean;
  timeoutMs: number;
  maxRetries: number;
  cooldownSeconds: number;
  message: string;
}

export interface AlertDispatchOutcome {
  alertId: string;
  severity: 'WARNING' | 'CRITICAL';
  triggered: boolean;
  persistedToDb: boolean;
  deliveryStatus: ExternalAlertDeliveryStatus;
  suppressedByCooldown: boolean;
  deliveryAttempts: number;
  error?: string;
}

interface InMemoryAlertRecord {
  id: string;
  dedupeKey: string;
  alertCode: string;
  category: string;
  severity: 'WARNING' | 'CRITICAL';
  status: 'FIRING' | 'RESOLVED';
  currentValue: number;
  threshold: number;
  message: string;
  runbook: string;
  escalationTier: string;
  deliveryStatus: ExternalAlertDeliveryStatus;
  deliveryAttempts: number;
  suppressedCount: number;
  lastError?: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  lastDispatchedAt?: string | null;
  resolvedAt?: string | null;
}

export const ALERT_ESCALATION_POLICY = {
  WARNING: {
    acknowledgeSlaMinutes: 30,
    escalationAfterMinutes: 60,
    action: 'Investigate via mapped runbook; page primary on-call during business hours or secondary if financial.',
  },
  CRITICAL: {
    acknowledgeSlaMinutes: 5,
    escalationAfterMinutes: 15,
    action: 'Immediate page to primary on-call + domain lead (DB SRE / Finance / Security per escalationTier).',
  },
} as const;

class OperationalAlertService {
  private lastDispatchedByDedupeKey = new Map<string, number>();
  private fallbackAlertRing = new Map<string, InMemoryAlertRecord>();
  private readonly maxFallbackEntries = 200;

  public getExternalDeliveryStatus(urlOverride?: string, secretOverride?: string): ExternalDeliveryConfigurationStatus {
    const rawUrl = (urlOverride !== undefined ? urlOverride : (process.env.ALERT_WEBHOOK_URL || env.ALERT_WEBHOOK_URL || '')).trim();
    const rawSecret = (secretOverride !== undefined ? secretOverride : (process.env.ALERT_WEBHOOK_SECRET || env.ALERT_WEBHOOK_SECRET || '')).trim();
    const timeoutMs = env.ALERT_WEBHOOK_TIMEOUT_MS ?? 3000;
    const maxRetries = env.ALERT_WEBHOOK_MAX_RETRIES ?? 2;
    const cooldownSeconds = env.ALERT_COOLDOWN_SECONDS ?? 300;

    if (!rawUrl) {
      return {
        configured: false,
        transport: 'NONE',
        status: 'UNCONFIGURED',
        signed: false,
        timeoutMs,
        maxRetries,
        cooldownSeconds,
        message: 'External alert destination not configured (ALERT_WEBHOOK_URL unset). Alerts are evaluated internally and persisted durably only.',
      };
    }

    let targetHost = '[INVALID_URL]';
    try {
      targetHost = new URL(rawUrl).host;
    } catch {
      targetHost = '[INVALID_URL]';
    }

    return {
      configured: true,
      transport: 'WEBHOOK_HMAC_SHA256',
      status: 'CONFIGURED',
      targetHost,
      signed: rawSecret.length >= 16,
      timeoutMs,
      maxRetries,
      cooldownSeconds,
      message: `External provider-neutral alert webhook configured for host '${targetHost}'.`,
    };
  }

  private signPayload(bodyStr: string, timestamp: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(`${timestamp}.${bodyStr}`).digest('hex');
  }

  private async deliverWebhookWithRetries(params: {
    webhookUrl: string;
    webhookSecret?: string;
    timeoutMs: number;
    maxRetries: number;
    payload: Record<string, unknown>;
    fetchImpl: typeof fetch;
  }): Promise<{ ok: boolean; attempts: number; error?: string }> {
    const bodyStr = JSON.stringify(params.payload);
    const totalAttempts = Math.max(1, params.maxRetries + 1);
    let lastErr = '';

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      const timestamp = new Date().toISOString();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-QCOM-Alert-Timestamp': timestamp,
        'X-QCOM-Alert-Code': String(params.payload.alertCode || 'UNKNOWN'),
        'X-QCOM-Alert-Attempt': String(attempt),
      };
      if (params.webhookSecret) {
        headers['X-QCOM-Alert-Signature'] = `sha256=${this.signPayload(bodyStr, timestamp, params.webhookSecret)}`;
      }

      try {
        const res = await params.fetchImpl(params.webhookUrl, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(params.timeoutMs),
        });
        if (res.ok) {
          return { ok: true, attempts: attempt };
        }
        lastErr = `Webhook HTTP ${res.status}`;
      } catch (err: any) {
        const rawErr = err?.name === 'TimeoutError'
          ? `Webhook request timed out after ${params.timeoutMs}ms`
          : (err?.message || 'Webhook delivery failed');
        lastErr = redactSensitiveText(rawErr);
      }

      if (attempt < totalAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(250 * attempt, 500)));
      }
    }

    return { ok: false, attempts: totalAttempts, error: lastErr || 'Webhook delivery failed' };
  }

  private recordFallbackMemory(rec: InMemoryAlertRecord): void {
    this.fallbackAlertRing.set(rec.dedupeKey, rec);
    if (this.fallbackAlertRing.size > this.maxFallbackEntries) {
      const oldestKey = this.fallbackAlertRing.keys().next().value;
      if (oldestKey) this.fallbackAlertRing.delete(oldestKey);
    }
  }

  /**
   * Evaluates current alert conditions (or accepts pre-evaluated alerts), persists state changes
   * durably to operational_alert_events without crashing when PG is degraded, enforces anti-storm
   * cooldown suppression, and dispatches bounded provider-neutral webhook deliveries when configured.
   */
  public async evaluateAndDispatchAlerts(options?: {
    alerts?: AlertEvaluation[];
    dispatchExternal?: boolean;
    persistToDb?: boolean;
    poolOverride?: pg.Pool;
    fetchImpl?: typeof fetch;
    webhookUrlOverride?: string;
    webhookSecretOverride?: string;
    timeoutMsOverride?: number;
    maxRetriesOverride?: number;
    cooldownSecondsOverride?: number;
  }): Promise<{
    externalDelivery: ExternalDeliveryConfigurationStatus;
    triggeredCount: number;
    dispatchedCount: number;
    suppressedCount: number;
    failedDeliveryCount: number;
    outcomes: AlertDispatchOutcome[];
  }> {
    const alerts = options?.alerts ?? (await metricsService.getOperationalSnapshot()).alerts;
    const webhookUrl = (options?.webhookUrlOverride !== undefined
      ? options.webhookUrlOverride
      : (process.env.ALERT_WEBHOOK_URL || env.ALERT_WEBHOOK_URL || '')
    ).trim();
    const webhookSecret = (options?.webhookSecretOverride !== undefined
      ? options.webhookSecretOverride
      : (process.env.ALERT_WEBHOOK_SECRET || env.ALERT_WEBHOOK_SECRET || '')
    ).trim();
    const externalStatus = this.getExternalDeliveryStatus(webhookUrl, webhookSecret);
    const dispatchExternal = options?.dispatchExternal ?? true;
    const persistToDb = options?.persistToDb ?? true;
    const timeoutMs = options?.timeoutMsOverride ?? env.ALERT_WEBHOOK_TIMEOUT_MS ?? 3000;
    const maxRetries = options?.maxRetriesOverride ?? env.ALERT_WEBHOOK_MAX_RETRIES ?? 2;
    const cooldownMs = (options?.cooldownSecondsOverride ?? env.ALERT_COOLDOWN_SECONDS ?? 300) * 1000;
    const fetchImpl = options?.fetchImpl ?? fetch;

    let pool: pg.Pool | null = null;
    if (persistToDb) {
      try {
        pool = options?.poolOverride ?? getPool();
      } catch {
        pool = null;
      }
    }

    const outcomes: AlertDispatchOutcome[] = [];
    let dispatchedCount = 0;
    let suppressedCount = 0;
    let failedDeliveryCount = 0;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const alert of alerts) {
      const dedupeKey = `ALERT:${alert.id}`;
      let persistedToDb = false;

      if (!alert.triggered) {
        if (pool) {
          try {
            await pool.query(
              `UPDATE operational_alert_events
               SET status = 'RESOLVED',
                   resolved_at = COALESCE(resolved_at, NOW()),
                   current_value = $2,
                   updated_at = NOW()
               WHERE dedupe_key = $1 AND status = 'FIRING'`,
              [dedupeKey, alert.currentValue]
            );
            persistedToDb = true;
          } catch {
            // non-fatal during startup/outage
          }
        }
        const existingMem = this.fallbackAlertRing.get(dedupeKey);
        if (existingMem && existingMem.status === 'FIRING') {
          existingMem.status = 'RESOLVED';
          existingMem.resolvedAt = nowIso;
          existingMem.currentValue = alert.currentValue;
        }
        this.lastDispatchedByDedupeKey.delete(dedupeKey);
        continue;
      }

      // Triggered alert: check DB + local cooldown to prevent alert storms across retries/polls
      let lastDispatchMs = this.lastDispatchedByDedupeKey.get(dedupeKey) ?? 0;
      if (pool) {
        try {
          const existingRes = await pool.query<{ last_dispatched_at: Date | string | null }>(
            `SELECT last_dispatched_at FROM operational_alert_events WHERE dedupe_key = $1 LIMIT 1`,
            [dedupeKey]
          );
          const dbLast = existingRes.rows[0]?.last_dispatched_at;
          if (dbLast) {
            const dbLastMs = new Date(dbLast).getTime();
            if (Number.isFinite(dbLastMs)) {
              lastDispatchMs = Math.max(lastDispatchMs, dbLastMs);
            }
          }
        } catch {
          // non-fatal
        }
      }

      const withinCooldown = lastDispatchMs > 0 && nowMs - lastDispatchMs < cooldownMs;
      let deliveryStatus: ExternalAlertDeliveryStatus = 'UNCONFIGURED';
      let deliveryAttempts = 0;
      let suppressedByCooldown = false;
      let deliveryError: string | undefined;

      if (webhookUrl && dispatchExternal) {
        if (withinCooldown) {
          deliveryStatus = 'SUPPRESSED_COOLDOWN';
          suppressedByCooldown = true;
          suppressedCount++;
        } else {
          const dispatchRes = await this.deliverWebhookWithRetries({
            webhookUrl,
            webhookSecret: webhookSecret || undefined,
            timeoutMs,
            maxRetries,
            fetchImpl,
            payload: {
              event: 'QCOM_OPERATIONAL_ALERT',
              alertCode: alert.id,
              category: alert.category,
              severity: alert.severity,
              currentValue: alert.currentValue,
              threshold: alert.threshold,
              message: alert.message,
              runbook: alert.runbook,
              escalationTier: alert.escalationTier,
              escalationPolicy: ALERT_ESCALATION_POLICY[alert.severity],
              timestamp: nowIso,
            },
          });
          deliveryAttempts = dispatchRes.attempts;
          if (dispatchRes.ok) {
            deliveryStatus = 'DELIVERED';
            dispatchedCount++;
            this.lastDispatchedByDedupeKey.set(dedupeKey, nowMs);
          } else {
            deliveryStatus = 'FAILED';
            deliveryError = redactSensitiveText(dispatchRes.error);
            failedDeliveryCount++;
            metricsService.recordDependencyTimeout('webhook');
            console.warn(`[OperationalAlert] Delivery failed for '${alert.id}': ${deliveryError}`);
          }
        }
      } else if (withinCooldown) {
        suppressedByCooldown = true;
        suppressedCount++;
      }

      // Persist durable alert state without throwing if DB is down
      if (pool) {
        try {
          await pool.query(
            `INSERT INTO operational_alert_events (
               id, dedupe_key, alert_code, category, severity, status,
               current_value, threshold, message, runbook, escalation_tier,
               delivery_status, delivery_attempts, suppressed_count, last_error,
               first_seen_at, last_seen_at, last_dispatched_at, resolved_at, details,
               created_at, updated_at
             )
             VALUES (
               $1, $2, $3, $4, $5, 'FIRING',
               $6, $7, $8, $9, $10,
               $11, $12, $13, $14,
               NOW(), NOW(), $15, NULL, $16,
               NOW(), NOW()
             )
             ON CONFLICT (dedupe_key) DO UPDATE SET
               severity = EXCLUDED.severity,
               status = 'FIRING',
               current_value = EXCLUDED.current_value,
               threshold = EXCLUDED.threshold,
               message = EXCLUDED.message,
               runbook = EXCLUDED.runbook,
               escalation_tier = EXCLUDED.escalation_tier,
               delivery_status = EXCLUDED.delivery_status,
               delivery_attempts = operational_alert_events.delivery_attempts + EXCLUDED.delivery_attempts,
               suppressed_count = operational_alert_events.suppressed_count + EXCLUDED.suppressed_count,
               last_error = EXCLUDED.last_error,
               last_seen_at = NOW(),
               last_dispatched_at = COALESCE(EXCLUDED.last_dispatched_at, operational_alert_events.last_dispatched_at),
               resolved_at = NULL,
               updated_at = NOW()`,
            [
              crypto.randomUUID(),
              dedupeKey,
              alert.id,
              alert.category,
              alert.severity,
              alert.currentValue,
              alert.threshold,
              alert.message,
              alert.runbook,
              alert.escalationTier,
              deliveryStatus,
              deliveryAttempts,
              suppressedByCooldown ? 1 : 0,
              deliveryError || null,
              deliveryStatus === 'DELIVERED' ? nowIso : null,
              JSON.stringify({ runbook: alert.runbook, escalationTier: alert.escalationTier }),
            ]
          );
          persistedToDb = true;
        } catch {
          // Non-fatal fallback during DB unavailability or pg-mem constraints
        }
      }

      const prevMem = this.fallbackAlertRing.get(dedupeKey);
      this.recordFallbackMemory({
        id: prevMem?.id || crypto.randomUUID(),
        dedupeKey,
        alertCode: alert.id,
        category: alert.category,
        severity: alert.severity,
        status: 'FIRING',
        currentValue: alert.currentValue,
        threshold: alert.threshold,
        message: alert.message,
        runbook: alert.runbook,
        escalationTier: alert.escalationTier,
        deliveryStatus,
        deliveryAttempts: (prevMem?.deliveryAttempts ?? 0) + deliveryAttempts,
        suppressedCount: (prevMem?.suppressedCount ?? 0) + (suppressedByCooldown ? 1 : 0),
        lastError: deliveryError || null,
        firstSeenAt: prevMem?.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
        lastDispatchedAt: deliveryStatus === 'DELIVERED' ? nowIso : (prevMem?.lastDispatchedAt ?? null),
        resolvedAt: null,
      });

      outcomes.push({
        alertId: alert.id,
        severity: alert.severity,
        triggered: true,
        persistedToDb,
        deliveryStatus,
        suppressedByCooldown,
        deliveryAttempts,
        error: deliveryError,
      });
    }

    return {
      externalDelivery: externalStatus,
      triggeredCount: outcomes.length,
      dispatchedCount,
      suppressedCount,
      failedDeliveryCount,
      outcomes,
    };
  }

  public async listAlertHistory(
    filters: { status?: string; severity?: string; limit?: number } = {},
    poolOverride?: pg.Pool
  ): Promise<{ source: 'postgresql' | 'memory-fallback'; events: any[] }> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    try {
      const pool = poolOverride ?? getPool();
      const clauses: string[] = [];
      const params: any[] = [];
      let idx = 1;
      if (filters.status) {
        clauses.push(`status = $${idx++}`);
        params.push(filters.status.toUpperCase());
      }
      if (filters.severity) {
        clauses.push(`severity = $${idx++}`);
        params.push(filters.severity.toUpperCase());
      }
      const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);

      const res = await pool.query(
        `SELECT id, dedupe_key, alert_code, category, severity, status,
                current_value, threshold, message, runbook, escalation_tier,
                delivery_status, delivery_attempts, suppressed_count, last_error,
                first_seen_at, last_seen_at, last_dispatched_at, resolved_at
         FROM operational_alert_events
         ${whereClause}
         ORDER BY last_seen_at DESC
         LIMIT $${idx}`,
        params
      );
      return { source: 'postgresql', events: res.rows };
    } catch {
      let memEvents = Array.from(this.fallbackAlertRing.values());
      if (filters.status) {
        memEvents = memEvents.filter((e) => e.status === filters.status!.toUpperCase());
      }
      if (filters.severity) {
        memEvents = memEvents.filter((e) => e.severity === filters.severity!.toUpperCase());
      }
      memEvents.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
      return { source: 'memory-fallback', events: memEvents.slice(0, limit) };
    }
  }

  public async getReadinessPosture(): Promise<Record<string, unknown>> {
    const [dbHealth, cacheHealth, snapshot] = await Promise.all([
      checkDatabaseHealth(),
      checkRedisHealth(),
      metricsService.getOperationalSnapshot(),
    ]);
    const externalDelivery = this.getExternalDeliveryStatus();
    const triggeredAlerts = snapshot.alerts.filter((a) => a.triggered);

    return {
      environment: process.env.NODE_ENV || env.NODE_ENV,
      deploymentStage: process.env.DEPLOYMENT_STAGE || env.DEPLOYMENT_STAGE || (process.env.NODE_ENV || env.NODE_ENV),
      paymentPosture: {
        mode: process.env.PAYMENT_MODE || env.PAYMENT_MODE,
        codOnlyMode: (process.env.COD_ONLY_MODE ?? String(env.COD_ONLY_MODE)) === 'true',
        gatewaySelected: (process.env.PAYMENT_MODE || env.PAYMENT_MODE) === 'production',
        onlinePaymentsAvailable: (process.env.PAYMENT_MODE || env.PAYMENT_MODE) !== 'none',
      },
      database: dbHealth,
      cache: cacheHealth,
      workers: snapshot.metrics.workers,
      backupAndDr: snapshot.metrics.backupAndDr,
      externalAlerting: externalDelivery,
      escalationPolicy: ALERT_ESCALATION_POLICY,
      activeAlertsCount: triggeredAlerts.length,
      criticalAlertsCount: triggeredAlerts.filter((a) => a.severity === 'CRITICAL').length,
    };
  }

  public resetForTest(): void {
    this.lastDispatchedByDedupeKey.clear();
    this.fallbackAlertRing.clear();
  }
}

export const alertService = new OperationalAlertService();
