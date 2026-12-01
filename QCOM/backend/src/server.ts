import { createApp } from './app.js';
import { env, sanitizeConnectionString } from './config/env.js';
import { closePool, checkDatabaseHealth } from './database/connection.js';
import { closeRedis, checkRedisHealth } from './database/redis.js';
import { realtimeGateway } from './modules/realtime/websocketServer.js';
import { outboxService, registerCoreOutboxConsumers } from './modules/outbox/outboxService.js';
import { notificationService } from './modules/notifications/notificationService.js';
import { inventoryService } from './modules/inventory/inventoryService.js';
import { bloomFilterService } from './modules/resilience/bloomFilterService.js';
import { bloomSyncBus } from './modules/resilience/bloomSyncBus.js';
import { RESILIENCE_CONFIG } from './modules/resilience/resilienceConfig.js';
import { financialRecoveryWorker } from './modules/recovery/financialRecoveryWorker.js';
import { metricsService } from './modules/observability/metricsService.js';

const app = createApp();

let rebuildIntervalTimer: NodeJS.Timeout | null = null;
let inventoryReaperTimer: NodeJS.Timeout | null = null;

const server = app.listen(env.PORT, async () => {
  const stage = env.DEPLOYMENT_STAGE || env.NODE_ENV;
  console.log(`[QCOM Backend] Server started on port ${env.PORT} (NODE_ENV: ${env.NODE_ENV}, STAGE: ${stage})`);
  console.log(`[QCOM Backend] Database Target: ${sanitizeConnectionString(env.DATABASE_POOL_URL || env.DATABASE_URL)}`);
  const requestTimeoutMs = env.HTTP_REQUEST_TIMEOUT_MS ?? 30000;
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = Math.min(60000, requestTimeoutMs + 5000);
  server.keepAliveTimeout = 65000;

  // Attach WebSocket gateway to HTTP server
  realtimeGateway.setupWebSocketServer(server);
  realtimeGateway.attachRedisBackplane();
  console.log('[QCOM Backend] Realtime WebSocket gateway and Redis Pub/Sub backplane attached.');

  // Register core outbox consumers before starting the relayer
  registerCoreOutboxConsumers({
    onOrderCreated: async (payload) => {
      try {
        if (payload?.userId) {
          await notificationService.sendNotification({
            userId: payload.userId,
            notificationType: 'TRANSACTIONAL',
            title: 'Order Confirmed',
            body: `Your order #${payload.orderNumber || payload.orderId} has been confirmed.`,
            dedupeKey: `notif_order_confirmed_${payload.orderId}`,
            data: { orderId: payload.orderId },
          });
        }
        realtimeGateway.broadcastToRoom(`order:${payload?.orderId}`, {
          type: 'event',
          eventType: 'ORDER_STATUS_CHANGED',
          payload: { orderId: payload?.orderId, status: 'CONFIRMED' },
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        console.warn('[Outbox OrderCreated Consumer Warning]', err.message);
      }
    },
    onRefundInitiated: async (payload) => {
      try {
        realtimeGateway.broadcastToRoom(`order:${payload?.orderId}`, {
          type: 'event',
          eventType: 'REFUND_PROCESSING',
          payload: {
            orderId: payload?.orderId,
            refundNumber: payload?.refundNumber,
            amount: payload?.amount,
          },
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        console.warn('[Outbox RefundInitiated Consumer Warning]', err.message);
      }
    },
    onDispatchAssigned: async (payload) => {
      try {
        if (payload?.riderId) {
          realtimeGateway.broadcastToRoom(`rider:${payload.riderId}`, {
            type: 'event',
            eventType: 'NEW_DISPATCH_OFFER',
            payload: {
              assignmentId: payload.assignmentId,
              orderId: payload.orderId,
            },
            timestamp: new Date().toISOString(),
          });
        }
        realtimeGateway.broadcastToRoom(`order:${payload?.orderId}`, {
          type: 'event',
          eventType: 'RIDER_ASSIGNED',
          payload: {
            orderId: payload?.orderId,
            riderId: payload?.riderId,
          },
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        console.warn('[Outbox DispatchAssigned Consumer Warning]', err.message);
      }
    },
  });

  // Start background outbox polling relayer
  if (env.NODE_ENV !== 'test') {
    outboxService.startOutboxRelayer(1000);
  }

  // Start inventory reservation expiry reaper
  if (env.NODE_ENV !== 'test') {
    metricsService.registerWorker('inventory_reaper', 120000);
    inventoryReaperTimer = setInterval(async () => {
      metricsService.recordWorkerHeartbeat('inventory_reaper');
      try {
        await inventoryService.reapExpiredReservations(50);
      } catch (err: any) {
        metricsService.recordWorkerFailure();
        console.warn('[Inventory Reaper Error]', err.message);
      }
    }, 30000);
    inventoryReaperTimer.unref();
    console.log('[QCOM Backend] Inventory reservation expiry reaper worker active.');
  }

  // Start financial recovery worker for stale PROCESSING operations (Sprint 10.1C)
  if (env.NODE_ENV !== 'test') {
    financialRecoveryWorker.start();
    console.log('[QCOM Backend] Financial recovery worker registered and active.');
  }

  // Perform initial readiness probe check on startup
  const dbHealth = await checkDatabaseHealth();
  if (dbHealth.alive) {
    console.log(`[QCOM Backend] Authoritative Database Connected (Latency: ${dbHealth.latencyMs}ms)`);
  } else {
    console.warn(`[QCOM Backend] Warning: Initial Database connectivity check failed (${dbHealth.error})`);
  }

  const cacheHealth = await checkRedisHealth();
  console.log(`[QCOM Backend] Ephemeral Cache Mode: ${cacheHealth.mode} (Latency: ${cacheHealth.latencyMs}ms)`);

  // Initialize Bloom Filters for PostgreSQL overload protection
  await bloomFilterService.initializeFromDatabase();
  console.log('[QCOM Backend] Bloom Filter database overload protection initialized.');

  // Attach Redis subscriber for multi-instance Bloom synchronization (F-9.1-01 remediation)
  bloomSyncBus.attachRedisSubscriber();
  console.log('[QCOM Backend] Redis Pub/Sub subscriber attached for multi-instance synchronization.');

  // Start periodic 24-hour Bloom filter rebuild timer (F-9.1-03 remediation)
  rebuildIntervalTimer = setInterval(async () => {
    try {
      console.log('[QCOM Backend] Executing periodic 24-hour Bloom filter rebuild...');
      await bloomFilterService.initializeFromDatabase();
      console.log('[QCOM Backend] Periodic 24-hour Bloom filter rebuild completed.');
    } catch (err: any) {
      console.warn('[QCOM Backend] Periodic Bloom filter rebuild failed (active filter preserved):', err.message);
    }
  }, RESILIENCE_CONFIG.BLOOM.AUTO_REBUILD_INTERVAL_MS);
  rebuildIntervalTimer.unref();
});

// Ordered graceful shutdown: drain readiness -> close HTTP ingress -> await active workers -> close WS/Redis -> drain PG pools
let isShuttingDown = false;

async function handleShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  metricsService.setShuttingDown(true);
  console.log(`[QCOM Backend] Received ${signal}. Starting ordered graceful shutdown...`);

  if (rebuildIntervalTimer) {
    clearInterval(rebuildIntervalTimer);
    rebuildIntervalTimer = null;
  }
  if (inventoryReaperTimer) {
    clearInterval(inventoryReaperTimer);
    inventoryReaperTimer = null;
  }
  metricsService.unregisterWorker('inventory_reaper');

  const forceTimer = setTimeout(() => {
    console.error('[QCOM Backend] Graceful shutdown timeout exceeded. Forcing process exit.');
    process.exit(1);
  }, env.SHUTDOWN_DRAIN_TIMEOUT_MS ?? 10000);
  forceTimer.unref();

  try {
    await new Promise<void>((resolve) => {
      server.close((err) => {
        if (err) console.warn('[QCOM Backend] HTTP server close note:', err.message);
        resolve();
      });
    });
    console.log('[QCOM Backend] HTTP server stopped accepting connections.');

    await financialRecoveryWorker.stop();
    await outboxService.stopOutboxRelayer();
    console.log('[QCOM Backend] Active recovery worker and outbox relayer drained.');

    realtimeGateway.close();
    await bloomSyncBus.detachRedisSubscriber();
    console.log('[QCOM Backend] WebSocket gateway and Redis subscribers closed.');

    await closePool();
    console.log('[QCOM Backend] PostgreSQL connection pools drained.');

    await closeRedis();
    console.log('[QCOM Backend] Ephemeral Cache connection closed.');

    clearTimeout(forceTimer);
    process.exit(0);
  } catch (err: any) {
    console.error('[QCOM Backend] Error during shutdown:', err.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
