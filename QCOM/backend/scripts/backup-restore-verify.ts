import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { metricsService } from '../src/modules/observability/metricsService.js';
import { paymentReconciliationService } from '../src/modules/reconciliation/paymentReconciliationService.js';
import { checkDatabaseHealth, getPool, setPool } from '../src/database/connection.js';
import { applyPostMigrationRoleGrants } from './provision-db-roles.js';

export interface BackupRestoreVerificationResult {
  backupFile: string;
  checksumSha256: string;
  backupBytes: number;
  backupDurationMs: number;
  restoreDurationMs: number;
  corruptedBackupRejected: boolean;
  preBackupCounts: Record<string, number>;
  postMutationOriginalCounts: Record<string, number>;
  restoredCounts: Record<string, number>;
  extensionsVerified: string[];
  constraintsParity: { sourceCount: number; restoredCount: number };
  indexesParity: { sourceCount: number; restoredCount: number };
  triggersParity: { sourceCount: number; restoredCount: number };
  functionsParity: { sourceCount: number; restoredCount: number };
  schemaMigrationsParity: { sourceCount: number; restoredCount: number; latestVersion: string | null };
  ledgerImmutabilityTriggerVerified: boolean;
  appReadinessVerified: boolean;
  reconciliationDiscrepanciesFound: number;
  mode: 'local-pg-client' | 'docker-exec';
}

function hasLocalBinary(bin: string): boolean {
  const res = spawnSync('which', [bin], { encoding: 'utf8' });
  return res.status === 0;
}

function detectPgContainer(): string | null {
  if (process.env.PG_DOCKER_CONTAINER) return process.env.PG_DOCKER_CONTAINER;
  const res = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout) return null;
  const names = res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  return names.find((n) => n.includes('postgres')) || null;
}

function toContainerLocalUrl(urlStr: string): string {
  const parsed = new URL(urlStr);
  parsed.hostname = '127.0.0.1';
  parsed.port = '5432';
  return parsed.toString();
}

function runPgDump(sourceUrl: string, container: string | null): Buffer {
  if (!container && hasLocalBinary('pg_dump')) {
    const res = spawnSync(
      'pg_dump',
      ['--format=custom', '--compress=6', '--no-owner', '--no-privileges', `--dbname=${sourceUrl}`],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.status !== 0) {
      throw new Error(`pg_dump failed (${res.status}): ${res.stderr?.toString('utf8') || 'unknown error'}`);
    }
    return res.stdout;
  }

  if (container) {
    const insideUrl = toContainerLocalUrl(sourceUrl);
    const res = spawnSync(
      'docker',
      ['exec', '-i', container, 'pg_dump', '--format=custom', '--compress=6', '--no-owner', '--no-privileges', `--dbname=${insideUrl}`],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.status !== 0) {
      throw new Error(`docker pg_dump failed (${res.status}): ${res.stderr?.toString('utf8') || 'unknown error'}`);
    }
    return res.stdout;
  }

  throw new Error('Neither local pg_dump nor a running PostgreSQL Docker container was found.');
}

function runPgRestoreList(archiveBuffer: Buffer, container: string | null): { ok: boolean; stderr: string } {
  if (!container && hasLocalBinary('pg_restore')) {
    const res = spawnSync('pg_restore', ['--list'], { input: archiveBuffer });
    return { ok: res.status === 0, stderr: res.stderr?.toString('utf8') || '' };
  }
  if (container) {
    const res = spawnSync('docker', ['exec', '-i', container, 'pg_restore', '--list'], { input: archiveBuffer });
    return { ok: res.status === 0, stderr: res.stderr?.toString('utf8') || '' };
  }
  throw new Error('Neither local pg_restore nor a running PostgreSQL Docker container was found.');
}

