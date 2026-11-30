import { checkDatabaseHealth, getPoolStats } from '../../database/connection.js';
import { checkRedisHealth } from '../../database/redis.js';
import { outboxService } from '../outbox/outboxService.js';

export type AlertCategory = 'INFRASTRUCTURE' | 'WORKER' | 'FINANCIAL' | 'SECURITY' | 'BACKUP_DR';

export interface AlertEvaluation {
  id: string;
  category: AlertCategory;
  severity: 'WARNING' | 'CRITICAL';
  triggered: boolean;
  currentValue: number;
  threshold: number;
  message: string;
  runbook: string;
  escalationTier: string;
}

export interface WorkerHeartbeatState {
  workerName: string;
  registeredAtMs: number;
  lastHeartbeatAtMs: number;
  staleThresholdMs: number;
  active: boolean;
}

export interface InfrastructureVerificationState {
  status: 'UNVERIFIED' | 'PASSED' | 'FAILED';
  lastCheckedAt: string | null;
  detail?: string;
}

class ObservabilityMetricsService {
  private httpTotal = 0;
  private http4xx = 0;
  private http5xx = 0;
  private httpLatencySamplesMs: number[] = [];
  private readonly maxSamples = 1000;

  private dbTransactionsTotal = 0;
  private dbTransactionsFailed = 0;
  private dbQueryErrorsTotal = 0;
  private dbLatencySamplesMs: number[] = [];

  private dependencyTimeoutsTotal = 0;
  private rateLimitRejectionsTotal = 0;
  private rateLimitUnavailableTotal = 0;
  private authFailuresTotal = 0;
  private workerFailuresTotal = 0;
  private isShuttingDownFlag = false;

  private workerHeartbeats = new Map<string, WorkerHeartbeatState>();
  private infrastructureChecks: Record<'backup' | 'wal' | 'pitr', InfrastructureVerificationState> = {
    backup: { status: 'UNVERIFIED', lastCheckedAt: null },
    wal: { status: 'UNVERIFIED', lastCheckedAt: null },
    pitr: { status: 'UNVERIFIED', lastCheckedAt: null },
  };

  public setShuttingDown(value: boolean): void {
    this.isShuttingDownFlag = value;
  }

  public isShuttingDown(): boolean {
    return this.isShuttingDownFlag;
  }

  public recordHttpRequest(statusCode: number, durationMs: number): void {
    this.httpTotal++;
    if (statusCode >= 400 && statusCode < 500) {
      this.http4xx++;
    } else if (statusCode >= 500) {
      this.http5xx++;
    }
    this.pushSample(this.httpLatencySamplesMs, durationMs);
  }

  public recordDbTransaction(success: boolean, durationMs: number): void {
    this.dbTransactionsTotal++;
    if (!success) this.dbTransactionsFailed++;
    this.pushSample(this.dbLatencySamplesMs, durationMs);
  }

  public recordDbQueryError(): void {
    this.dbQueryErrorsTotal++;
  }

  public recordDependencyTimeout(_dependency: 'postgres' | 'redis' | 'webhook' | 'http' = 'postgres'): void {
    this.dependencyTimeoutsTotal++;
  }

  public recordRateLimitRejection(unavailable: boolean = false): void {
    if (unavailable) {
      this.rateLimitUnavailableTotal++;
    } else {
      this.rateLimitRejectionsTotal++;
    }
  }

  public recordAuthFailure(): void {
    this.authFailuresTotal++;
  }

  public recordWorkerFailure(): void {
    this.workerFailuresTotal++;
  }

  public registerWorker(workerName: string, staleThresholdMs: number = 120000): void {
    const now = Date.now();
    this.workerHeartbeats.set(workerName, {
      workerName,
      registeredAtMs: now,
      lastHeartbeatAtMs: now,
      staleThresholdMs,
      active: true,
    });
  }

  public recordWorkerHeartbeat(workerName: string, timestampMs: number = Date.now()): void {
    const existing = this.workerHeartbeats.get(workerName);
    if (existing) {
      existing.lastHeartbeatAtMs = timestampMs;
      existing.active = true;
    } else {
      this.workerHeartbeats.set(workerName, {
        workerName,
        registeredAtMs: timestampMs,
        lastHeartbeatAtMs: timestampMs,
        staleThresholdMs: 120000,
        active: true,
      });
    }
  }

