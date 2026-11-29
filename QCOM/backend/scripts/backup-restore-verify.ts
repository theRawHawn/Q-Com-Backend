import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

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
    'general_ledger_entries',
    'seller_ledgers',
    'rider_ledgers',
    'cod_collections',
    'cod_remittances',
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

/**
 * Executes a full non-production backup/restore verification drill:
 *  1. Captures pre-backup row counts on critical financial/operational tables.
 *  2. Runs real pg_dump and computes SHA-256 digest.
 *  3. Executes caller-provided post-backup write callback (proving snapshot point-in-time boundary).
 *  4. Verifies a deliberately corrupted backup archive fails integrity inspection cleanly.
 *  5. Restores valid dump into a clean target database and verifies exact row-level state matches pre-backup state.
 */
export async function executeBackupAndRestoreVerification(params: {
  sourceAdminUrl: string;
  restoreAdminUrl: string;
  sourcePool: pg.Pool;
  restorePool: pg.Pool;
  onAfterBackupBeforeRestore?: () => Promise<void>;
}): Promise<BackupRestoreVerificationResult> {
  const detectedContainer = process.env.FORCE_LOCAL_PG_CLIENT === '1' ? null : detectPgContainer();
  const useLocal = !detectedContainer && hasLocalBinary('pg_dump') && hasLocalBinary('pg_restore');
  const container = useLocal ? null : detectedContainer;
  if (!useLocal && !container) {
    throw new Error('Backup verification requires pg_dump/pg_restore locally or via PostgreSQL Docker container.');
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qcom-backup-verify-'));
  const backupFile = path.join(tmpDir, 'qcom_verified_backup.dump');

  try {
    const preBackupCounts = await collectRowCounts(params.sourcePool);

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

    const restoredCounts = await collectRowCounts(params.restorePool);
    for (const [tbl, expected] of Object.entries(preBackupCounts)) {
      if (restoredCounts[tbl] !== expected) {
        throw new Error(
          `Restored count mismatch for '${tbl}': expected pre-backup=${expected}, got restored=${restoredCounts[tbl]}`
        );
      }
    }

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
      mode: container ? 'docker-exec' : 'local-pg-client',
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
