import dotenv from 'dotenv';
import { z } from 'zod';

// Load .env if present
dotenv.config();

function parseStrictBooleanEnv(defaultValue: boolean) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === null || val === '') return defaultValue;
      if (typeof val === 'boolean') return val;
      if (typeof val === 'string') {
        const norm = val.trim().toLowerCase();
        if (norm === 'true' || norm === '1') return true;
        if (norm === 'false' || norm === '0') return false;
      }
      return val;
    },
    z.boolean()
  );
}

const optionalTrimmedString = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  z.string().trim().optional()
);

const optionalBoundedUrl = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  z.string().trim().max(512).url().optional()
);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DEPLOYMENT_STAGE: z.enum(['development', 'test', 'ci', 'staging', 'production']).optional(),
  PORT: z.coerce.number().default(4000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // Database settings (runtime least-privilege pool vs migrator/reporting separation)
  DATABASE_URL: z.string().max(1024).default('postgresql://postgres:postgres@localhost:5432/qcom_db'),
  DATABASE_POOL_URL: optionalTrimmedString,
  DATABASE_MIGRATION_URL: optionalTrimmedString,
  DATABASE_REPORTING_URL: optionalTrimmedString,
  DATABASE_MAX_POOL_SIZE: z.coerce.number().min(1).max(50).default(10),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().min(1000).max(300000).default(30000),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().min(500).max(60000).default(5000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().min(500).max(120000).default(10000),
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().min(500).max(120000).default(10000),
  DATABASE_SSL_MODE: z.enum(['disable', 'require', 'verify-ca', 'verify-full']).default('verify-full'),
  DATABASE_SSL_REJECT_UNAUTHORIZED: parseStrictBooleanEnv(true),
  DATABASE_CA_CERT: z.string().max(16384).optional(),

  // Server Timeouts & Graceful Shutdown Drain
  HTTP_REQUEST_TIMEOUT_MS: z.coerce.number().min(1000).max(120000).optional(),
  SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce.number().min(1000).max(60000).optional(),

  // Redis ephemeral settings
  REDIS_URL: z.string().max(1024).default('redis://localhost:6379'),
  REDIS_TLS_REJECT_UNAUTHORIZED: parseStrictBooleanEnv(true),
  REDIS_CA_CERT: z.string().max(16384).optional(),

  // Provider-neutral external alert sink settings (optional; never fabricated)
  ALERT_WEBHOOK_URL: optionalBoundedUrl,
  ALERT_WEBHOOK_SECRET: optionalTrimmedString,
  ALERT_WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).optional(),
  ALERT_WEBHOOK_MAX_RETRIES: z.coerce.number().int().min(0).max(5).optional(),
  ALERT_COOLDOWN_SECONDS: z.coerce.number().int().min(10).max(3600).optional(),
  COD_ONLY_MODE: parseStrictBooleanEnv(false),

  // Pluggable modes
  PAYMENT_MODE: z.enum(['none', 'mock', 'razorpay_test', 'production']).default('mock'),
  PAYMENT_PROVIDER: z.string().optional(),
  TELEPHONY_MODE: z.enum(['mock', 'exotel', 'twilio']).default('mock'),

  // CORS
  CORS_ALLOWED_ORIGINS: z.string().max(2048).default('*'),
  TRUST_PROXY_CIDRS: z.string().max(2048).default(''),

  // Sprint 2 & 16.2: Centralized Authentication, JWT Security & Zero-Downtime Secret Rotation
  JWT_SECRET: z.string().default('qcom_dev_access_secret_2026_super_secure_key'),
  JWT_ACCESS_SECRET: z.preprocess(
    (val) => val ?? process.env.JWT_SECRET,
    z.string().default('qcom_dev_access_secret_2026_super_secure_key')
  ),
  JWT_ACCESS_SECRET_PREVIOUS: optionalTrimmedString,
  JWT_REFRESH_SECRET: z.string().default('qcom_dev_refresh_secret_2026_super_secure_key'),
  JWT_REFRESH_SECRET_PREVIOUS: optionalTrimmedString,
  JWT_ISSUER: z.string().default('qcom-auth-engine'),
  JWT_AUDIENCE: z.string().default('qcom-clients'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().default(15), // 15 minutes access token
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),  // 30 days refresh token
  
  // OTP Rate Limiting & Abuse Prevention Controls
  OTP_TTL_MINUTES: z.coerce.number().default(5),
  OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
  OTP_RESEND_SECONDS: z.coerce.number().default(30),
  OTP_REQUEST_WINDOW_MINUTES: z.coerce.number().default(10),
  OTP_MAX_REQUESTS_PER_WINDOW: z.coerce.number().default(3),
  
  // Admin Session Settings
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().default(24),
  
  // External integrations & Payments (Provider-neutral with backwards-compatible aliases)
  OSRM_BASE_URL: z.string().default('https://router.project-osrm.org'),
  PAYMENT_GATEWAY_KEY_ID: z.preprocess(
    (val) => val ?? process.env.PAYMENT_GATEWAY_KEY_ID ?? process.env.RAZORPAY_KEY_ID,
    z.string().optional()
  ),
  PAYMENT_GATEWAY_KEY_SECRET: z.preprocess(
    (val) => val ?? process.env.PAYMENT_GATEWAY_KEY_SECRET ?? process.env.RAZORPAY_KEY_SECRET,
    z.string().optional()
  ),
  PAYMENT_WEBHOOK_SECRET: z.preprocess(
    (val) => val ?? process.env.PAYMENT_WEBHOOK_SECRET ?? process.env.RAZORPAY_WEBHOOK_SECRET,
    z.string().default('qcom_secure_payment_webhook_secret_2026')
  ),
  RAZORPAY_KEY_ID: z.preprocess(
    (val) => val ?? process.env.RAZORPAY_KEY_ID ?? process.env.PAYMENT_GATEWAY_KEY_ID,
    z.string().optional()
  ),
  RAZORPAY_KEY_SECRET: z.preprocess(
    (val) => val ?? process.env.RAZORPAY_KEY_SECRET ?? process.env.PAYMENT_GATEWAY_KEY_SECRET,
    z.string().optional()
  ),
  PAYMENT_SECRET: z.string().default('qcom_secure_payment_secret_2026_isolated_key'),
  RAZORPAY_WEBHOOK_SECRET: z.preprocess(
    (val) => val ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? process.env.PAYMENT_WEBHOOK_SECRET,
    z.string().default('qcom_secure_razorpay_webhook_secret_2026')
  ),

  // Sprint 11.6.1: Configurable Checkout Reservation TTL (P2-A)
  RESERVATION_TTL_MINUTES: z.preprocess(
    (val) => val ?? process.env.CHECKOUT_RESERVATION_TTL_MINUTES ?? process.env.QCOM_RESERVATION_TTL_MINUTES,
    z.coerce.number().int().min(1).max(120).default(15)
  ),

  // Sprint 16.0: Supplier Tax Identity & E-Invoicing Feature Gate (never fabricate GSTIN/IRN)
  QCOM_GSTIN: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().trim().regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/, 'QCOM_GSTIN must be a valid 15-character GSTIN').optional()
  ),
  QCOM_LEGAL_NAME: z.string().trim().default('QCOM Logistics & Platform Services'),
  QCOM_STATE_CODE: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().trim().regex(/^[0-9]{2}$/).optional()
  ),
  EINVOICING_ENABLED: parseStrictBooleanEnv(false),
});