  public unregisterWorker(workerName: string): void {
    const existing = this.workerHeartbeats.get(workerName);
    if (existing) {
      existing.active = false;
    }
  }

  public getStaleWorkers(nowMs: number = Date.now()): WorkerHeartbeatState[] {
    const stale: WorkerHeartbeatState[] = [];
    for (const w of this.workerHeartbeats.values()) {
      if (w.active && nowMs - w.lastHeartbeatAtMs > w.staleThresholdMs) {
        stale.push({ ...w });
      }
    }
    return stale;
  }

  public recordInfrastructureVerificationStatus(
    check: 'backup' | 'wal' | 'pitr',
    status: 'UNVERIFIED' | 'PASSED' | 'FAILED',
    detail?: string
  ): void {
    this.infrastructureChecks[check] = {
      status,
      lastCheckedAt: new Date().toISOString(),
      detail,
    };
  }

  public getInfrastructureVerificationStatuses(): Record<'backup' | 'wal' | 'pitr', InfrastructureVerificationState> {
    return {
      backup: { ...this.infrastructureChecks.backup },
      wal: { ...this.infrastructureChecks.wal },
      pitr: { ...this.infrastructureChecks.pitr },
    };
  }

  private pushSample(arr: number[], value: number): void {
    const clean = Number.isFinite(value) && value >= 0 ? value : 0;
    arr.push(clean);
    if (arr.length > this.maxSamples) {
      arr.shift();
    }
  }