function runPgRestore(targetUrl: string, archiveBuffer: Buffer, container: string | null): void {
  if (!container && hasLocalBinary('pg_restore')) {
    const res = spawnSync(
      'pg_restore',
      ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${targetUrl}`],
      { input: archiveBuffer, maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.status !== 0) {
      throw new Error(`pg_restore failed (${res.status}): ${res.stderr?.toString('utf8') || 'unknown error'}`);
    }
    return;
  }
  if (container) {
    const insideUrl = toContainerLocalUrl(targetUrl);
    const res = spawnSync(
      'docker',
      ['exec', '-i', container, 'pg_restore', '--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${insideUrl}`],
      { input: archiveBuffer, maxBuffer: 64 * 1024 * 1024 }
    );
    if (res.status !== 0) {
      throw new Error(`docker pg_restore failed (${res.status}): ${res.stderr?.toString('utf8') || 'unknown error'}`);
    }
    return;
  }
  throw new Error('Neither local pg_restore nor a running PostgreSQL Docker container was found.');
}

async function collectRowCounts(pool: pg.Pool): Promise<Record<string, number>> {
  const tables = [
    'orders',
    'inventory',
    'invoices',
    'credit_notes',
    'general_ledger_entries',
    'seller_ledgers',
    'rider_ledgers',
    'cod_collections',
    'cod_remittances',
    'operational_alert_events',
  ];
  const counts: Record<string, number> = {};
  for (const t of tables) {
    const exists = await pool.query(`SELECT to_regclass($1) AS oid`, [`public.${t}`]);
    if (!exists.rows[0]?.oid) {
      counts[t] = 0;
      continue;
    }
    const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.${t}`);
    counts[t] = r.rows[0]?.cnt ?? 0;
  }
  return counts;
}

async function collectSchemaCatalogCounts(pool: pg.Pool): Promise<{
  constraints: number;
  indexes: number;
  triggers: number;
  functions: number;
  extensions: string[];
  schemaMigrationsCount: number;
  latestMigration: string | null;
}> {
  const [conRes, idxRes, trgRes, fnRes, extRes, migRes] = await Promise.all([
    pool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'public'
    `),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM pg_indexes WHERE schemaname = 'public'`),
    pool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT t.tgisinternal
    `),
    pool.query(`
      SELECT COUNT(*)::int AS cnt
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname NOT LIKE 'uuid_%'
        AND p.proname NOT LIKE 'pgp_%'
        AND p.proname NOT LIKE 'gbt_%'
        AND p.proname NOT LIKE 'armor%'
        AND p.proname NOT LIKE 'dearmor%'
        AND p.proname NOT LIKE 'crypt%'
        AND p.proname NOT LIKE 'digest%'
        AND p.proname NOT LIKE 'hmac%'
        AND p.proname NOT LIKE 'gen_%'
    `),
    pool.query(`SELECT extname FROM pg_extension ORDER BY extname ASC`),
    pool.query(`SELECT COUNT(*)::int AS cnt, MAX(version) AS latest FROM public.schema_migrations`)
      .catch(() => ({ rows: [{ cnt: 0, latest: null }] })),
  ]);

  return {
    constraints: conRes.rows[0]?.cnt ?? 0,
    indexes: idxRes.rows[0]?.cnt ?? 0,
    triggers: trgRes.rows[0]?.cnt ?? 0,
    functions: fnRes.rows[0]?.cnt ?? 0,
    extensions: extRes.rows.map((r: any) => r.extname),
    schemaMigrationsCount: migRes.rows[0]?.cnt ?? 0,
    latestMigration: migRes.rows[0]?.latest ?? null,
  };
}

/**
 * Executes a full non-production backup/restore verification drill:
 *  1. Captures pre-backup row counts and PostgreSQL schema catalog metadata (constraints, indexes, triggers, functions, extensions).
 *  2. Runs real pg_dump and computes SHA-256 digest.
 *  3. Executes caller-provided post-backup write callback (proving snapshot point-in-time boundary).
 *  4. Verifies a deliberately corrupted backup archive fails integrity inspection cleanly.
 *  5. Restores valid dump into a clean target database and verifies row parity, schema objects,
 *     extensions, LEDGER_IMMUTABLE trigger enforcement, post-restore least-privilege grants,
 *     database health readiness, and reconciliation check execution on the restored database.
 */
