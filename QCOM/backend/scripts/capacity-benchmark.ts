import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { getPoolStats } from '../src/database/connection.js';
import { metricsService } from '../src/modules/observability/metricsService.js';
import { OutboxService } from '../src/modules/outbox/outboxService.js';

export interface CapacityBenchmarkResult {
  environmentScope: 'CI_OR_LOCAL_ISOLATED_PG16_REDIS7';
  httpConcurrency: number;
  totalHttpRequests: number;
  durationMs: number;
  requestsPerSec: number;
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  http2xxCount: number;
  http5xxCount: number;
  errorRate: number;
  timeoutCount: number;
  dbPoolUtilization: {
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    maxPoolSize: number;
  };
  workerOutboxBenchmark: {
    eventsStagedAndProcessed: number;
    durationMs: number;
    throughputEventsPerSec: number;
  };
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export async function runCapacityWorkloadBenchmark(pool: pg.Pool): Promise<CapacityBenchmarkResult> {
  const app = createApp();
  const server = await new Promise<http.Server>((resolve) => {
    const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const totalHttpRequests = 120;
  const concurrency = 15;
  const latencies: number[] = [];
  let http2xxCount = 0;
  let http5xxCount = 0;
  let timeoutCount = 0;
  let cursor = 0;

  try {
    const startMs = Date.now();
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < totalHttpRequests) {
        const idx = cursor++;
        const endpoint = idx % 3 === 0 ? '/ready' : '/api/catalog/products';
        const reqStart = performance.now();
        try {
          const res = await fetch(`${baseUrl}${endpoint}`, {
            signal: AbortSignal.timeout(5000),
          });
          latencies.push(performance.now() - reqStart);
          if (res.status >= 200 && res.status < 300) http2xxCount++;
          else if (res.status >= 500) http5xxCount++;
          await res.arrayBuffer();
        } catch (err: any) {
          latencies.push(performance.now() - reqStart);
          if (err?.name === 'TimeoutError') timeoutCount++;
          http5xxCount++;
        }
      }
    });
    await Promise.all(workers);
    const durationMs = Math.max(1, Date.now() - startMs);
    const sorted = [...latencies].sort((a, b) => a - b);
    const poolStats = getPoolStats();

    // Measure durable PostgreSQL outbox staging + batch relay throughput
    const benchOutbox = new OutboxService();
    let handled = 0;
    benchOutbox.registerConsumer('CAPACITY_BENCH_EVENT', async () => {
      handled++;
    });
    await pool.query(`UPDATE outbox_events SET status = 'PUBLISHED', published_at = NOW() WHERE status = 'PENDING'`);
    const outboxBatchSize = 50;
    const workerStart = Date.now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < outboxBatchSize; i++) {
        await benchOutbox.stageEvent(client, {
          eventType: 'CAPACITY_BENCH_EVENT',
          aggregateType: 'BENCH',
          aggregateId: crypto.randomUUID(),
          payload: { seq: i },
        });
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const processed = await benchOutbox.processOutboxBatch(outboxBatchSize);
    const workerDurationMs = Math.max(1, Date.now() - workerStart);
    await benchOutbox.stopOutboxRelayer();

    const snap = metricsService.getInMemorySnapshot();

    return {
      environmentScope: 'CI_OR_LOCAL_ISOLATED_PG16_REDIS7',
      httpConcurrency: concurrency,
      totalHttpRequests,
      durationMs,
      requestsPerSec: Number(((totalHttpRequests / durationMs) * 1000).toFixed(2)),
      latencyMs: {
        p50: pct(sorted, 50),
        p95: pct(sorted, 95),
        p99: pct(sorted, 99),
        max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
      },
      http2xxCount,
      http5xxCount,
      errorRate: Number((http5xxCount / totalHttpRequests).toFixed(4)),
      timeoutCount: timeoutCount + snap.dependencies.timeoutsTotal,
      dbPoolUtilization: poolStats,
      workerOutboxBenchmark: {
        eventsStagedAndProcessed: Math.min(processed.succeeded, handled),
        durationMs: workerDurationMs,
        throughputEventsPerSec: Number(((Math.min(processed.succeeded, handled) / workerDurationMs) * 1000).toFixed(2)),
      },
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
