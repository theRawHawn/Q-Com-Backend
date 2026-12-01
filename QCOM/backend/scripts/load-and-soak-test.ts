import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { getPool, getPoolStats } from '../src/database/connection.js';
import { metricsService } from '../src/modules/observability/metricsService.js';
import { orderService } from '../src/modules/orders/orderService.js';
import { cancellationService } from '../src/modules/orders/cancellationService.js';
import { deliveryCompletionService } from '../src/modules/delivery/deliveryCompletionService.js';
import { codCashAccountabilityService } from '../src/modules/settlements/codCashAccountabilityService.js';
import { ledgerService } from '../src/modules/ledger/ledgerService.js';
import { paymentReconciliationService } from '../src/modules/reconciliation/paymentReconciliationService.js';
import { outboxService } from '../src/modules/outbox/outboxService.js';

export type LoadTestMode = 'baseline' | 'burst' | 'soak' | 'financial' | 'all';

export interface HttpWorkloadMetrics {
  requests: number;
  concurrency: number;
  durationMs: number;
  requestsPerSec: number;
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  http2xx: number;
  http4xx: number;
  http429RateLimited: number;
  http5xx: number;
  timeouts: number;
}

export interface SoakWindowSample {
  windowIndex: number;
  elapsedMs: number;
  requests: number;
  p95Ms: number;
  http5xx: number;
  rssMb: number;
  heapUsedMb: number;
  poolTotalCount: number;
  poolIdleCount: number;
  poolWaitingCount: number;
  outboxPendingCount: number;
}

export interface SoakTestResult {
  durationMs: number;
  totalRequests: number;
  http5xx: number;
  rssStartMb: number;
  rssEndMb: number;
  rssDeltaMb: number;
  heapStartMb: number;
  heapEndMb: number;
  heapDeltaMb: number;
  firstWindowP95Ms: number;
  lastWindowP95Ms: number;
  leakDetected: boolean;
  poolExhaustionDetected: boolean;
  windows: SoakWindowSample[];
}

export interface FinancialWorkloadResult {
  codOrdersProcessed: number;
  codCollectionsRecorded: number;
  codRemittancesCleared: number;
  cancelledOrdersRolledBack: number;
  glBalancedAfterWorkload: boolean;
  glTrialBalanceDiff: number;
  reconciliationDiscrepanciesCreated: number;
}

