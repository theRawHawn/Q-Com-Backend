import { Request, Response, NextFunction } from 'express';
import { createHash as hash } from 'node:crypto';
import { slidingWindowRateLimit } from '../database/redis.js';
import { metricsService } from '../modules/observability/metricsService.js';

export interface RateLimiterOptions {
  limit: number;
  windowSec: number;
  scope?: string;
  keyGenerator?: (req: Request) => string | Array<{ key: string; limit?: number; windowSec?: number }>;
  errorMessage?: string;
  skipInTest?: boolean;
  failureMode?: 'open' | 'closed';
}

export function createSlidingWindowRateLimiter(
  options: RateLimiterOptions,
  evaluateLimit: typeof slidingWindowRateLimit = slidingWindowRateLimit
) {
  const {
    limit,
    windowSec,
    keyGenerator = (req: Request) => req.ip || req.socket.remoteAddress || '127.0.0.1',
    errorMessage = 'Too many requests. Please slow down and try again later.',
    skipInTest = false,
    failureMode = 'closed',
    scope,
  } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (skipInTest && process.env.NODE_ENV === 'test' && !req.headers['x-test-rate-limit']) {
      return next();
    }

    try {
      const generatedKeys = keyGenerator(req);
      const checks = typeof generatedKeys === 'string'
        ? [{ key: generatedKeys }]
        : generatedKeys;
      const results: Array<{
        limit: number;
        allowed: boolean;
        remaining: number;
        resetSec: number;
      }> = [];
      const limiterScope = scope || `${req.baseUrl}${req.path}`;

      for (const check of checks) {
        const checkLimit = check.limit ?? limit;
        const checkWindowSec = check.windowSec ?? windowSec;
        const result = await evaluateLimit(
          `${limiterScope}:${check.key}`,
          checkLimit,
          checkWindowSec
        );
        results.push({ limit: checkLimit, ...result });
      }

      const blocked = results.find((result) => !result.allowed);
      const remaining = results.length
        ? Math.min(...results.map((result) => result.remaining))
        : limit;
      const resetSec = results.length
        ? Math.max(...results.map((result) => result.resetSec))
        : windowSec;
      res.setHeader('X-RateLimit-Limit', (blocked?.limit ?? limit).toString());
      res.setHeader('X-RateLimit-Remaining', (blocked?.remaining ?? remaining).toString());
      res.setHeader('X-RateLimit-Reset', (blocked?.resetSec ?? resetSec).toString());

      if (blocked) {
        metricsService.recordRateLimitRejection(false);
        res.setHeader('Retry-After', blocked.resetSec.toString());
        res.status(429).json({
          success: false,
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: errorMessage,
            retryAfterSeconds: blocked.resetSec,
            requestId: req.requestId || 'req_unknown',
          },
        });
        return;
      }

      next();
    } catch (err: any) {
      metricsService.recordRateLimitRejection(true);
      console.error('[RateLimiter Error] Distributed rate-limit evaluation failed.');
      if (failureMode === 'open') {
        res.setHeader('X-RateLimit-Status', 'unavailable');
        next();
        return;
      }

      res.setHeader('Retry-After', '3');
      res.status(503).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_UNAVAILABLE',
          message: 'Request admission is temporarily unavailable. Please retry shortly.',
          retryAfterSeconds: 3,
          requestId: req.requestId || 'req_unknown',
        },
      });
    }
  };
}

// General API Rate Limiter: 120 req / minute per IP
export const generalRateLimiter = createSlidingWindowRateLimiter({
  limit: 120,
  windowSec: 60,
  errorMessage: 'Rate limit exceeded. Maximum 120 requests per minute allowed.',
  failureMode: 'open',
  skipInTest: true,
});

// Sensitive OTP Rate Limiter: 5 OTP attempts per 10 minutes per IP/phone
export const otpRateLimiter = createSlidingWindowRateLimiter({
  limit: 5,
  windowSec: 600,
  keyGenerator: (req: Request) => {
    const phone = typeof req.body?.phone === 'string'
      ? req.body.phone
      : typeof req.query?.phone === 'string'
        ? req.query.phone
        : undefined;
    const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
    return [
      ...(phone?.trim() ? [{ key: `phone:${createHash(phone.trim())}` }] : []),
      { key: `ip:${ip}`, limit: 30 },
    ];
  },
  scope: 'auth:otp-request',
  errorMessage: 'Too many OTP requests. Please wait 10 minutes before requesting again.',
  skipInTest: true,
});

// Auth endpoint rate limiter: 30 attempts per minute per identity/IP
export const authRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => {
    const ident = typeof req.body?.phone === 'string'
      ? req.body.phone
      : typeof req.body?.employeeCode === 'string'
        ? req.body.employeeCode
        : typeof req.query?.phone === 'string'
          ? req.query.phone
          : undefined;
    const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
    return [
      ...(ident?.trim() ? [{ key: `identity:${createHash(ident.trim())}` }] : []),
      { key: `ip:${ip}`, limit: 120 },
    ];
  },
  scope: 'auth',
  errorMessage: 'Authentication rate limit reached. Please wait before retrying.',
  skipInTest: true,
});

// Checkout and payment admission are scoped per authenticated actor and source IP.
export const checkoutRateLimiter = createSlidingWindowRateLimiter({
  limit: 10,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'checkout:create',
  errorMessage: 'Order rate limit reached. Please wait before attempting new orders.',
  skipInTest: true,
});

