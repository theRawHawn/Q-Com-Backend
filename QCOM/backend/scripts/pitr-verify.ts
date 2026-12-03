import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runMigrations } from '../src/database/migrator.js';
import { metricsService } from '../src/modules/observability/metricsService.js';

export interface PitrVerificationResult {
  environmentScope: 'NON_PRODUCTION_EPHEMERAL_CONTAINER';
  managedCloudPitrProvisioned: false;
  pgVersion: string;
  baseBackupDurationMs: number;
  pitrRecoveryDurationMs: number;
  walSegmentsArchivedCount: number;
  walArchiverArchivedCount: number;
  walArchiverFailedCount: number;
  recoveryTargetTime: string;
  preBaseBackupBatchPresent: boolean;
  postBaseBackupPreTargetBatchPresent: boolean;
  postTargetBatchExcluded: boolean;
  glDoubleEntryBalanced: boolean;
  ledgerImmutabilityEnforced: boolean;
}

function runDocker(args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function getMappedHostPort(containerName: string): number {
  const portRes = runDocker(['port', containerName, '5432/tcp']);
  if (portRes.status !== 0) {
    throw new Error(`Failed to resolve mapped PG port for ${containerName}: ${portRes.stderr}`);
  }
  const line = portRes.stdout.trim().split('\n')[0] || '';
  const match = line.match(/:(\d+)$/);
  if (!match) {
    throw new Error(`Unexpected docker port output: ${portRes.stdout}`);
  }
  return Number(match[1]);
}

async function waitForPgReady(connectionString: string, timeoutMs: number = 30000): Promise<pg.Pool> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 1500 });
    try {
      await pool.query('SELECT 1');
      return pool;
    } catch {
      await pool.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`Timed out waiting for PostgreSQL container after ${timeoutMs}ms.`);
}

async function insertSyntheticGlBatch(
  pool: pg.Pool,
  transactionReference: string,
  narration: string,
  amount: number
): Promise<string> {
  const batchId = crypto.randomUUID();
  const drId = crypto.randomUUID();
  const crId = crypto.randomUUID();
  const payloadHash = crypto
    .createHash('sha256')
    .update(`${transactionReference}:${amount}:${narration}`)
    .digest('hex');

  await pool.query(
    `INSERT INTO ledger_journal_batches (
       transaction_reference, journal_batch_id, transaction_type, payload_hash, total_debits, total_credits
     )
     VALUES ($1, $2, 'ORDER_FULFILLMENT', $3, $4, $4)`,
    [transactionReference, batchId, payloadHash, amount]
  );
  await pool.query(
    `INSERT INTO general_ledger_entries (
       id, journal_batch_id, transaction_reference, transaction_type, account_code, entry_side, amount, narration
     )
     VALUES
       ($1, $3, $4, 'ORDER_FULFILLMENT', '1010', 'DEBIT', $5, $6),
       ($2, $3, $4, 'ORDER_FULFILLMENT', '2020', 'CREDIT', $5, $6)`,
    [drId, crId, batchId, transactionReference, amount, narration]
  );
  return batchId;
}

/**
 * Executes a real, non-production PostgreSQL 16.6 WAL archiving & Point-In-Time Recovery (PITR) verification
 * using isolated Docker containers and host WAL archive storage:
 *  1. Starts primary PG 16.6 container with wal_level=replica, archive_mode=on, archive_command copying WAL segments.
 *  2. Applies QCOM migrations 001-035 and writes Batch 1 (pre-pg_basebackup).
 *  3. Captures pg_basebackup (--format=tar).
 *  4. Writes Batch 2 (post-pg_basebackup, pre-recovery target — must appear via WAL replay).
 *  5. Records recovery_target_time T and named restore point, waits safely, then writes Batch 3 (post-target).
 *  6. Switches WAL segments and asserts WAL archive segments exist and pg_stat_archiver.failed_count = 0.
 *  7. Launches isolated recovery PG 16.6 container with recovery.signal + restore_command + recovery_target_time.
 *  8. Verifies Batch 1 + Batch 2 exist, Batch 3 is excluded, GL balances, and LEDGER_IMMUTABLE triggers work.
 */
