import { Request, Response, NextFunction } from 'express';
import { env, redactSensitiveText } from '../config/env.js';
import { sanitizeUrlForLog } from './requestLogger.js';

export interface AppError extends Error {
  statusCode?: number;
  code?: string;
  details?: any;
}

export function safeErrorMessage(err: any, fallback: string): string {
  if (env.NODE_ENV === 'production') {
    return fallback;
  }
  return redactSensitiveText(err?.message || fallback);
}

export function notFoundHandler(req: Request, res: Response): void {
  const requestId = req.requestId || 'req_unknown';
  const safePath = sanitizeUrlForLog(req.originalUrl || req.url).split('?')[0];
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `Resource not found: ${req.method} ${safePath}`,
      requestId,
    },
  });
}

export function errorHandler(
  err: AppError,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction
): void {
  const statusCode = err.statusCode || 500;
  const code = err.code || (statusCode === 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST');
  const requestId = req.requestId || 'req_unknown';
  const safeErrMsg = redactSensitiveText(err?.message || 'Internal server error');

  const message = statusCode >= 500 && env.NODE_ENV === 'production'
    ? 'An unexpected error occurred. Please try again later.'
    : safeErrMsg;

  if (statusCode >= 500) {
    console.error(`[Server Error] [${requestId}]`, env.NODE_ENV === 'production' ? safeErrMsg : redactSensitiveText(err.stack || safeErrMsg));
  }

  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      requestId,
      ...(env.NODE_ENV !== 'production' && err.details ? { details: err.details } : {}),
      ...(env.NODE_ENV === 'development' ? { stack: redactSensitiveText(err.stack || '') } : {}),
    },
  });
}