export const paymentInitiationRateLimiter = createSlidingWindowRateLimiter({
  limit: 10,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'payment:initiation',
  errorMessage: 'Payment initiation rate limit reached. Please wait before retrying.',
  skipInTest: true,
});

export const paymentWebhookRateLimiter = createSlidingWindowRateLimiter({
  limit: 120,
  windowSec: 60,
  scope: 'payment:webhook',
  errorMessage: 'Payment webhook rate limit reached. Please retry after the indicated delay.',
  skipInTest: true,
});

export const dispatchActionRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'dispatch:action',
  errorMessage: 'Dispatch action rate limit reached. Please retry after the indicated delay.',
  skipInTest: true,
});

export const inventoryMutationRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'inventory:mutation',
  errorMessage: 'Inventory update rate limit reached. Please retry after the indicated delay.',
  skipInTest: true,
});

// Customer: Product search and catalog listing requests (60 req / min, failureMode: 'open')
export const catalogSearchRateLimiter = createSlidingWindowRateLimiter({
  limit: 60,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'catalog:search',
  errorMessage: 'Catalog search rate limit exceeded. Please slow down and try again shortly.',
  failureMode: 'open',
  skipInTest: true,
});

// Customer: Cart operations (60 req / min, failureMode: 'open')
export const cartRateLimiter = createSlidingWindowRateLimiter({
  limit: 60,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'cart:operation',
  errorMessage: 'Cart operations rate limit exceeded. Please wait a moment before modifying your cart.',
  failureMode: 'open',
  skipInTest: true,
});

// Seller: Product creation, inventory updates, order acceptance/rejection (45 req / min, failureMode: 'closed')
export const sellerActionRateLimiter = createSlidingWindowRateLimiter({
  limit: 45,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `seller:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 90 },
  ],
  scope: 'seller:action',
  errorMessage: 'Seller action rate limit reached. Please wait before retrying.',
  failureMode: 'closed',
  skipInTest: true,
});

// Delivery: Telemetry, location updates, task acceptance (60 req / min, failureMode: 'open')
export const riderTelemetryRateLimiter = createSlidingWindowRateLimiter({
  limit: 60,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `rider:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'rider:telemetry',
  errorMessage: 'Rider telemetry update rate limit reached. Please throttle updates.',
  failureMode: 'open',
  skipInTest: true,
});

// Admin: Sensitive administrative, payout, refund and config operations (30 req / min, failureMode: 'closed')
export const adminSensitiveRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `admin:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 60 },
  ],
  scope: 'admin:sensitive',
  errorMessage: 'Administrative operation rate limit reached. Please wait before executing further administrative actions.',
  failureMode: 'closed',
  skipInTest: true,
});

// Rider COD Remittance: Prevent burst duplicate remittance spam while allowing normal hub/UPI retries
export const codRemittanceRateLimiter = createSlidingWindowRateLimiter({
  limit: 15,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.riderId ? [{ key: `rider:${req.auth.riderId}` }] : req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 60 },
  ],
  scope: 'cod:remittance',
  errorMessage: 'Too many COD remittance requests. Please wait before retrying.',
  failureMode: 'closed',
  skipInTest: true,
});

// Pricing & Checkout Quote Computation (60 req / min, failureMode: 'open')
export const pricingQuoteRateLimiter = createSlidingWindowRateLimiter({
  limit: 60,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'pricing:quote',
  errorMessage: 'Pricing calculation rate limit exceeded. Please wait before retrying.',
  failureMode: 'open',
  skipInTest: true,
});

// Coupon Code Validation Brute-Force Protection (20 req / min, failureMode: 'closed')
export const couponValidationRateLimiter = createSlidingWindowRateLimiter({
  limit: 20,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 40 },
  ],
  scope: 'pricing:coupon_validate',
  errorMessage: 'Too many coupon validation attempts. Please wait before trying again.',
  failureMode: 'closed',
  skipInTest: true,
});

// Return Request, Review, Receipt & QC Actions (30 req / min, failureMode: 'closed')
export const returnActionRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 60 },
  ],
  scope: 'return:action',
  errorMessage: 'Return operation rate limit reached. Please wait before retrying.',
  failureMode: 'closed',
  skipInTest: true,
});

// Customer: Geographic Serviceability Check (60 req / min, fail-open)
export const serviceabilityCheckRateLimiter = createSlidingWindowRateLimiter({
  limit: 60,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `user:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 120 },
  ],
  scope: 'geo:serviceability_check',
  errorMessage: 'Too many serviceability check requests. Please slow down and try again shortly.',
  failureMode: 'open',
  skipInTest: true,
});

// Admin: Geographic Hierarchy & Polygon Boundary Mutations (30 req / min, fail-closed)
export const geoAdminMutationRateLimiter = createSlidingWindowRateLimiter({
  limit: 30,
  windowSec: 60,
  keyGenerator: (req: Request) => [
    ...(req.auth?.userId ? [{ key: `admin:${req.auth.userId}` }] : []),
    { key: `ip:${req.ip || req.socket.remoteAddress || '127.0.0.1'}`, limit: 60 },
  ],
  scope: 'geo:admin_mutation',
  errorMessage: 'Geographic administration rate limit reached. Please wait before retrying.',
  failureMode: 'closed',
  skipInTest: true,
});

function createHash(value: string): string {
  return hash('sha256').update(value).digest('hex');
}