export async function executeBackupAndRestoreVerification(params: {
  sourceAdminUrl: string;
  restoreAdminUrl: string;
  sourcePool: pg.Pool;
  restorePool: pg.Pool;
  onAfterBackupBeforeRestore?: () => Promise<void>;
  verifyOrderReconciliationId?: string;
}): Promise<BackupRestoreVerificationResult> {
  const detectedContainer = process.env.FORCE_LOCAL_PG_CLIENT === '1' ? null : detectPgContainer();
  const useLocal = !detectedContainer && hasLocalBinary('pg_dump') && hasLocalBinary('pg_restore');
  const container = useLocal ? null : detectedContainer;
  if (!useLocal && !container) {
    const errMsg = 'Backup verification requires pg_dump/pg_restore locally or via PostgreSQL Docker container.';
    metricsService.recordInfrastructureVerificationStatus('backup', 'FAILED', errMsg);
    throw new Error(errMsg);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qcom-backup-verify-'));
  const backupFile = path.join(tmpDir, 'qcom_verified_backup.dump');

  try {
    const preBackupCounts = await collectRowCounts(params.sourcePool);
    const sourceCatalog = await collectSchemaCatalogCounts(params.sourcePool);

    const dumpStart = Date.now();
    const archiveBuf = runPgDump(params.sourceAdminUrl, container);
    const backupDurationMs = Date.now() - dumpStart;

    if (archiveBuf.length === 0) {
      throw new Error('pg_dump returned 0 bytes.');
    }
    const checksumSha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    await fs.writeFile(backupFile, archiveBuf);
    await fs.writeFile(`${backupFile}.sha256`, `${checksumSha256}  ${path.basename(backupFile)}\n`);

    if (params.onAfterBackupBeforeRestore) {
      await params.onAfterBackupBeforeRestore();
    }
    const postMutationOriginalCounts = await collectRowCounts(params.sourcePool);

    // Negative test: Corrupt copy must fail SHA-256 and pg_restore --list inspection
    const corruptedBuf = Buffer.from(archiveBuf);
    for (let i = 0; i < Math.min(24, corruptedBuf.length); i++) {
      corruptedBuf[i] = corruptedBuf[i] ^ 0xff;
    }
    const corruptedSha = crypto.createHash('sha256').update(corruptedBuf).digest('hex');
    const listRes = runPgRestoreList(corruptedBuf, container);
    const corruptedBackupRejected = corruptedSha !== checksumSha256 && !listRes.ok;
    if (!corruptedBackupRejected) {
      throw new Error('Corrupted backup archive was not rejected during integrity verification.');
    }

    // Valid restore check
    const validListRes = runPgRestoreList(archiveBuf, container);
    if (!validListRes.ok) {
      throw new Error(`Valid backup TOC validation failed: ${validListRes.stderr}`);
    }

    const restoreStart = Date.now();
    runPgRestore(params.restoreAdminUrl, archiveBuf, container);
    const restoreDurationMs = Date.now() - restoreStart;

    // Synchronize post-restore least-privilege role grants if cluster roles exist
    const roleCheck = await params.restorePool.query(`SELECT COUNT(*)::int AS cnt FROM pg_roles WHERE rolname = 'qcom_app_runtime'`);
    if ((roleCheck.rows[0]?.cnt ?? 0) > 0) {
      await applyPostMigrationRoleGrants(params.restorePool);
    }

    const restoredCounts = await collectRowCounts(params.restorePool);
    for (const [tbl, expected] of Object.entries(preBackupCounts)) {
      if (restoredCounts[tbl] !== expected) {
        throw new Error(
          `Restored count mismatch for '${tbl}': expected pre-backup=${expected}, got restored=${restoredCounts[tbl]}`
        );
      }
    }

    const restoredCatalog = await collectSchemaCatalogCounts(params.restorePool);
    if (!restoredCatalog.extensions.includes('uuid-ossp')) {
      throw new Error(`Restored database missing required extension 'uuid-ossp'.`);
    }
    for (const sourceExt of sourceCatalog.extensions) {
      if (!restoredCatalog.extensions.includes(sourceExt)) {
        throw new Error(`Restored database missing source extension '${sourceExt}'.`);
      }
    }
    if (restoredCatalog.constraints < sourceCatalog.constraints) {
      throw new Error(`Restored constraints count (${restoredCatalog.constraints}) < source (${sourceCatalog.constraints}).`);
    }
    if (restoredCatalog.indexes < sourceCatalog.indexes) {
      throw new Error(`Restored indexes count (${restoredCatalog.indexes}) < source (${sourceCatalog.indexes}).`);
    }
    if (restoredCatalog.triggers < sourceCatalog.triggers) {
      throw new Error(`Restored triggers count (${restoredCatalog.triggers}) < source (${sourceCatalog.triggers}).`);
    }
    if (restoredCatalog.functions < sourceCatalog.functions) {
      throw new Error(`Restored functions count (${restoredCatalog.functions}) < source (${sourceCatalog.functions}).`);
    }
    if (restoredCatalog.schemaMigrationsCount !== sourceCatalog.schemaMigrationsCount) {
      throw new Error(`Restored schema_migrations count (${restoredCatalog.schemaMigrationsCount}) !== source (${sourceCatalog.schemaMigrationsCount}).`);
    }

    // Verify LEDGER_IMMUTABLE trigger actively blocks historical mutation on restored DB
    let ledgerImmutabilityTriggerVerified = false;
    const sampleGl = await params.restorePool.query(`SELECT id FROM general_ledger_entries LIMIT 1`);
    if (sampleGl.rows.length > 0) {
      try {
        await params.restorePool.query(`UPDATE general_ledger_entries SET amount = amount WHERE id = $1`, [sampleGl.rows[0].id]);
        throw new Error('Restored database failed to block UPDATE on immutable general_ledger_entries!');
      } catch (err: any) {
        if (/LEDGER_IMMUTABLE/i.test(String(err?.message || ''))) {
          ledgerImmutabilityTriggerVerified = true;
        } else {
          throw err;
        }
      }
    }

    // Verify application readiness + reconciliation against the restored pool cleanly
    let prevPool: pg.Pool | null = null;
    try {
      prevPool = getPool();
    } catch {
      prevPool = null;
    }
    let appReadinessVerified = false;
    let reconciliationDiscrepanciesFound = 0;
    setPool(params.restorePool);
    try {
      const health = await checkDatabaseHealth();
      if (!health.alive) {
        throw new Error(`Restored DB failed application health probe: ${health.error || 'unknown'}`);
      }
      appReadinessVerified = true;
      const recon = await paymentReconciliationService.runReconciliation({
        runType: 'TEST',
        triggeredBy: 'backup_restore_verify',
        orderId: params.verifyOrderReconciliationId,
      });
      reconciliationDiscrepanciesFound = recon.discrepanciesFound;
    } finally {
      setPool(prevPool);
    }

    metricsService.recordInfrastructureVerificationStatus(
      'backup',
      'PASSED',
      `bytes=${archiveBuf.length}, restoreMs=${restoreDurationMs}, constraints=${restoredCatalog.constraints}, triggers=${restoredCatalog.triggers}`
    );

    return {
      backupFile,
      checksumSha256,
      backupBytes: archiveBuf.length,
      backupDurationMs,
      restoreDurationMs,
      corruptedBackupRejected,
      preBackupCounts,
      postMutationOriginalCounts,
      restoredCounts,
      extensionsVerified: restoredCatalog.extensions,
      constraintsParity: { sourceCount: sourceCatalog.constraints, restoredCount: restoredCatalog.constraints },
      indexesParity: { sourceCount: sourceCatalog.indexes, restoredCount: restoredCatalog.indexes },
      triggersParity: { sourceCount: sourceCatalog.triggers, restoredCount: restoredCatalog.triggers },
      functionsParity: { sourceCount: sourceCatalog.functions, restoredCount: restoredCatalog.functions },
      schemaMigrationsParity: {
        sourceCount: sourceCatalog.schemaMigrationsCount,
        restoredCount: restoredCatalog.schemaMigrationsCount,
        latestVersion: restoredCatalog.latestMigration,
      },
      ledgerImmutabilityTriggerVerified,
      appReadinessVerified,
      reconciliationDiscrepanciesFound,
      mode: container ? 'docker-exec' : 'local-pg-client',
    };
  } catch (err: any) {
    metricsService.recordInfrastructureVerificationStatus('backup', 'FAILED', err?.message || 'Backup/restore verification failed');
    throw err;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