export type EnvConfig = z.infer<typeof envSchema>;

const PLACEHOLDER_DB_PASSWORDS = new Set([
  'change_me',
  'qcom_password',
  'qcom_staging_password',
  'postgres',
  'password',
  'qcom_migrator_pw_change_me',
  'qcom_app_runtime_pw_change_me',
  'qcom_readonly_pw_change_me',
]);

function validateProductionConnectionString(label: string, connStr?: string, sslMode?: string): void {
  if (!connStr) return;
  let parsed: URL;
  try {
    parsed = new URL(connStr);
  } catch {
    throw new Error(`[Security Exception] Production ${label} must be a valid PostgreSQL connection URI.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const password = decodeURIComponent(parsed.password || '');
  if (!isLocal && (!password || password.length < 12 || PLACEHOLDER_DB_PASSWORDS.has(password) || password.includes('change_me'))) {
    throw new Error(`[Security Exception] Production ${label} requires a non-template, strong credential (minimum 12 characters).`);
  }
  if (!isLocal && sslMode === 'disable') {
    throw new Error(`[Security Exception] Production ${label} cannot use DATABASE_SSL_MODE=disable for remote hosts.`);
  }
}

function assertStageResourceIsolation(stage: string, label: string, rawUrl?: string): void {
  if (!rawUrl) return;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  const target = `${parsed.hostname} ${parsed.pathname} ${parsed.username}`.toLowerCase();
  const looksProd = /(?:^|[._\-/])(prod|production)(?:$|[._\-/])/.test(target);
  const looksStaging = /(?:^|[._\-/])(staging|stg)(?:$|[._\-/])/.test(target);

  if (stage === 'staging' && looksProd) {
    throw new Error(`[Security Exception] Cross-environment isolation violation: DEPLOYMENT_STAGE=staging cannot connect ${label} to a production-labeled resource.`);
  }
  if (stage === 'production' && looksStaging) {
    throw new Error(`[Security Exception] Cross-environment isolation violation: DEPLOYMENT_STAGE=production cannot connect ${label} to a staging-labeled resource.`);
  }
}

export type SecurityValidationConfig = Omit<
  EnvConfig,
  | 'ALERT_WEBHOOK_TIMEOUT_MS'
  | 'ALERT_WEBHOOK_MAX_RETRIES'
  | 'ALERT_COOLDOWN_SECONDS'
  | 'DATABASE_SSL_MODE'
  | 'REDIS_TLS_REJECT_UNAUTHORIZED'
  | 'COD_ONLY_MODE'
> &
  Partial<
    Pick<
      EnvConfig,
      | 'ALERT_WEBHOOK_TIMEOUT_MS'
      | 'ALERT_WEBHOOK_MAX_RETRIES'
      | 'ALERT_COOLDOWN_SECONDS'
      | 'DATABASE_SSL_MODE'
      | 'REDIS_TLS_REJECT_UNAUTHORIZED'
      | 'COD_ONLY_MODE'
    >
  >;

/**
 * Validates security rules and fails closed on insecure configurations in production/staging.
 */
export function validateProductionSecurity(config: SecurityValidationConfig): void {
  if (config.DEPLOYMENT_STAGE) {
    if ((config.DEPLOYMENT_STAGE === 'staging' || config.DEPLOYMENT_STAGE === 'production') && config.NODE_ENV !== 'production') {
      throw new Error(`[Security Exception] DEPLOYMENT_STAGE=${config.DEPLOYMENT_STAGE} requires NODE_ENV=production.`);
    }
    if ((config.DEPLOYMENT_STAGE === 'development' || config.DEPLOYMENT_STAGE === 'test' || config.DEPLOYMENT_STAGE === 'ci') && config.NODE_ENV === 'production') {
      throw new Error(`[Security Exception] DEPLOYMENT_STAGE=${config.DEPLOYMENT_STAGE} cannot be combined with NODE_ENV=production.`);
    }
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'DATABASE_URL', config.DATABASE_URL);
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'DATABASE_POOL_URL', config.DATABASE_POOL_URL);
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'DATABASE_MIGRATION_URL', config.DATABASE_MIGRATION_URL);
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'DATABASE_REPORTING_URL', config.DATABASE_REPORTING_URL);
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'REDIS_URL', config.REDIS_URL);
    assertStageResourceIsolation(config.DEPLOYMENT_STAGE, 'ALERT_WEBHOOK_URL', config.ALERT_WEBHOOK_URL);
  }

  if (config.NODE_ENV === 'production') {
    const defaultDevSecrets = [
      'qcom_dev_secret_key_2026',
      'qcom_dev_access_secret_2026_super_secure_key',
      'qcom_dev_refresh_secret_2026_super_secure_key',
      'qcom_dev_secret_replace_in_production_key_2026',
    ];

    if (!config.JWT_ACCESS_SECRET || defaultDevSecrets.includes(config.JWT_ACCESS_SECRET) || config.JWT_ACCESS_SECRET.length < 32) {
      throw new Error('[Security Exception] Production requires a high-entropy JWT_ACCESS_SECRET of at least 32 characters.');
    }

    if (config.JWT_SECRET && process.env.JWT_SECRET && (defaultDevSecrets.includes(config.JWT_SECRET) || config.JWT_SECRET.length < 32)) {
      throw new Error('[Security Exception] Production JWT_SECRET must be high-entropy and at least 32 characters.');
    }

    if (!config.JWT_REFRESH_SECRET || defaultDevSecrets.includes(config.JWT_REFRESH_SECRET) || config.JWT_REFRESH_SECRET.length < 32) {
      throw new Error('[Security Exception] Production requires a high-entropy JWT_REFRESH_SECRET of at least 32 characters.');
    }

    if (config.JWT_ACCESS_SECRET_PREVIOUS) {
      if (defaultDevSecrets.includes(config.JWT_ACCESS_SECRET_PREVIOUS) || config.JWT_ACCESS_SECRET_PREVIOUS.length < 32) {
        throw new Error('[Security Exception] Production JWT_ACCESS_SECRET_PREVIOUS must be high-entropy and at least 32 characters.');
      }
      if (config.JWT_ACCESS_SECRET_PREVIOUS === config.JWT_ACCESS_SECRET) {
        throw new Error('[Security Exception] JWT_ACCESS_SECRET_PREVIOUS must differ from current JWT_ACCESS_SECRET during key rotation.');
      }
    }

    if (config.JWT_REFRESH_SECRET_PREVIOUS) {
      if (defaultDevSecrets.includes(config.JWT_REFRESH_SECRET_PREVIOUS) || config.JWT_REFRESH_SECRET_PREVIOUS.length < 32) {
        throw new Error('[Security Exception] Production JWT_REFRESH_SECRET_PREVIOUS must be high-entropy and at least 32 characters.');
      }
      if (config.JWT_REFRESH_SECRET_PREVIOUS === config.JWT_REFRESH_SECRET) {
        throw new Error('[Security Exception] JWT_REFRESH_SECRET_PREVIOUS must differ from current JWT_REFRESH_SECRET during key rotation.');
      }
    }

    if (config.DATABASE_MIGRATION_URL && config.DATABASE_URL && config.DATABASE_MIGRATION_URL === config.DATABASE_URL) {
      throw new Error('[Security Exception] Production runtime DATABASE_URL must use least-privilege credentials distinct from DATABASE_MIGRATION_URL.');
    }

    if (config.DATABASE_REPORTING_URL) {
      if (
        (config.DATABASE_URL && config.DATABASE_REPORTING_URL === config.DATABASE_URL) ||
        (config.DATABASE_POOL_URL && config.DATABASE_REPORTING_URL === config.DATABASE_POOL_URL) ||
        (config.DATABASE_MIGRATION_URL && config.DATABASE_REPORTING_URL === config.DATABASE_MIGRATION_URL)
      ) {
        throw new Error('[Security Exception] Production DATABASE_REPORTING_URL must use dedicated read-only credentials distinct from runtime and migration URLs.');
      }
    }

    validateProductionConnectionString('DATABASE_URL', config.DATABASE_URL, config.DATABASE_SSL_MODE);
    validateProductionConnectionString('DATABASE_POOL_URL', config.DATABASE_POOL_URL, config.DATABASE_SSL_MODE);
    validateProductionConnectionString('DATABASE_MIGRATION_URL', config.DATABASE_MIGRATION_URL, config.DATABASE_SSL_MODE);
    validateProductionConnectionString('DATABASE_REPORTING_URL', config.DATABASE_REPORTING_URL, config.DATABASE_SSL_MODE);

    if (config.REDIS_URL) {
      let parsedRedis: URL;
      try {
        parsedRedis = new URL(config.REDIS_URL);
      } catch {
        throw new Error('[Security Exception] Production REDIS_URL must be a valid Redis connection URI.');
      }
      const redisHost = parsedRedis.hostname.toLowerCase();
      const isLocalRedis = redisHost === 'localhost' || redisHost === '127.0.0.1' || redisHost === '::1' || redisHost === '[::1]';
      if (!isLocalRedis) {
        if (parsedRedis.protocol !== 'rediss:') {
          throw new Error('[Security Exception] Production non-local REDIS_URL must use TLS (rediss://).');
        }
        if (!parsedRedis.password || parsedRedis.password.length < 8) {
          throw new Error('[Security Exception] Production non-local REDIS_URL requires authentication credentials.');
        }
      }
    }

    if (config.REDIS_TLS_REJECT_UNAUTHORIZED === false) {
      throw new Error('[Security Exception] Redis TLS certificate validation cannot be disabled in production (REDIS_TLS_REJECT_UNAUTHORIZED must be true).');
    }

    if (config.TELEPHONY_MODE === 'mock') {
      throw new Error('[Security Exception] Mock OTP/telephony provider is strictly prohibited in production mode.');
    }

    if (config.PAYMENT_MODE === 'mock' || config.PAYMENT_MODE === 'razorpay_test') {
      throw new Error('[Security Exception] Mock or test payment mode is strictly prohibited in production mode. Live payment gateway is required.');
    }

    if (
      config.PAYMENT_SECRET !== undefined &&
      (config.PAYMENT_SECRET === 'qcom_secure_payment_secret_2026_isolated_key' || config.PAYMENT_SECRET.length < 32)
    ) {
      throw new Error('[Security Exception] Production requires high-entropy non-default PAYMENT_SECRET (minimum 32 characters).');
    }

    if (config.DATABASE_SSL_REJECT_UNAUTHORIZED === false) {
      throw new Error('[Security Exception] Database TLS certificate validation cannot be disabled in production (rejectUnauthorized must be true).');
    }

    const corsList = (config.CORS_ALLOWED_ORIGINS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    if (config.CORS_ALLOWED_ORIGINS === '*' || corsList.includes('*')) {
      throw new Error('[Security Exception] Wildcard CORS origin (*) is prohibited in authenticated production environments.');
    }

    if (config.ALERT_WEBHOOK_URL) {
      let alertUrl: URL;
      try {
        alertUrl = new URL(config.ALERT_WEBHOOK_URL);
      } catch {
        throw new Error('[Security Exception] Production ALERT_WEBHOOK_URL must be a valid HTTPS URL.');
      }
      if (alertUrl.protocol !== 'https:') {
        throw new Error('[Security Exception] Production ALERT_WEBHOOK_URL must use HTTPS transport.');
      }
      if (!config.ALERT_WEBHOOK_SECRET || config.ALERT_WEBHOOK_SECRET.length < 16 || config.ALERT_WEBHOOK_SECRET.includes('change_me')) {
        throw new Error('[Security Exception] Production ALERT_WEBHOOK_URL requires high-entropy ALERT_WEBHOOK_SECRET (minimum 16 characters).');
      }
    }

    // Provider-neutral validation when a live payment gateway is enabled in production
    if (config.PAYMENT_MODE === 'production') {
      const selectedProvider = (config.PAYMENT_PROVIDER || (config.RAZORPAY_KEY_ID ? 'razorpay' : '')).toLowerCase().trim();

      if (!selectedProvider) {
        throw new Error('[Security Exception] In production mode, a concrete PAYMENT_PROVIDER must be explicitly configured (no gateway is pre-selected).');
      }

      if (
        selectedProvider === 'mock' ||
        selectedProvider === 'razorpay_test' ||
        selectedProvider.includes('mock') ||
        selectedProvider.includes('test') ||
        selectedProvider.includes('simulat')
      ) {
        throw new Error('[Security Exception] Mock or test payment mode is strictly prohibited in production mode. Live payment gateway is required.');
      }

      if (selectedProvider === 'razorpay') {
        const keyId = (config.RAZORPAY_KEY_ID || config.PAYMENT_GATEWAY_KEY_ID || '').trim();
        const keySecret = (config.RAZORPAY_KEY_SECRET || config.PAYMENT_GATEWAY_KEY_SECRET || '').trim();
        const webhookSecret = (config.RAZORPAY_WEBHOOK_SECRET || config.PAYMENT_WEBHOOK_SECRET || '').trim();

        if (!keyId || !keySecret || keySecret.length < 16) {
          throw new Error('[Security Exception] Production Razorpay mode requires valid RAZORPAY_KEY_ID and high-entropy RAZORPAY_KEY_SECRET.');
        }
        if (keyId.startsWith('rzp_test_') || keyId.startsWith('test_')) {
          throw new Error('[Security Exception] Test key ID (rzp_test_*) cannot be used for live payments in production.');
        }
        if (
          webhookSecret === 'qcom_secure_razorpay_webhook_secret_2026' ||
          webhookSecret === 'qcom_secure_payment_webhook_secret_2026'
        ) {
          throw new Error('[Security Exception] Production requires high-entropy non-default RAZORPAY_WEBHOOK_SECRET.');
        }
      } else {
        // Generic dynamic provider credential validation for any future provider (Cashfree, PayU, Stripe, etc.)
        const providerUpper = selectedProvider.toUpperCase();
        const providerKey = (
          (config as any)[`${providerUpper}_KEY_ID`] ||
          process.env[`${providerUpper}_KEY_ID`] ||
          process.env[`${providerUpper}_API_KEY`] ||
          config.PAYMENT_GATEWAY_KEY_ID ||
          ''
        ).trim();

        const providerSecret = (
          (config as any)[`${providerUpper}_KEY_SECRET`] ||
          process.env[`${providerUpper}_KEY_SECRET`] ||
          process.env[`${providerUpper}_SECRET_KEY`] ||
          config.PAYMENT_GATEWAY_KEY_SECRET ||
          ''
        ).trim();

        const webhookSecret = (
          (config as any)[`${providerUpper}_WEBHOOK_SECRET`] ||
          process.env[`${providerUpper}_WEBHOOK_SECRET`] ||
          config.PAYMENT_WEBHOOK_SECRET ||
          ''
        ).trim();

        if (!providerKey || !providerSecret || providerSecret.length < 16) {
          throw new Error(`[Security Exception] Production ${selectedProvider} mode requires valid ${providerUpper}_KEY_ID and high-entropy ${providerUpper}_KEY_SECRET (minimum 16 characters).`);
        }

        if (providerKey.startsWith('test_') || providerKey.startsWith('mock_') || providerKey.startsWith('sim_')) {
          throw new Error(`[Security Exception] Test key ID cannot be used for live payments in production.`);
        }

        if (
          webhookSecret === 'qcom_secure_payment_webhook_secret_2026' ||
          webhookSecret === 'qcom_secure_razorpay_webhook_secret_2026'
        ) {
          throw new Error(`[Security Exception] Production requires high-entropy non-default webhook secret for ${selectedProvider}.`);
        }
      }
    }

    if (config.JWT_ACCESS_SECRET === config.JWT_REFRESH_SECRET) {
      throw new Error('[Security Exception] Production JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct cryptographic secrets.');
    }
    // When config.PAYMENT_MODE === 'none', no gateway credentials are required.
    // General application services start cleanly and online payment endpoints fail safely.
  }

  if (config.NODE_ENV === 'test') {
    const keyId = (config.PAYMENT_GATEWAY_KEY_ID || config.RAZORPAY_KEY_ID || '').trim();
    if (keyId.startsWith('rzp_live_') || keyId.startsWith('live_')) {
      throw new Error('[Security Exception] Live payment credentials cannot be used in test environment.');
    }
  }
}

export function parseEnvObject(source: NodeJS.ProcessEnv | Record<string, unknown>): EnvConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const errorDetails = result.error.issues.map((e: any) => `${e.path.join('.')}: ${e.message}`).join(', ');
    throw new Error(`[Configuration Error] Invalid environment configuration: ${errorDetails}`);
  }
  const config: EnvConfig = {
    ...result.data,
    HTTP_REQUEST_TIMEOUT_MS: result.data.HTTP_REQUEST_TIMEOUT_MS ?? 30000,
    SHUTDOWN_DRAIN_TIMEOUT_MS: result.data.SHUTDOWN_DRAIN_TIMEOUT_MS ?? 10000,
    ALERT_WEBHOOK_TIMEOUT_MS: result.data.ALERT_WEBHOOK_TIMEOUT_MS ?? 3000,
    ALERT_WEBHOOK_MAX_RETRIES: result.data.ALERT_WEBHOOK_MAX_RETRIES ?? 2,
    ALERT_COOLDOWN_SECONDS: result.data.ALERT_COOLDOWN_SECONDS ?? 300,
  };
  validateProductionSecurity(config);
  return config;
}

function parseEnv(): EnvConfig {
  return parseEnvObject(process.env);
}

export const env = parseEnv();

/**
 * Sanitizes connection URLs for safe logging without leaking passwords or secrets
 */
export function sanitizeConnectionString(connStr?: string): string {
  if (!connStr) return '[NOT CONFIGURED]';
  try {
    const parsed = new URL(connStr);
    if (parsed.password) {
      parsed.password = '******';
    }
    return parsed.toString();
  } catch {
    return '[REDACTED_INVALID_URL]';
  }
}

/**
 * Redacts credentials, connection-string passwords, bearer tokens, and secret assignments
 * from arbitrary error/log messages before emission or persistence.
 */
export function redactSensitiveText(input: unknown): string {
  const raw = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input ?? '');
  return raw
    .replace(/\b((?:postgres(?:ql)?|rediss?):\/\/[^:\s/@]*):([^@\s/]+)@/gi, '$1:[REDACTED]@')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]')
    .replace(/((?:password|passwd|secret|api_?key|token|signature|webhook_secret)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]');
}