export async function executeRealContainerPitrVerification(): Promise<PitrVerificationResult> {
  const dockerCheck = runDocker(['info']);
  if (dockerCheck.status !== 0) {
    const msg = 'Docker daemon unavailable; cannot execute isolated PostgreSQL 16 container WAL/PITR drill.';
    metricsService.recordInfrastructureVerificationStatus('wal', 'FAILED', msg);
    metricsService.recordInfrastructureVerificationStatus('pitr', 'FAILED', msg);
    throw new Error(msg);
  }

  const runSuffix = crypto.randomBytes(5).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `qcom-pitr-${runSuffix}-`));
  const walDir = path.join(tmpDir, 'wal_archive');
  const baseBackupArchiveDir = path.join(tmpDir, 'basebackup_tar');
  const restoredDataDir = path.join(tmpDir, 'restored_pgdata');

  await fs.mkdir(walDir, { recursive: true });
  await fs.mkdir(baseBackupArchiveDir, { recursive: true });
  await fs.mkdir(restoredDataDir, { recursive: true });
  await fs.chmod(tmpDir, 0o777);
  await fs.chmod(walDir, 0o777);
  await fs.chmod(baseBackupArchiveDir, 0o777);
  await fs.chmod(restoredDataDir, 0o777);

  const srcContainer = `qcom-pitr-src-${runSuffix}`;
  const recContainer = `qcom-pitr-rec-${runSuffix}`;
  const pgPassword = `pitr_${crypto.randomBytes(8).toString('hex')}`;

  let srcPool: pg.Pool | null = null;
  let recPool: pg.Pool | null = null;

  try {
    // 1. Launch primary PG 16.6 with continuous WAL archiving enabled
    const startSrc = runDocker([
      'run', '-d',
      '--name', srcContainer,
      '-e', `POSTGRES_USER=postgres`,
      '-e', `POSTGRES_PASSWORD=${pgPassword}`,
      '-e', `POSTGRES_DB=qcom_pitr_src`,
      '-p', '127.0.0.1:0:5432',
      '-v', `${walDir}:/wal_archive`,
      'postgis/postgis:16-3.4-alpine',
      'postgres',
      '-c', 'wal_level=replica',
      '-c', 'archive_mode=on',
      '-c', 'archive_timeout=2',
      '-c', 'archive_command=test ! -f /wal_archive/%f && cp %p /wal_archive/%f',
    ]);
    if (startSrc.status !== 0) {
      throw new Error(`Failed to start primary PITR PG container: ${startSrc.stderr}`);
    }

    const srcPort = getMappedHostPort(srcContainer);
    const srcConnUrl = `postgresql://postgres:${pgPassword}@127.0.0.1:${srcPort}/qcom_pitr_src`;
    srcPool = await waitForPgReady(srcConnUrl, 30000);

    const verRes = await srcPool.query<{ version: string }>(`SELECT version() AS version`);
    const pgVersion = verRes.rows[0]?.version || 'PostgreSQL 16';

    // Apply full QCOM schema 001-034 on PITR primary
    await runMigrations({ poolOverride: srcPool });
    await srcPool.query(
      `INSERT INTO general_ledger_accounts (account_code, account_name, category, normal_balance)
       VALUES
         ('1010', 'Gateway Clearing Cash', 'ASSET', 'DEBIT'),
         ('2020', 'Seller Payable Clearing', 'LIABILITY', 'CREDIT')
       ON CONFLICT (account_code) DO NOTHING`
    );

    // 2. Write Batch 1 BEFORE pg_basebackup
    const preBaseKey = `PITR_PRE_BASE_${runSuffix}`;
    await insertSyntheticGlBatch(srcPool, preBaseKey, 'PITR Batch 1 Pre-BaseBackup', 1500.0);

    // 3. Capture real physical pg_basebackup
    const baseStart = Date.now();
    const baseRes = runDocker([
      'exec', srcContainer,
      'pg_basebackup', '-U', 'postgres', '-D', '/tmp/pitr_basebackup', '-Ft', '-z', '-X', 'none', '-c', 'fast',
    ]);
    if (baseRes.status !== 0) {
      throw new Error(`pg_basebackup failed: ${baseRes.stderr}`);
    }
    const baseBackupDurationMs = Date.now() - baseStart;

    const cpOut = runDocker(['cp', `${srcContainer}:/tmp/pitr_basebackup/.`, baseBackupArchiveDir]);
    if (cpOut.status !== 0) {
      throw new Error(`docker cp basebackup failed: ${cpOut.stderr}`);
    }

    // 4. Write Batch 2 AFTER pg_basebackup but BEFORE recovery target (tests real WAL replay)
    const preTargetWalKey = `PITR_WAL_PRE_TARGET_${runSuffix}`;
    await insertSyntheticGlBatch(srcPool, preTargetWalKey, 'PITR Batch 2 Post-BaseBackup Pre-Target', 2750.0);

    // Record exact target timestamp and named restore point
    await srcPool.query(`SELECT pg_create_restore_point('qcom_pitr_target')`);
    const tsRes = await srcPool.query<{ target_ts: string }>(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00') AS target_ts`
    );
    const recoveryTargetTime = tsRes.rows[0].target_ts;

    // Wait briefly so post-target transaction has strictly later WAL commit timestamp
    await new Promise((r) => setTimeout(r, 1200));

    // 5. Write Batch 3 STRICTLY AFTER recovery target (must NOT appear after PITR!)
    const postTargetKey = `PITR_POST_TARGET_${runSuffix}`;
    await insertSyntheticGlBatch(srcPool, postTargetKey, 'PITR Batch 3 Post-Target Accidental Write', 9999.0);

    // Force WAL segment switch & poll pg_stat_archiver until archived segments flush cleanly
    await srcPool.query(`SELECT pg_switch_wal()`);
    await srcPool.query(`SELECT pg_switch_wal()`);
    let walArchiverArchivedCount = 0;
    let walArchiverFailedCount = 0;
    let walSegmentsArchivedCount = 0;
    const walWaitStart = Date.now();
    while (Date.now() - walWaitStart < 10000) {
      const archiverRes = await srcPool.query<{ archived_count: string; failed_count: string }>(
        `SELECT archived_count, failed_count FROM pg_stat_archiver`
      );
      walArchiverArchivedCount = Number(archiverRes.rows[0]?.archived_count ?? 0);
      walArchiverFailedCount = Number(archiverRes.rows[0]?.failed_count ?? 0);
      const walFiles = await fs.readdir(walDir);
      walSegmentsArchivedCount = walFiles.filter((f) => /^[0-9A-F]{24}$/.test(f)).length;
      if (walSegmentsArchivedCount >= 2 && walArchiverArchivedCount >= 2) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    if (walSegmentsArchivedCount === 0 || walArchiverFailedCount > 0) {
      throw new Error(
        `WAL archiving check failed: segments=${walSegmentsArchivedCount}, failed_count=${walArchiverFailedCount}`
      );
    }

    await srcPool.end();
    srcPool = null;

    // 6. Unpack physical basebackup on host and stage recovery.signal + postgresql.auto.conf for PITR container
    const tarExtract = spawnSync('tar', ['-xzf', path.join(baseBackupArchiveDir, 'base.tar.gz'), '-C', restoredDataDir], {
      encoding: 'utf8',
    });
    if (tarExtract.status !== 0) {
      throw new Error(`Failed to extract base.tar.gz: ${tarExtract.stderr}`);
    }
    await fs.mkdir(path.join(restoredDataDir, 'pg_wal', 'archive_status'), { recursive: true });
    const pgWalTar = path.join(baseBackupArchiveDir, 'pg_wal.tar.gz');
    try {
      await fs.access(pgWalTar);
      spawnSync('tar', ['-xzf', pgWalTar, '-C', path.join(restoredDataDir, 'pg_wal')], { encoding: 'utf8' });
    } catch {
      // -X none skips pg_wal.tar.gz cleanly
    }

    await fs.writeFile(path.join(restoredDataDir, 'recovery.signal'), '');
    await fs.writeFile(
      path.join(restoredDataDir, 'postgresql.auto.conf'),
      [
        `restore_command = 'cp /wal_archive/%f %p'`,
        `recovery_target_time = '${recoveryTargetTime}'`,
        `recovery_target_inclusive = 'true'`,
        `recovery_target_action = 'promote'`,
        `archive_mode = 'off'`,
      ].join('\n') + '\n'
    );
    // Ensure strict 0700 permissions for PostgreSQL data dir via alpine container ownership prep
    const recStart = Date.now();
    const prepContainer = runDocker([
      'run', '-d',
      '--name', recContainer,
      '-e', 'PGDATA=/var/lib/postgresql/data_restored',
      '-p', '127.0.0.1:0:5432',
      '-v', `${restoredDataDir}:/var/lib/postgresql/data_restored`,
      '-v', `${walDir}:/wal_archive:ro`,
      'postgis/postgis:16-3.4-alpine',
      'sh', '-c',
      'chown -R postgres:postgres /var/lib/postgresql/data_restored && chmod 700 /var/lib/postgresql/data_restored && exec su-exec postgres postgres -D /var/lib/postgresql/data_restored',
    ]);
    if (prepContainer.status !== 0) {
      throw new Error(`Failed to start PITR recovery container: ${prepContainer.stderr}`);
    }

    const recPort = getMappedHostPort(recContainer);
    const recConnUrl = `postgresql://postgres:${pgPassword}@127.0.0.1:${recPort}/qcom_pitr_src`;
    recPool = await waitForPgReady(recConnUrl, 45000);

    // Wait for recovery promotion to complete
    const promoWaitStart = Date.now();
    while (Date.now() - promoWaitStart < 20000) {
      const inRec = await recPool.query<{ in_rec: boolean }>(`SELECT pg_is_in_recovery() AS in_rec`);
      if (inRec.rows[0]?.in_rec === false) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const pitrRecoveryDurationMs = Date.now() - recStart;

    const batchesRes = await recPool.query<{ transaction_reference: string }>(
      `SELECT transaction_reference FROM ledger_journal_batches WHERE transaction_reference IN ($1, $2, $3)`,
      [preBaseKey, preTargetWalKey, postTargetKey]
    );
    const keys = new Set(batchesRes.rows.map((r) => r.transaction_reference));
    const preBaseBackupBatchPresent = keys.has(preBaseKey);
    const postBaseBackupPreTargetBatchPresent = keys.has(preTargetWalKey);
    const postTargetBatchExcluded = !keys.has(postTargetKey);

    const glRes = await recPool.query<{ dr: string; cr: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN entry_side = 'DEBIT' THEN amount ELSE 0 END), 0)::text AS dr,
         COALESCE(SUM(CASE WHEN entry_side = 'CREDIT' THEN amount ELSE 0 END), 0)::text AS cr
       FROM general_ledger_entries`
    );
    const glDoubleEntryBalanced =
      Number(glRes.rows[0]?.dr) > 0 && Number(glRes.rows[0]?.dr).toFixed(2) === Number(glRes.rows[0]?.cr).toFixed(2);

    let ledgerImmutabilityEnforced = false;
    try {
      await recPool.query(`UPDATE general_ledger_entries SET amount = amount`);
    } catch (err: any) {
      if (/LEDGER_IMMUTABLE/i.test(String(err?.message || ''))) {
        ledgerImmutabilityEnforced = true;
      }
    }

    if (
      !preBaseBackupBatchPresent ||
      !postBaseBackupPreTargetBatchPresent ||
      !postTargetBatchExcluded ||
      !glDoubleEntryBalanced ||
      !ledgerImmutabilityEnforced
    ) {
      throw new Error(
        `PITR assertion failed: preBase=${preBaseBackupBatchPresent}, postBasePreTarget=${postBaseBackupPreTargetBatchPresent}, postTargetExcluded=${postTargetBatchExcluded}, glBalanced=${glDoubleEntryBalanced}, immutable=${ledgerImmutabilityEnforced}`
      );
    }

    metricsService.recordInfrastructureVerificationStatus(
      'wal',
      'PASSED',
      `segments=${walSegmentsArchivedCount}, failed=${walArchiverFailedCount}`
    );
    metricsService.recordInfrastructureVerificationStatus(
      'pitr',
      'PASSED',
      `baseMs=${baseBackupDurationMs}, recoverMs=${pitrRecoveryDurationMs}`
    );

    return {
      environmentScope: 'NON_PRODUCTION_EPHEMERAL_CONTAINER',
      managedCloudPitrProvisioned: false,
      pgVersion,
      baseBackupDurationMs,
      pitrRecoveryDurationMs,
      walSegmentsArchivedCount,
      walArchiverArchivedCount,
      walArchiverFailedCount,
      recoveryTargetTime,
      preBaseBackupBatchPresent,
      postBaseBackupPreTargetBatchPresent,
      postTargetBatchExcluded,
      glDoubleEntryBalanced,
      ledgerImmutabilityEnforced,
    };
  } catch (err: any) {
    metricsService.recordInfrastructureVerificationStatus('wal', 'FAILED', err?.message || 'WAL check failed');
    metricsService.recordInfrastructureVerificationStatus('pitr', 'FAILED', err?.message || 'PITR check failed');
    throw err;
  } finally {
    if (srcPool) await srcPool.end().catch(() => {});
    if (recPool) await recPool.end().catch(() => {});
    runDocker(['rm', '-f', srcContainer]);
    runDocker(['rm', '-f', recContainer]);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  executeRealContainerPitrVerification()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[PITR Verify Failed]', err.message);
      process.exit(1);
    });
}