  private computePercentile(samples: number[], percentile: number): number {
    if (samples.length === 0) return 0;
    const sorted = [...samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  }

  public getInMemorySnapshot() {
    const httpErrorRate5xx = this.httpTotal > 0 ? Number((this.http5xx / this.httpTotal).toFixed(4)) : 0;
    const staleWorkers = this.getStaleWorkers();
    return {
      process: {
        uptimeSec: Math.floor(process.uptime()),
        shuttingDown: this.isShuttingDownFlag,
        memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)),
      },
      http: {
        totalRequests: this.httpTotal,
        error4xxCount: this.http4xx,
        error5xxCount: this.http5xx,
        error5xxRate: httpErrorRate5xx,
        latencyMs: {
          p50: this.computePercentile(this.httpLatencySamplesMs, 50),
          p95: this.computePercentile(this.httpLatencySamplesMs, 95),
          p99: this.computePercentile(this.httpLatencySamplesMs, 99),
        },
      },
      database: {
        transactionsTotal: this.dbTransactionsTotal,
        transactionsFailed: this.dbTransactionsFailed,
        queryErrorsTotal: this.dbQueryErrorsTotal,
        txLatencyMs: {
          p50: this.computePercentile(this.dbLatencySamplesMs, 50),
          p95: this.computePercentile(this.dbLatencySamplesMs, 95),
          p99: this.computePercentile(this.dbLatencySamplesMs, 99),
        },
        pool: getPoolStats(),
      },
      dependencies: {
        timeoutsTotal: this.dependencyTimeoutsTotal,
      },
      security: {
        rateLimitRejectionsTotal: this.rateLimitRejectionsTotal,
        rateLimitUnavailableTotal: this.rateLimitUnavailableTotal,
        authFailuresTotal: this.authFailuresTotal,
      },
      workers: {
        workerFailuresTotal: this.workerFailuresTotal,
        activeRegisteredCount: Array.from(this.workerHeartbeats.values()).filter((w) => w.active).length,
        staleWorkersCount: staleWorkers.length,
        staleWorkerNames: staleWorkers.map((w) => w.workerName),
      },
      backupAndDr: this.getInfrastructureVerificationStatuses(),
    };
  }

  /**
   * Collects authoritative database queue depths, backlog metrics, dependency health,
   * and live alert evaluations covering all critical Phase D operational failure modes.
   */
  public async getOperationalSnapshot(): Promise<{
    metrics: ReturnType<ObservabilityMetricsService['getInMemorySnapshot']> & {
      queues: {
        outboxPending: number;
        outboxDeadLetter: number;
        staleProcessingRefunds: number;
        failedRefundsRequiringReview: number;
        staleProcessingPayments: number;
        openReconciliationDiscrepancies: number;
        criticalReconciliationDiscrepancies: number;
        financialLedgerDiscrepancies: number;
        codRemittanceDiscrepancies: number;
        staleUnverifiedCodRemittances: number;
        walArchiverFailedCount: number;
      };
      databaseAlive: boolean;
      databaseLatencyMs: number;
      cache: {
        alive: boolean;
        mode: string;
        latencyMs: number;
      };
    };
    alerts: AlertEvaluation[];
  }> {
    const base = this.getInMemorySnapshot();
    const [dbHealth, cacheHealth] = await Promise.all([
      checkDatabaseHealth(),
      checkRedisHealth(),
    ]);

    let outboxPending = 0;
    let outboxDeadLetter = 0;
    let staleProcessingRefunds = 0;
    let failedRefundsRequiringReview = 0;
    let staleProcessingPayments = 0;
    let openReconciliationDiscrepancies = 0;
    let criticalReconciliationDiscrepancies = 0;
    let financialLedgerDiscrepancies = 0;
    let codRemittanceDiscrepancies = 0;
    let staleUnverifiedCodRemittances = 0;
    let walArchiverFailedCount = 0;

    if (dbHealth.alive) {
      try {
        const counts = await outboxService.getQueueCounts();
        outboxPending = counts.pending;
        outboxDeadLetter = counts.deadLetter;
      } catch {
        // non-fatal during startup or partial DB unavailability
      }

      try {
        const { getPool } = await import('../../database/connection.js');
        const pool = getPool();
        const queries = await Promise.allSettled([
          pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE status = 'PROCESSING' AND created_at < NOW() - INTERVAL '5 minutes'`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE (status = 'FAILED' AND created_at > NOW() - INTERVAL '24 hours') OR COALESCE(requires_manual_review, FALSE) = TRUE`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM payment_intents WHERE status IN ('PROCESSING','UNKNOWN','RECONCILIATION_REQUIRED') AND created_at < NOW() - INTERVAL '5 minutes'`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE status IN ('OPEN','REQUIRES_REVIEW')`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE status IN ('OPEN','REQUIRES_REVIEW') AND severity IN ('HIGH','CRITICAL')`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE status IN ('OPEN','REQUIRES_REVIEW') AND category IN ('UNBALANCED_JOURNAL_BATCH','LEDGER_BALANCE_MISMATCH','COA_5040_SUBSIDY_DRIFT','ORDER_INVOICE_TOTAL_DRIFT','INVOICE_LINE_ITEMS_DRIFT','CREDIT_NOTE_INTEGRITY_DRIFT','SELLER_SETTLEMENT_DRIFT')`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE status IN ('OPEN','REQUIRES_REVIEW') AND (category LIKE 'COD_%' OR category = 'STALE_UNVERIFIED_COD_REMITTANCE')`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM cod_cash_disputes WHERE status IN ('OPEN','INVESTIGATING')`),
          pool.query(`SELECT COUNT(*)::int AS cnt FROM cod_remittances WHERE status IN ('SUBMITTED','RECEIVED','VERIFICATION_PENDING') AND COALESCE(submitted_at, created_at) < NOW() - INTERVAL '4 hours'`),
          pool.query(`SELECT COALESCE(failed_count, 0)::int AS cnt FROM pg_stat_archiver`),
        ]);
        if (queries[0].status === 'fulfilled') staleProcessingRefunds = queries[0].value.rows[0]?.cnt ?? 0;
        if (queries[1].status === 'fulfilled') failedRefundsRequiringReview = queries[1].value.rows[0]?.cnt ?? 0;
        if (queries[2].status === 'fulfilled') staleProcessingPayments = queries[2].value.rows[0]?.cnt ?? 0;
        if (queries[3].status === 'fulfilled') openReconciliationDiscrepancies = queries[3].value.rows[0]?.cnt ?? 0;
        if (queries[4].status === 'fulfilled') criticalReconciliationDiscrepancies = queries[4].value.rows[0]?.cnt ?? 0;
        if (queries[5].status === 'fulfilled') financialLedgerDiscrepancies = queries[5].value.rows[0]?.cnt ?? 0;
        const codReconCnt = queries[6].status === 'fulfilled' ? (queries[6].value.rows[0]?.cnt ?? 0) : 0;
        const codDisputeCnt = queries[7].status === 'fulfilled' ? (queries[7].value.rows[0]?.cnt ?? 0) : 0;
        codRemittanceDiscrepancies = codReconCnt + codDisputeCnt;
        if (queries[8].status === 'fulfilled') staleUnverifiedCodRemittances = queries[8].value.rows[0]?.cnt ?? 0;
        if (queries[9].status === 'fulfilled') walArchiverFailedCount = queries[9].value.rows[0]?.cnt ?? 0;
      } catch {
        // non-fatal fallback
      }
    }

    const poolStats = base.database.pool;
    const isPoolExhausted =
      poolStats.maxPoolSize > 0 &&
      poolStats.totalCount >= poolStats.maxPoolSize &&
      poolStats.idleCount === 0 &&
      poolStats.waitingCount > 0;

    const alerts: AlertEvaluation[] = [
      {
        id: 'DATABASE_UNAVAILABLE',
        category: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        triggered: !dbHealth.alive,
        currentValue: dbHealth.alive ? 0 : 1,
        threshold: 0,
        message: 'Authoritative PostgreSQL database connectivity check failed.',
        runbook: 'runbooks/01-postgresql-outage.md',
        escalationTier: 'ONCALL_DB_SRE',
      },
      {
        id: 'DB_POOL_EXHAUSTION',
        category: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        triggered: isPoolExhausted,
        currentValue: poolStats.waitingCount,
        threshold: 0,
        message: 'PostgreSQL connection pool exhausted with waiting callers and zero idle clients.',
        runbook: 'runbooks/01-postgresql-outage.md',
        escalationTier: 'ONCALL_DB_SRE',
      },
      {
        id: 'DB_POOL_WAITING_CONTENTION',
        category: 'INFRASTRUCTURE',
        severity: 'WARNING',
        triggered: poolStats.waitingCount > 5,
        currentValue: poolStats.waitingCount,
        threshold: 5,
        message: 'Database connection pool queue contention detected.',
        runbook: 'runbooks/01-postgresql-outage.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'REDIS_UNHEALTHY',
        category: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        triggered: !cacheHealth.alive,
        currentValue: cacheHealth.alive ? 0 : 1,
        threshold: 0,
        message: 'Redis ephemeral coordination plane unreachable.',
        runbook: 'runbooks/02-redis-outage.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'BACKGROUND_WORKER_STOPPED',
        category: 'WORKER',
        severity: 'CRITICAL',
        triggered: base.workers.staleWorkersCount > 0,
        currentValue: base.workers.staleWorkersCount,
        threshold: 0,
        message: `One or more registered background workers stopped heartbeating: ${base.workers.staleWorkerNames.join(', ') || 'none'}.`,
        runbook: 'runbooks/03-background-worker-failure.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'OUTBOX_PENDING_BACKLOG',
        category: 'WORKER',
        severity: outboxPending >= 5000 ? 'CRITICAL' : 'WARNING',
        triggered: outboxPending >= 500,
        currentValue: outboxPending,
        threshold: 500,
        message: 'Pending transactional outbox queue backlog exceeds threshold.',
        runbook: 'runbooks/03-background-worker-failure.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'REPEATED_WORKER_FAILURES',
        category: 'WORKER',
        severity: 'CRITICAL',
        triggered: base.workers.workerFailuresTotal >= 5,
        currentValue: base.workers.workerFailuresTotal,
        threshold: 5,
        message: 'Repeated background worker or outbox processing failures detected.',
        runbook: 'runbooks/03-background-worker-failure.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'OUTBOX_DEAD_LETTER_BACKLOG',
        category: 'WORKER',
        severity: 'CRITICAL',
        triggered: outboxDeadLetter > 0,
        currentValue: outboxDeadLetter,
        threshold: 0,
        message: 'Dead-lettered outbox events require operator inspection/replay.',
        runbook: 'runbooks/03-background-worker-failure.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'OPEN_RECONCILIATION_DISCREPANCIES',
        category: 'FINANCIAL',
        severity: 'WARNING',
        triggered: openReconciliationDiscrepancies > 0,
        currentValue: openReconciliationDiscrepancies,
        threshold: 0,
        message: 'Open financial/payment reconciliation discrepancies awaiting review.',
        runbook: 'runbooks/06-cod-reconciliation.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'CRITICAL_RECONCILIATION_DISCREPANCIES',
        category: 'FINANCIAL',
        severity: 'CRITICAL',
        triggered: criticalReconciliationDiscrepancies > 0 || staleProcessingPayments > 0,
        currentValue: criticalReconciliationDiscrepancies + staleProcessingPayments,
        threshold: 0,
        message: 'High/critical payment reconciliation discrepancies or stuck payment intents require urgent review.',
        runbook: 'runbooks/04-refund-recovery.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'FINANCIAL_LEDGER_DISCREPANCIES',
        category: 'FINANCIAL',
        severity: 'CRITICAL',
        triggered: financialLedgerDiscrepancies > 0,
        currentValue: financialLedgerDiscrepancies,
        threshold: 0,
        message: 'Double-entry ledger, invoice/credit-note, COA 5040, or settlement balance drift detected.',
        runbook: 'runbooks/05-seller-settlement-recovery.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'COD_REMITTANCE_DISCREPANCIES',
        category: 'FINANCIAL',
        severity: 'CRITICAL',
        triggered: codRemittanceDiscrepancies > 0,
        currentValue: codRemittanceDiscrepancies,
        threshold: 0,
        message: 'Open COD collection/remittance discrepancies or cash disputes require finance verification.',
        runbook: 'runbooks/06-cod-reconciliation.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'STALE_COD_REMITTANCE_BACKLOG',
        category: 'FINANCIAL',
        severity: 'WARNING',
        triggered: staleUnverifiedCodRemittances > 0,
        currentValue: staleUnverifiedCodRemittances,
        threshold: 0,
        message: 'COD remittances pending verification beyond 4-hour SLA.',
        runbook: 'runbooks/06-cod-reconciliation.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'STALE_PROCESSING_REFUNDS',
        category: 'FINANCIAL',
        severity: 'CRITICAL',
        triggered: staleProcessingRefunds > 0 || failedRefundsRequiringReview > 0,
        currentValue: staleProcessingRefunds + failedRefundsRequiringReview,
        threshold: 0,
        message: 'Stale PROCESSING or failed refunds exceed recovery window or require finance review.',
        runbook: 'runbooks/04-refund-recovery.md',
        escalationTier: 'FINANCE_ONCALL',
      },
      {
        id: 'BACKUP_VERIFICATION_FAILED',
        category: 'BACKUP_DR',
        severity: 'CRITICAL',
        triggered: base.backupAndDr.backup.status === 'FAILED',
        currentValue: base.backupAndDr.backup.status === 'FAILED' ? 1 : 0,
        threshold: 0,
        message: 'PostgreSQL logical backup or restore verification failed.',
        runbook: 'runbooks/07-database-backup.md',
        escalationTier: 'ONCALL_DB_SRE',
      },
      {
        id: 'WAL_ARCHIVING_FAILED',
        category: 'BACKUP_DR',
        severity: 'CRITICAL',
        triggered: base.backupAndDr.wal.status === 'FAILED' || walArchiverFailedCount > 0,
        currentValue: base.backupAndDr.wal.status === 'FAILED' ? Math.max(1, walArchiverFailedCount) : walArchiverFailedCount,
        threshold: 0,
        message: 'PostgreSQL WAL archiving failure reported by pg_stat_archiver or archive check.',
        runbook: 'runbooks/07-database-backup.md',
        escalationTier: 'ONCALL_DB_SRE',
      },
      {
        id: 'PITR_VERIFICATION_FAILED',
        category: 'BACKUP_DR',
        severity: 'CRITICAL',
        triggered: base.backupAndDr.pitr.status === 'FAILED',
        currentValue: base.backupAndDr.pitr.status === 'FAILED' ? 1 : 0,
        threshold: 0,
        message: 'Point-in-Time Recovery (PITR) verification drill failed.',
        runbook: 'runbooks/08-database-restore.md',
        escalationTier: 'ONCALL_DB_SRE',
      },
      {
        id: 'AUTH_ABUSE_DETECTED',
        category: 'SECURITY',
        severity: base.security.authFailuresTotal >= 100 ? 'CRITICAL' : 'WARNING',
        triggered: base.security.authFailuresTotal >= 20,
        currentValue: base.security.authFailuresTotal,
        threshold: 20,
        message: 'Elevated authentication/credential verification failures suggest brute-force or token abuse.',
        runbook: 'runbooks/10-security-incident-response.md',
        escalationTier: 'SECURITY_ONCALL',
      },
      {
        id: 'RATE_LIMITER_UNAVAILABLE',
        category: 'SECURITY',
        severity: 'CRITICAL',
        triggered: base.security.rateLimitUnavailableTotal > 0,
        currentValue: base.security.rateLimitUnavailableTotal,
        threshold: 0,
        message: 'Distributed Redis rate limiter failed on live requests (sensitive routes fail-closed 503).',
        runbook: 'runbooks/02-redis-outage.md',
        escalationTier: 'SECURITY_ONCALL',
      },
      {
        id: 'HIGH_HTTP_5XX_RATE',
        category: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        triggered: base.http.totalRequests >= 20 && base.http.error5xxRate > 0.05,
        currentValue: base.http.error5xxRate,
        threshold: 0.05,
        message: 'HTTP 5xx error ratio exceeds 5% threshold.',
        runbook: 'runbooks/01-postgresql-outage.md',
        escalationTier: 'ONCALL_BACKEND',
      },
      {
        id: 'DEPENDENCY_TIMEOUTS_ELEVATED',
        category: 'INFRASTRUCTURE',
        severity: 'CRITICAL',
        triggered: base.dependencies.timeoutsTotal >= 3,
        currentValue: base.dependencies.timeoutsTotal,
        threshold: 3,
        message: 'Multiple database/cache/webhook dependency timeouts exceeded safety threshold.',
        runbook: 'runbooks/01-postgresql-outage.md',
        escalationTier: 'ONCALL_BACKEND',
      },
    ];

    return {
      metrics: {
        ...base,
        queues: {
          outboxPending,
          outboxDeadLetter,
          staleProcessingRefunds,
          failedRefundsRequiringReview,
          staleProcessingPayments,
          openReconciliationDiscrepancies,
          criticalReconciliationDiscrepancies,
          financialLedgerDiscrepancies,
          codRemittanceDiscrepancies,
          staleUnverifiedCodRemittances,
          walArchiverFailedCount,
        },
        databaseAlive: dbHealth.alive,
        databaseLatencyMs: dbHealth.latencyMs,
        cache: {
          alive: cacheHealth.alive,
          mode: cacheHealth.mode,
          latencyMs: cacheHealth.latencyMs,
        },
      },
      alerts,
    };
  }

  public resetForTest(): void {
    this.httpTotal = 0;
    this.http4xx = 0;
    this.http5xx = 0;
    this.httpLatencySamplesMs = [];
    this.dbTransactionsTotal = 0;
    this.dbTransactionsFailed = 0;
    this.dbQueryErrorsTotal = 0;
    this.dbLatencySamplesMs = [];
    this.dependencyTimeoutsTotal = 0;
    this.rateLimitRejectionsTotal = 0;
    this.rateLimitUnavailableTotal = 0;
    this.authFailuresTotal = 0;
    this.workerFailuresTotal = 0;
    this.isShuttingDownFlag = false;
    this.workerHeartbeats.clear();
    this.infrastructureChecks = {
      backup: { status: 'UNVERIFIED', lastCheckedAt: null },
      wal: { status: 'UNVERIFIED', lastCheckedAt: null },
      pitr: { status: 'UNVERIFIED', lastCheckedAt: null },
    };
  }
}

export const metricsService = new ObservabilityMetricsService();