export interface StagingLoadAndSoakReport {
  environmentScope: 'CI_OR_LOCAL_ISOLATED_PG16_REDIS7' | 'EXTERNAL_CLOUD_STAGING';
  targetBaseUrl: string;
  executedAt: string;
  baseline?: HttpWorkloadMetrics;
  burst?: HttpWorkloadMetrics;
  soak?: SoakTestResult;
  financial?: FinancialWorkloadResult;
  dbPoolEndState: ReturnType<typeof getPoolStats>;
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function runHttpBatch(params: {
  baseUrl: string;
  endpoints: string[];
  totalRequests: number;
  concurrency: number;
  timeoutMs?: number;
}): Promise<HttpWorkloadMetrics> {
  const latencies: number[] = [];
  let http2xx = 0;
  let http4xx = 0;
  let http429RateLimited = 0;
  let http5xx = 0;
  let timeouts = 0;
  let cursor = 0;
  const startMs = Date.now();

  const workers = Array.from({ length: Math.max(1, params.concurrency) }, async () => {
    while (cursor < params.totalRequests) {
      const idx = cursor++;
      const endpoint = params.endpoints[idx % params.endpoints.length];
      const reqStart = performance.now();
      try {
        const res = await fetch(`${params.baseUrl}${endpoint}`, {
          signal: AbortSignal.timeout(params.timeoutMs ?? 5000),
        });
        latencies.push(performance.now() - reqStart);
        if (res.status >= 200 && res.status < 300) http2xx++;
        else if (res.status === 429) {
          http4xx++;
          http429RateLimited++;
        } else if (res.status >= 400 && res.status < 500) {
          http4xx++;
        } else if (res.status >= 500) {
          http5xx++;
        }
        await res.arrayBuffer();
      } catch (err: any) {
        latencies.push(performance.now() - reqStart);
        if (err?.name === 'TimeoutError') timeouts++;
        http5xx++;
      }
    }
  });

  await Promise.all(workers);
  const durationMs = Math.max(1, Date.now() - startMs);
  const sorted = [...latencies].sort((a, b) => a - b);

  return {
    requests: params.totalRequests,
    concurrency: params.concurrency,
    durationMs,
    requestsPerSec: Number(((params.totalRequests / durationMs) * 1000).toFixed(2)),
    latencyMs: {
      p50: pct(sorted, 50),
      p95: pct(sorted, 95),
      p99: pct(sorted, 99),
      max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
    },
    http2xx,
    http4xx,
    http429RateLimited,
    http5xx,
    timeouts,
  };
}

async function runSoakWorkload(params: {
  baseUrl: string;
  durationMs: number;
  concurrency: number;
  pool: pg.Pool | null;
}): Promise<SoakTestResult> {
  const startMs = Date.now();
  const windowDurationMs = Math.max(600, Math.floor(params.durationMs / 4));
  const windows: SoakWindowSample[] = [];
  const rssStartMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const heapStartMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));

  let totalRequests = 0;
  let total5xx = 0;
  let poolExhaustionDetected = false;

  for (let w = 0; w < 4; w++) {
    const windowLatencies: number[] = [];
    let windowReq = 0;
    let window5xx = 0;
    const windowEnd = Date.now() + windowDurationMs;

    const workers = Array.from({ length: Math.max(1, params.concurrency) }, async (_, workerIdx) => {
      while (Date.now() < windowEnd) {
        const endpoint = (windowReq + workerIdx) % 4 === 0 ? '/ready' : '/api/catalog/products';
        const reqStart = performance.now();
        try {
          const res = await fetch(`${params.baseUrl}${endpoint}`, {
            signal: AbortSignal.timeout(5000),
          });
          windowLatencies.push(performance.now() - reqStart);
          if (res.status >= 500) window5xx++;
          await res.arrayBuffer();
        } catch {
          windowLatencies.push(performance.now() - reqStart);
          window5xx++;
        }
        windowReq++;
      }
    });

    await Promise.all(workers);

    let outboxPendingCount = 0;
    if (params.pool) {
      try {
        const counts = await outboxService.getQueueCounts();
        outboxPendingCount = counts.pending;
      } catch {
        outboxPendingCount = 0;
      }
    }

    const sorted = [...windowLatencies].sort((a, b) => a - b);
    const poolStats = getPoolStats();
    if (poolStats.waitingCount > poolStats.maxPoolSize) {
      poolExhaustionDetected = true;
    }

    const mem = process.memoryUsage();
    windows.push({
      windowIndex: w + 1,
      elapsedMs: Date.now() - startMs,
      requests: windowReq,
      p95Ms: pct(sorted, 95),
      http5xx: window5xx,
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      poolTotalCount: poolStats.totalCount,
      poolIdleCount: poolStats.idleCount,
      poolWaitingCount: poolStats.waitingCount,
      outboxPendingCount,
    });

    totalRequests += windowReq;
    total5xx += window5xx;
  }

  const rssEndMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const heapEndMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
  const rssDeltaMb = Number((rssEndMb - rssStartMb).toFixed(2));
  const heapDeltaMb = Number((heapEndMb - heapStartMb).toFixed(2));

  const firstWindowP95Ms = windows[0]?.p95Ms ?? 0;
  const lastWindowP95Ms = windows[windows.length - 1]?.p95Ms ?? 0;
  const leakDetected = heapDeltaMb > 120 || rssDeltaMb > 200;

  return {
    durationMs: Date.now() - startMs,
    totalRequests,
    http5xx: total5xx,
    rssStartMb,
    rssEndMb,
    rssDeltaMb,
    heapStartMb,
    heapEndMb,
    heapDeltaMb,
    firstWindowP95Ms,
    lastWindowP95Ms,
    leakDetected,
    poolExhaustionDetected,
    windows,
  };
}

