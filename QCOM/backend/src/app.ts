import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { checkDatabaseHealth, getPool } from './database/connection.js';
import { checkRedisHealth } from './database/redis.js';
import { metricsService } from './modules/observability/metricsService.js';
import {
  requestIdMiddleware,
  securityHeadersMiddleware,
  sanitizationMiddleware,
  requestLoggerMiddleware,
  generalRateLimiter,
  paymentWebhookRateLimiter,
  notFoundHandler,
  errorHandler,
} from './middleware/index.js';
import { catalogSearchRateLimiter } from './middleware/rateLimiter.js';
import { authRouter, adminAuthRouter } from './routes/authRoutes.js';
import { rbacRouter } from './routes/rbacRoutes.js';
import { resourceRouter } from './routes/resourceDemoRoutes.js';
import { pricingRouter } from './routes/pricingRoutes.js';
import { cartRouter } from './routes/cartRoutes.js';
import { customerRouter } from './routes/customerRoutes.js';
import { orderRouter } from './routes/orderRoutes.js';
import { paymentRouter, handleWebhookRequest } from './routes/paymentRoutes.js';
import { invoiceRouter } from './routes/invoiceRoutes.js';
import { settlementRouter } from './routes/settlementRoutes.js';
import { routingRouter } from './routes/routingRoutes.js';
import { deliveryRouter } from './routes/deliveryRoutes.js';
import { dispatchRouter } from './routes/dispatchRoutes.js';
import { aiRouter } from './routes/aiRoutes.js';
import { notificationRouter } from './routes/notificationRoutes.js';
import { adminCampaignRouter } from './routes/adminCampaignRoutes.js';
import { returnRouter } from './routes/returnRoutes.js';
import { refundRouter } from './routes/refundRoutes.js';
import { adminCompatibilityRouter } from './routes/adminCompatibilityRoutes.js';
import { partnerCompatibilityRouter, tasksCompatibilityRouter } from './routes/partnerCompatibilityRoutes.js';
import { serviceabilityRouter, geoAdminRouter } from './routes/geoRoutes.js';

