import { Request, Response, NextFunction } from 'express';

export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');
  
  // Prevent cross-site scripting
  res.setHeader('X-XSS-Protection', '1; mode=block');
  
  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  
  // Hide server technology
  if (typeof res.removeHeader === 'function') {
    try {
      res.removeHeader('X-Powered-By');
    } catch {
      // ignore if headers container not yet initialized
    }
  }
  
  // Frame protection for web clients
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  // Restrict unused browser device capabilities
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');

  // Enforce HTTPS HSTS in production or forwarded TLS termination
  if (
    process.env.NODE_ENV === 'production' ||
    req?.secure ||
    req?.headers?.['x-forwarded-proto'] === 'https'
  ) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}