async function runSyntheticFinancialWorkload(pool: pg.Pool, cycles: number): Promise<FinancialWorkloadResult> {
  const merchRow = (
    await pool.query(`SELECT id, latitude, longitude FROM merchants WHERE merchant_code = 'MERCH-BLR-01' LIMIT 1`)
  ).rows[0];
  if (!merchRow) {
    throw new Error('Synthetic financial workload requires seeded MERCH-BLR-01.');
  }
  const prodRow = (
    await pool.query(
      `SELECT p.id FROM products p JOIN store_inventory si ON si.product_id = p.id
       WHERE si.merchant_id = $1 AND si.is_available = TRUE LIMIT 1`,
      [merchRow.id]
    )
  ).rows[0];
  const custRow = (await pool.query(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)).rows[0];

  await pool.query(
    `UPDATE store_inventory SET stock_count = GREATEST(stock_count, 1000) WHERE merchant_id = $1 AND product_id = $2`,
    [merchRow.id, prodRow.id]
  );

  // Create isolated synthetic actors for two-person SoD COD remittance verification
  const riderUserId = crypto.randomUUID();
  const receiverUserId = crypto.randomUUID();
  const verifierUserId = crypto.randomUUID();
  const riderId = crypto.randomUUID();
  const randSuffix = crypto.randomBytes(4).toString('hex');

  await pool.query(
    `INSERT INTO users (id, phone, name, is_phone_verified)
     VALUES
       ($1, $4, 'Load Rider', TRUE),
       ($2, $5, 'Load Receiver', TRUE),
       ($3, $6, 'Load Verifier', TRUE)`,
    [
      riderUserId,
      receiverUserId,
      verifierUserId,
      `+918801${Math.floor(100000 + Math.random() * 899999)}`,
      `+918802${Math.floor(100000 + Math.random() * 899999)}`,
      `+918803${Math.floor(100000 + Math.random() * 899999)}`,
    ]
  );
  await pool.query(
    `INSERT INTO riders (id, user_id, rider_code, name, phone, status, vehicle_type, payload_capacity_kg, floating_cash_balance, floating_cash_limit)
     VALUES ($1, $2, $3, 'Load Test Rider', $4, 'IDLE_AT_HUB', 'ev_scooter', 25, 0.00, 100000.00)`,
    [riderId, riderUserId, `LOAD-${randSuffix}`, `+918804${Math.floor(100000 + Math.random() * 899999)}`]
  );

  let codOrdersProcessed = 0;
  let codCollectionsRecorded = 0;
  let codRemittancesCleared = 0;
  let cancelledOrdersRolledBack = 0;
  let reconDiscrepancies = 0;

  for (let i = 0; i < cycles; i++) {
    // 1. Place COD order -> OTP complete delivery -> verify COD remittance -> reconcile
    const codOrder = await orderService.createOrder({
      userId: custRow.id,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Pay on Delivery',
      jobSite: {
        address: `Synthetic COD Load Site ${i}`,
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
      idempotencyKey: `load_cod_${randSuffix}_${i}`,
    });
    codOrdersProcessed++;

    const otp = (await pool.query(`SELECT delivery_otp FROM orders WHERE id = $1`, [codOrder.order.id])).rows[0]
      .delivery_otp as string;
    const tripId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO delivery_trips (id, order_id, trip_type, rider_id, status, base_fare, distance_fare, surge_fare, total_rider_payout, cod_due_amount, accepted_at, picked_up_at)
       VALUES ($1, $2, 'FORWARD', $3, 'PICKED_UP', 30, 15, 0, 45, $4, NOW(), NOW())`,
      [tripId, codOrder.order.id, riderId, codOrder.order.totalAmount]
    );

    await deliveryCompletionService.completeDeliveryWithOtp({
      taskId: tripId,
      otp,
      actor: { riderId, isDispatchAdmin: false, actorUserId: riderUserId },
    });
    codCollectionsRecorded++;

    const rem = await codCashAccountabilityService.submitRemittance({
      riderId,
      amount: Number(codOrder.order.totalAmount),
      method: 'CASH_HUB',
      orderIds: [codOrder.order.id],
      idempotencyKey: `load_rem_${randSuffix}_${i}`,
      submittedByUserId: riderUserId,
    });
    await codCashAccountabilityService.acknowledgeReceipt({
      remittanceId: rem.remittanceId,
      receiverUserId,
      receivedAmount: Number(codOrder.order.totalAmount),
    });
    await codCashAccountabilityService.verifyRemittance({
      remittanceId: rem.remittanceId,
      verifierUserId,
      verifiedAmount: Number(codOrder.order.totalAmount),
    });
    codRemittancesCleared++;

    const reconRes = await paymentReconciliationService.runReconciliation({
      orderId: codOrder.order.id,
      triggeredBy: `load_fin_${i}`,
    });
    reconDiscrepancies += reconRes.discrepanciesFound;

    // 2. Place unpaid online order -> cancel -> release reserved inventory cleanly
    const cancelOrd = await orderService.createOrder({
      userId: custRow.id,
      merchantId: merchRow.id,
      items: [{ productId: prodRow.id, quantity: 1 }],
      placeOfSupplyStateCode: '29',
      paymentMethod: 'Instant UPI',
      jobSite: {
        address: `Synthetic Cancel Site ${i}`,
        latitude: Number(merchRow.latitude) + 0.01,
        longitude: Number(merchRow.longitude) + 0.01,
      },
      idempotencyKey: `load_cancel_${randSuffix}_${i}`,
    });
    await cancellationService.cancelByCustomer({
      orderId: cancelOrd.order.id,
      userId: custRow.id,
      reason: 'Synthetic load test cancellation',
      idempotencyKey: `load_cancel_act_${randSuffix}_${i}`,
    });
    cancelledOrdersRolledBack++;
  }

  const tb = await ledgerService.getTrialBalance();

  return {
    codOrdersProcessed,
    codCollectionsRecorded,
    codRemittancesCleared,
    cancelledOrdersRolledBack,
    glBalancedAfterWorkload: tb.isBalanced,
    glTrialBalanceDiff: tb.difference,
    reconciliationDiscrepanciesCreated: reconDiscrepancies,
  };
}

export async function runStagingLoadAndSoakSuite(options: {
  modes?: LoadTestMode[];
  embedded?: boolean;
  targetBaseUrl?: string;
  poolOverride?: pg.Pool;
  baselineRequests?: number;
  baselineConcurrency?: number;
  burstRequests?: number;
  burstConcurrency?: number;
  soakDurationMs?: number;
  soakConcurrency?: number;
  financialCycles?: number;
}): Promise<StagingLoadAndSoakReport> {
  const modes = new Set<LoadTestMode>(options.modes && options.modes.length > 0 ? options.modes : ['all']);
  const includeAll = modes.has('all');

  let server: http.Server | null = null;
  let baseUrl = options.targetBaseUrl || '';
  const isEmbedded = options.embedded || !baseUrl;

  if (isEmbedded) {
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  const parsedTarget = new URL(baseUrl);
  const isLocalTarget =
    isEmbedded ||
    parsedTarget.hostname === '127.0.0.1' ||
    parsedTarget.hostname === 'localhost' ||
    parsedTarget.hostname === '::1';

  const pool = options.poolOverride ?? (isLocalTarget ? getPool() : null);

  try {
    const report: StagingLoadAndSoakReport = {
      environmentScope: isLocalTarget ? 'CI_OR_LOCAL_ISOLATED_PG16_REDIS7' : 'EXTERNAL_CLOUD_STAGING',
      targetBaseUrl: baseUrl,
      executedAt: new Date().toISOString(),
      dbPoolEndState: getPoolStats(),
    };

    if (includeAll || modes.has('baseline')) {
      report.baseline = await runHttpBatch({
        baseUrl,
        endpoints: ['/ready', '/api/catalog/products', '/health/live'],
        totalRequests: options.baselineRequests ?? 150,
        concurrency: options.baselineConcurrency ?? 15,
      });
    }

    if (includeAll || modes.has('burst')) {
      report.burst = await runHttpBatch({
        baseUrl,
        endpoints: ['/api/catalog/products', '/ready'],
        totalRequests: options.burstRequests ?? 180,
        concurrency: options.burstConcurrency ?? 45,
      });
    }

    if (includeAll || modes.has('soak')) {
      report.soak = await runSoakWorkload({
        baseUrl,
        durationMs: options.soakDurationMs ?? 3200,
        concurrency: options.soakConcurrency ?? 12,
        pool,
      });
    }

    if ((includeAll || modes.has('financial')) && pool) {
      report.financial = await runSyntheticFinancialWorkload(pool, options.financialCycles ?? 3);
    }

    report.dbPoolEndState = getPoolStats();
    metricsService.resetForTest();
    return report;
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const args = process.argv.slice(2);
  const embedded = args.includes('--embedded') || !process.env.TARGET_BASE_URL;
  const modeArg = args.find((a) => a.startsWith('--mode='))?.split('=')[1] || 'all';
  const durationSecArg = Number(args.find((a) => a.startsWith('--duration-sec='))?.split('=')[1] || '0');
  const modes = modeArg.split(',').map((m) => m.trim()) as LoadTestMode[];

  runStagingLoadAndSoakSuite({
    embedded,
    targetBaseUrl: process.env.TARGET_BASE_URL,
    modes,
    soakDurationMs: durationSecArg > 0 ? durationSecArg * 1000 : undefined,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if ((report.baseline?.http5xx ?? 0) > 0 || (report.burst?.http5xx ?? 0) > 0 || (report.soak?.http5xx ?? 0) > 0) {
        process.exit(1);
      }
      if (report.soak?.leakDetected || report.soak?.poolExhaustionDetected) {
        process.exit(1);
      }
      if (report.financial && (!report.financial.glBalancedAfterWorkload || report.financial.reconciliationDiscrepanciesCreated > 0)) {
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('[LoadAndSoak Failed]', err?.message || err);
      process.exit(1);
    });
}