export function createApp(): Express {
  const app = express();

  // Trust forwarded client addresses only from explicitly configured proxy networks.
  const trustedProxyCidrs = env.TRUST_PROXY_CIDRS.split(',')
    .map((cidr) => cidr.trim())
    .filter(Boolean);
  app.set('trust proxy', trustedProxyCidrs);

  // 2. Request ID & Security Headers
  app.use(requestIdMiddleware);
  app.use(securityHeadersMiddleware);

  // 3. CORS configuration
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS === '*'
    ? '*'
    : env.CORS_ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean);

  app.use(cors({
    origin: allowedOrigins,
    credentials: allowedOrigins !== '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Request-Id',
      'x-admin-session-token',
      'x-razorpay-signature',
      'x-razorpay-event-id',
      'x-signature',
    ],
  }));

  // Log admission rejections and enforce the IP guard before parsing request bodies.
  app.use(requestLoggerMiddleware);
  app.use(generalRateLimiter);

  // Request Body Parsing with strict limits & rawBody retention for webhook HMAC signature validation
  app.use(express.json({
    limit: '2mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }));
  app.use(express.urlencoded({
    extended: true,
    limit: '2mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }));

  // Input Sanitization
  app.use(sanitizationMiddleware);

  // 6. Base Health Check (Process Liveness Probe)
  app.get(['/health', '/health/live'], (req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      status: 'OK',
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      service: 'qcom-backend',
      version: '1.0.0',
    });
  });

  // 7. Authoritative Readiness Probe (Checks Shutdown Drain State, PostgreSQL & Cache Connectivity)
  app.get(['/ready', '/health/ready'], async (_req: Request, res: Response) => {
    if (metricsService.isShuttingDown()) {
      res.status(503).json({
        success: false,
        status: 'DRAINING',
        database: { status: 'DRAINING' },
        cache: { status: 'DRAINING' },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const dbHealth = await checkDatabaseHealth();
    const cacheHealth = await checkRedisHealth();
    const isProd = env.NODE_ENV === 'production' || process.env.NODE_ENV === 'production';

    const activePaymentMode = process.env.PAYMENT_MODE || env.PAYMENT_MODE;
    const isCodOnlyMode = (process.env.COD_ONLY_MODE ?? String(env.COD_ONLY_MODE)) === 'true';
    const isPaymentConfigured = activePaymentMode !== 'none';
    const paymentStatus = isPaymentConfigured ? 'READY' : 'UNCONFIGURED';
    const paymentProvider = activePaymentMode === 'none'
      ? 'UNSELECTED'
      : (process.env.PAYMENT_PROVIDER || env.PAYMENT_PROVIDER || activePaymentMode);

    if (dbHealth.alive) {
      res.status(200).json({
        success: true,
        status: 'READY',
        database: {
          status: 'UP',
          latencyMs: dbHealth.latencyMs,
        },
        cache: {
          status: cacheHealth.alive ? 'UP' : 'DEGRADED',
          mode: cacheHealth.mode,
          latencyMs: cacheHealth.latencyMs,
          ...(!isProd && cacheHealth.error ? { warning: cacheHealth.error } : {}),
        },
        payments: isProd
          ? {
              status: paymentStatus,
              onlinePaymentsAvailable: isPaymentConfigured,
              codOnlyMode: isCodOnlyMode,
            }
          : {
              status: paymentStatus,
              mode: activePaymentMode,
              provider: paymentProvider,
              onlinePaymentsAvailable: isPaymentConfigured,
              codOnlyMode: isCodOnlyMode,
            },
        timestamp: new Date().toISOString(),
      });
    } else {
      res.status(503).json({
        success: false,
        status: 'NOT_READY',
        database: {
          status: 'DOWN',
          ...(!isProd && dbHealth.error ? { error: dbHealth.error } : {}),
        },
        cache: {
          status: cacheHealth.alive ? 'UP' : 'DOWN',
          mode: cacheHealth.mode,
          latencyMs: cacheHealth.latencyMs,
        },
        payments: isProd
          ? {
              status: paymentStatus,
              onlinePaymentsAvailable: isPaymentConfigured,
              codOnlyMode: isCodOnlyMode,
            }
          : {
              status: paymentStatus,
              mode: activePaymentMode,
              provider: paymentProvider,
              onlinePaymentsAvailable: isPaymentConfigured,
              codOnlyMode: isCodOnlyMode,
            },
        timestamp: new Date().toISOString(),
      });
    }
  });

  // 8. API Router Foundation
  const apiRouter = express.Router();
  apiRouter.get('/', (req: Request, res: Response) => {
    res.json({
      success: true,
      message: 'QCOM Unified Backend API v1 Foundation',
      version: '1.0.0',
      modules: {
        auth: 'Sprint 2 (Active - Centralized Auth, JWT, Sessions & Dynamic RBAC)',
        pricing_tax: 'Sprint 3 (Active - Centralized Pricing Engine, GST, Tax Rules & Snapshots)',
        orders_cas: 'Sprint 4',
        dispatch: 'Sprint 5',
        ledgers_settlements: 'Sprint 6',
        websockets: 'Sprint 7',
      },
    });
  });

  // Sprint 2: Mount Authentication, RBAC, and Resource Routers
  apiRouter.use('/auth', authRouter);
  apiRouter.use('/admin/auth', adminAuthRouter);
  apiRouter.use('/admin/rbac', rbacRouter);
  apiRouter.use('/', resourceRouter);

  // Sprint 3: Mount Centralized Pricing & Tax Engine Routers
  apiRouter.use('/pricing', pricingRouter);
  apiRouter.use('/checkout', pricingRouter);
  apiRouter.use('/cart', cartRouter);

  // Sprint 4: Mount Consolidated Customer & Operations Domain Routers
  apiRouter.use('/profile', customerRouter);
  apiRouter.use('/orders', orderRouter);
  apiRouter.use('/payment', paymentRouter);
  apiRouter.use('/payments', paymentRouter);
  apiRouter.post('/webhooks/razorpay', paymentWebhookRateLimiter, handleWebhookRequest);
  apiRouter.use('/invoices', invoiceRouter);
  apiRouter.use('/settlement', settlementRouter);
  apiRouter.use('/settlements', settlementRouter);
  apiRouter.use('/routing', routingRouter);
  apiRouter.use('/delivery', deliveryRouter);
  apiRouter.use('/dispatch', dispatchRouter);
  apiRouter.use('/ai', aiRouter);
  apiRouter.use('/notifications', notificationRouter);
  apiRouter.use('/admin/notifications', adminCampaignRouter);
  apiRouter.use('/', returnRouter);
  apiRouter.use('/', refundRouter);
  apiRouter.use('/returns', returnRouter);
  apiRouter.use('/refunds', refundRouter);

  // Public storefront catalog read (matches API.md & Customer App; /api/admin/catalog/products remains strictly admin-only)
  apiRouter.get('/catalog/products', catalogSearchRateLimiter, async (_req: Request, res: Response): Promise<void> => {
    try {
      const pool = getPool();
      const pRes = await pool.query('SELECT * FROM products ORDER BY name ASC LIMIT 100');
      res.status(200).json({ success: true, products: pRes.rows });
    } catch {
      res.status(500).json({ success: false, error: 'CATALOG_FETCH_FAILED', message: 'Failed to fetch catalog products.' });
    }
  });

  apiRouter.use('/admin', adminCompatibilityRouter);
  apiRouter.use('/serviceability', serviceabilityRouter);
  apiRouter.use('/geo', geoAdminRouter);
  apiRouter.use('/admin/geo', geoAdminRouter);
  apiRouter.use('/', adminCompatibilityRouter);
  apiRouter.use('/partner', partnerCompatibilityRouter);
  apiRouter.use('/tasks', tasksCompatibilityRouter);
  apiRouter.use('/', aiRouter);

  // Mount on /api/v1 as primary versioned endpoint
  app.use('/api/v1', apiRouter);

  // Compatibility mount on /api for frontend convenience
  app.use('/api', apiRouter);

  // 9. Error Handling
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
