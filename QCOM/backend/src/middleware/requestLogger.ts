import { Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';
import { metricsService } from '../modules/observability/metricsService.js';

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'otp',
  'password',
  'pin',
  'secret',
  'api_key',
  'apikey',
  'signature',
  'phone',
  'email',
  'authorization',
]);

export function sanitizeUrlForLog(rawUrl: string): string {
  if (!rawUrl) return '/';
  const qIndex = rawUrl.indexOf('?');
  if (qIndex === -1) return rawUrl;
  const pathPart = rawUrl.slice(0, qIndex);
  const searchPart = rawUrl.slice(qIndex + 1);
  try {
    const params = new URLSearchParams(searchPart);
    const cleaned = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      cleaned.append(k, SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : v);
    }
    const qs = cleaned.toString();
    return qs ? `${pathPart}?${qs}` : pathPart;
  } catch {
    return `${pathPart}?[REDACTED]`;
  }
}

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startMs = req.startTime || Date.now();

  res.on('finish', () => {
    const duration = Math.max(0, Date.now() - startMs);
    const statusCode = res.statusCode;
    metricsService.recordHttpRequest(statusCode, duration);

    if (env.NODE_ENV === 'test') {
      return;
    }

    const method = req.method;
    const url = sanitizeUrlForLog(req.originalUrl || req.url);
    const requestId = req.requestId || '-';

    // Structured JSON log output (never logs raw tokens, passwords, or sensitive query parameters)
    const logData = {
      timestamp: new Date().toISOString(),
      requestId,
      method,
      url,
      statusCode,
      durationMs: duration,
      ip: req.ip || req.socket.remoteAddress,
    };

    if (statusCode >= 500) {
      console.error(`[HTTP ERROR]`, JSON.stringify(logData));
    } else if (statusCode >= 400) {
      console.warn(`[HTTP WARN]`, JSON.stringify(logData));
    } else {
      console.log(`[HTTP INFO]`, JSON.stringify(logData));
    }
  });

  next();
}
