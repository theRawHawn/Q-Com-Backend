import { getPoolStats } from '../../database/connection.js';
import { checkRedisHealth } from '../../database/redis.js';
import { outboxService } from '../outbox/outboxService.js';

export interface AlertEvaluation {
  id: string;
  severity: 'WARNING' | 'CRITICAL';
  triggered: boolean;
  currentValue: number;
  threshold: number;
  message: string;
  runbook: string;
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

  private rateLimitRejectionsTotal = 0;
  private rateLimitUnavailableTotal = 0;
  private authFailuresTotal = 0;
  private workerFailuresTotal = 0;
  private isShuttingDownFlag = false;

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
      security: {
        rateLimitRejectionsTotal: this.rateLimitRejectionsTotal,
        rateLimitUnavailableTotal: this.rateLimitUnavailableTotal,
        authFailuresTotal: this.authFailuresTotal,
      },
      workers: {
        workerFailuresTotal: this.workerFailuresTotal,
      },
    };
  }

  /**
   * Collects authoritative database queue depths, backlog metrics, and live alert evaluations.
   */
  public async getOperationalSnapshot(): Promise<{
    metrics: ReturnType<ObservabilityMetricsService['getInMemorySnapshot']> & {
      queues: {
        outboxPending: number;
        outboxDeadLetter: number;
        staleProcessingRefunds: number;
        staleProcessingPayments: number;
        openReconciliationDiscrepancies: number;
        staleUnverifiedCodRemittances: number;
      };
      cache: {
        alive: boolean;
        mode: string;
        latencyMs: number;
      };
    };
    alerts: AlertEvaluation[];
  }> {
    const base = this.getInMemorySnapshot();
    const cacheHealth = await checkRedisHealth();

    let outboxPending = 0;
    let outboxDeadLetter = 0;
    let staleProcessingRefunds = 0;
    let staleProcessingPayments = 0;
    let openReconciliationDiscrepancies = 0;
    let staleUnverifiedCodRemittances = 0;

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
        pool.query(`SELECT COUNT(*)::int AS cnt FROM payment_intents WHERE status IN ('PROCESSING','UNKNOWN','RECONCILIATION_REQUIRED') AND created_at < NOW() - INTERVAL '5 minutes'`),
        pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE status IN ('OPEN','REQUIRES_REVIEW')`),
        pool.query(`SELECT COUNT(*)::int AS cnt FROM cod_remittances WHERE status IN ('SUBMITTED','RECEIVED','VERIFICATION_PENDING') AND COALESCE(submitted_at, created_at) < NOW() - INTERVAL '4 hours'`),
      ]);
      if (queries[0].status === 'fulfilled') staleProcessingRefunds = queries[0].value.rows[0]?.cnt ?? 0;
      if (queries[1].status === 'fulfilled') staleProcessingPayments = queries[1].value.rows[0]?.cnt ?? 0;
      if (queries[2].status === 'fulfilled') openReconciliationDiscrepancies = queries[2].value.rows[0]?.cnt ?? 0;
      if (queries[3].status === 'fulfilled') staleUnverifiedCodRemittances = queries[3].value.rows[0]?.cnt ?? 0;
    } catch {
      // non-fatal fallback
    }

    const alerts: AlertEvaluation[] = [
      {
        id: 'HIGH_HTTP_5XX_RATE',
        severity: 'CRITICAL',
        triggered: base.http.totalRequests >= 20 && base.http.error5xxRate > 0.05,
        currentValue: base.http.error5xxRate,
        threshold: 0.05,
        message: 'HTTP 5xx error ratio exceeds 5% threshold.',
        runbook: 'runbooks/01-postgresql-outage.md',
      },
      {
        id: 'OUTBOX_DEAD_LETTER_BACKLOG',
        severity: 'CRITICAL',
        triggered: outboxDeadLetter > 0,
        currentValue: outboxDeadLetter,
        threshold: 0,
        message: 'Dead-lettered outbox events require operator inspection/replay.',
        runbook: 'runbooks/03-background-worker-failure.md',
      },
      {
        id: 'STALE_PROCESSING_REFUNDS',
        severity: 'CRITICAL',
        triggered: staleProcessingRefunds > 0,
        currentValue: staleProcessingRefunds,
        threshold: 0,
        message: 'Stale PROCESSING refunds exceed 5m recovery window.',
        runbook: 'runbooks/04-refund-recovery.md',
      },
      {
        id: 'OPEN_RECONCILIATION_DISCREPANCIES',
        severity: 'WARNING',
        triggered: openReconciliationDiscrepancies > 0,
        currentValue: openReconciliationDiscrepancies,
        threshold: 0,
        message: 'Open financial reconciliation discrepancies awaiting review.',
        runbook: 'runbooks/06-cod-reconciliation.md',
      },
      {
        id: 'STALE_COD_REMITTANCE_BACKLOG',
        severity: 'WARNING',
        triggered: staleUnverifiedCodRemittances > 0,
        currentValue: staleUnverifiedCodRemittances,
        threshold: 0,
        message: 'COD remittances pending verification beyond 4-hour SLA.',
        runbook: 'runbooks/06-cod-reconciliation.md',
      },
      {
        id: 'REDIS_UNHEALTHY',
        severity: 'CRITICAL',
        triggered: !cacheHealth.alive,
        currentValue: cacheHealth.alive ? 0 : 1,
        threshold: 0,
        message: 'Redis ephemeral coordination plane unreachable.',
        runbook: 'runbooks/02-redis-outage.md',
      },
      {
        id: 'DB_POOL_WAITING_CONTENTION',
        severity: 'WARNING',
        triggered: base.database.pool.waitingCount > 5,
        currentValue: base.database.pool.waitingCount,
        threshold: 5,
        message: 'Database connection pool queue contention detected.',
        runbook: 'runbooks/01-postgresql-outage.md',
      },
    ];

    return {
      metrics: {
        ...base,
        queues: {
          outboxPending,
          outboxDeadLetter,
          staleProcessingRefunds,
          staleProcessingPayments,
          openReconciliationDiscrepancies,
          staleUnverifiedCodRemittances,
        },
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
    this.rateLimitRejectionsTotal = 0;
    this.rateLimitUnavailableTotal = 0;
    this.authFailuresTotal = 0;
    this.workerFailuresTotal = 0;
    this.isShuttingDownFlag = false;
  }
}

export const metricsService = new ObservabilityMetricsService();
