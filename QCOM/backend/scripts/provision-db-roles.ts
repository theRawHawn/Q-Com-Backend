import pg from 'pg';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export interface DbRolePasswords {
  migratorPassword: string;
  appRuntimePassword: string;
  readOnlyPassword: string;
}

export interface ProvisionedRoleUrls {
  migrationUrl: string;
  appRuntimeUrl: string;
  readOnlyUrl: string;
}

function escapeSqlIdentifier(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Invalid SQL identifier: ${ident}`);
  }
  return `"${ident}"`;
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export function buildRoleConnectionUrl(
  baseUrl: string,
  username: string,
  password: string,
  dbNameOverride?: string
): string {
  const parsed = new URL(baseUrl);
  parsed.username = username;
  parsed.password = password;
  if (dbNameOverride) {
    parsed.pathname = `/${dbNameOverride}`;
  }
  return parsed.toString();
}

/**
 * Provisions three strictly segregated PostgreSQL roles on a target database:
 *  - qcom_migrator    : Owner of targetDb + public tables (NOSUPERUSER, CREATEDB disabled unless needed, owns schema DDL)
 *  - qcom_app_runtime : Least-privilege runtime DML role (NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS)
 *  - qcom_readonly    : Read-only SELECT role excluding auth/OTP secrets
 *
 * Also applies schema/table/sequence grants and revocations after migrations have been executed,
 * or pre-grants schema permissions before migrations run so qcom_migrator owns created tables.
 */
export async function provisionLeastPrivilegeRoles(
  adminPool: pg.Pool,
  targetDatabase: string,
  passwords: DbRolePasswords
): Promise<void> {
  const dbIdent = escapeSqlIdentifier(targetDatabase);

  const ensureRole = async (
    roleName: string,
    password: string,
    attributes: string
  ) => {
    const res = await adminPool.query(
      `SELECT 1 FROM pg_roles WHERE rolname = $1`,
      [roleName]
    );
    if (res.rowCount === 0) {
      await adminPool.query(
        `CREATE ROLE ${escapeSqlIdentifier(roleName)} WITH LOGIN PASSWORD ${escapeSqlLiteral(password)} ${attributes}`
      );
    } else {
      await adminPool.query(
        `ALTER ROLE ${escapeSqlIdentifier(roleName)} WITH LOGIN PASSWORD ${escapeSqlLiteral(password)} ${attributes}`
      );
    }
  };

  // 1. Create or update the three segregated roles
  await ensureRole(
    'qcom_migrator',
    passwords.migratorPassword,
    'NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS'
  );
  await ensureRole(
    'qcom_app_runtime',
    passwords.appRuntimePassword,
    'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'
  );
  await ensureRole(
    'qcom_readonly',
    passwords.readOnlyPassword,
    'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'
  );

  // 2. Transfer ownership of target database to qcom_migrator (migration/DDL authority only)
  await adminPool.query(`ALTER DATABASE ${dbIdent} OWNER TO qcom_migrator`);
  await adminPool.query(`REVOKE ALL ON DATABASE ${dbIdent} FROM PUBLIC`);
  await adminPool.query(`GRANT ALL PRIVILEGES ON DATABASE ${dbIdent} TO qcom_migrator`);
  await adminPool.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO qcom_app_runtime`);
  await adminPool.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO qcom_readonly`);
}

export async function ensurePostGisExtension(targetDbAdminPool: pg.Pool): Promise<boolean> {
  const availRes = await targetDbAdminPool.query(
    `SELECT 1 FROM pg_available_extensions WHERE name = 'postgis' LIMIT 1`
  );
  if (availRes.rows.length === 0) {
    return false;
  }
  await targetDbAdminPool.query(`CREATE EXTENSION IF NOT EXISTS "postgis"`);
  return true;
}

/**
 * Prepares a fresh target database before NOSUPERUSER qcom_migrator executes migrations:
 * installs PostGIS under superuser/admin (if available) and transfers schema public to qcom_migrator.
 */
export async function prepareMigratorSchemaAndExtensions(targetDbAdminPool: pg.Pool): Promise<boolean> {
  const postgisInstalled = await ensurePostGisExtension(targetDbAdminPool).catch(() => false);
  await targetDbAdminPool.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await targetDbAdminPool.query(`ALTER SCHEMA public OWNER TO qcom_migrator`);
  await targetDbAdminPool.query(`GRANT ALL ON SCHEMA public TO qcom_migrator`);
  return postgisInstalled;
}

/**
 * Applies post-migration schema, table, sequence, and ledger immutability grants on the target DB pool
 * using an administrative / migrator connection.
 */
export async function applyPostMigrationRoleGrants(targetDbAdminPool: pg.Pool): Promise<void> {
  await prepareMigratorSchemaAndExtensions(targetDbAdminPool);

  // Restrict qcom_internal private schema so runtime/readonly cannot inspect internal security tables
  await targetDbAdminPool.query(`CREATE SCHEMA IF NOT EXISTS qcom_internal`);
  await targetDbAdminPool.query(`REVOKE ALL ON SCHEMA qcom_internal FROM PUBLIC`);
  await targetDbAdminPool.query(`REVOKE ALL ON SCHEMA qcom_internal FROM qcom_app_runtime`);
  await targetDbAdminPool.query(`REVOKE ALL ON SCHEMA qcom_internal FROM qcom_readonly`);
  await targetDbAdminPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM PUBLIC`);
  await targetDbAdminPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM qcom_app_runtime`);
  await targetDbAdminPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA qcom_internal FROM qcom_readonly`);

  // Ensure qcom_app_runtime has DML (SELECT, INSERT, UPDATE, DELETE) + sequence access ONLY, never DDL or owner privileges
  await targetDbAdminPool.query(`GRANT USAGE ON SCHEMA public TO qcom_app_runtime`);
  await targetDbAdminPool.query(`REVOKE CREATE ON SCHEMA public FROM qcom_app_runtime`);
  await targetDbAdminPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO qcom_app_runtime`);
  await targetDbAdminPool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO qcom_app_runtime`);
  await targetDbAdminPool.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE qcom_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qcom_app_runtime`
  );
  await targetDbAdminPool.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE qcom_migrator IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO qcom_app_runtime`
  );

  // Strictly block UPDATE/DELETE/TRUNCATE at PostgreSQL privilege level on immutable ledger & geo history tables
  const ledgerTables = [
    'general_ledger_entries',
    'ledger_journal_batches',
    'seller_ledgers',
    'rider_ledgers',
    'geographic_boundary_versions',
    'geographic_audit_events',
  ];
  for (const tbl of ledgerTables) {
    const exists = await targetDbAdminPool.query(`SELECT to_regclass($1) AS oid`, [`public.${tbl}`]);
    if (exists.rows[0]?.oid) {
      await targetDbAdminPool.query(`REVOKE UPDATE, DELETE, TRUNCATE ON public.${tbl} FROM PUBLIC`);
      await targetDbAdminPool.query(`REVOKE UPDATE, DELETE, TRUNCATE ON public.${tbl} FROM qcom_app_runtime`);
    }
  }

  // Strictly block DELETE/TRUNCATE on statutory/financial transactional, geographic & audit tables
  const deleteProtectedRuntimeTables = [
    'orders',
    'invoices',
    'credit_notes',
    'audit_logs',
    'payment_intents',
    'refunds',
    'cod_collections',
    'cod_remittances',
    'operational_alert_events',
    'cities',
    'operational_zones',
    'delivery_areas',
    'store_delivery_area_assignments',
  ];
  for (const tbl of deleteProtectedRuntimeTables) {
    const exists = await targetDbAdminPool.query(`SELECT to_regclass($1) AS oid`, [`public.${tbl}`]);
    if (exists.rows[0]?.oid) {
      await targetDbAdminPool.query(`REVOKE DELETE, TRUNCATE ON public.${tbl} FROM PUBLIC`);
      await targetDbAdminPool.query(`REVOKE DELETE, TRUNCATE ON public.${tbl} FROM qcom_app_runtime`);
    }
  }

  // Deny runtime access to schema_migrations tracking table
  const schemaMigExists = await targetDbAdminPool.query(`SELECT to_regclass('public.schema_migrations') AS oid`);
  if (schemaMigExists.rows[0]?.oid) {
    await targetDbAdminPool.query(`REVOKE ALL ON public.schema_migrations FROM qcom_app_runtime`);
  }

  // Ensure qcom_readonly has SELECT only on non-secret public tables
  await targetDbAdminPool.query(`GRANT USAGE ON SCHEMA public TO qcom_readonly`);
  await targetDbAdminPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM qcom_readonly`);
  await targetDbAdminPool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO qcom_readonly`);
  await targetDbAdminPool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO qcom_readonly`);
  await targetDbAdminPool.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE qcom_migrator IN SCHEMA public GRANT SELECT ON TABLES TO qcom_readonly`
  );

  const secretTables = ['auth_sessions', 'otp_challenges', 'refresh_tokens', 'webhook_events'];
  for (const tbl of secretTables) {
    const exists = await targetDbAdminPool.query(`SELECT to_regclass($1) AS oid`, [`public.${tbl}`]);
    if (exists.rows[0]?.oid) {
      await targetDbAdminPool.query(`REVOKE ALL ON public.${tbl} FROM qcom_readonly`);
    }
  }

  // Column-restrict users table for qcom_readonly (exclude password_hash, phone, email, pan_number, lockouts)
  const usersExists = await targetDbAdminPool.query(`SELECT to_regclass('public.users') AS oid`);
  if (usersExists.rows[0]?.oid) {
    await targetDbAdminPool.query(`REVOKE SELECT ON public.users FROM qcom_readonly`);
    await targetDbAdminPool.query(
      `GRANT SELECT (id, name, account_type, is_suspended, created_at, updated_at, deleted_at, anonymized_at) ON public.users TO qcom_readonly`
    );
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const adminUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error('[ProvisionRoles] Set DATABASE_ADMIN_URL or DATABASE_URL pointing to PostgreSQL superuser.');
    process.exit(1);
  }
  const targetDb = process.env.PROVISION_TARGET_DB || new URL(adminUrl).pathname.replace(/^\/+/, '') || 'qcom_db';
  const migratorPassword = process.env.QCOM_MIGRATOR_PASSWORD || (process.env.NODE_ENV === 'production' ? '' : 'qcom_migrator_pw_change_me');
  const appRuntimePassword = process.env.QCOM_APP_RUNTIME_PASSWORD || (process.env.NODE_ENV === 'production' ? '' : 'qcom_app_runtime_pw_change_me');
  const readOnlyPassword = process.env.QCOM_READONLY_PASSWORD || (process.env.NODE_ENV === 'production' ? '' : 'qcom_readonly_pw_change_me');

  if (
    process.env.NODE_ENV === 'production' &&
    [migratorPassword, appRuntimePassword, readOnlyPassword].some((pw) => !pw || pw.length < 12 || pw.includes('change_me'))
  ) {
    console.error('[ProvisionRoles] Production requires strong QCOM_MIGRATOR_PASSWORD, QCOM_APP_RUNTIME_PASSWORD, and QCOM_READONLY_PASSWORD (>= 12 chars, non-template).');
    process.exit(1);
  }

  const maintenancePool = new pg.Pool({ connectionString: adminUrl });
  provisionLeastPrivilegeRoles(maintenancePool, targetDb, {
    migratorPassword,
    appRuntimePassword,
    readOnlyPassword,
  })
    .then(async () => {
      const targetPool = new pg.Pool({
        connectionString: buildRoleConnectionUrl(adminUrl, new URL(adminUrl).username, new URL(adminUrl).password, targetDb),
      });
      try {
        await applyPostMigrationRoleGrants(targetPool);
        console.log(`[ProvisionRoles] Provisioned qcom_migrator, qcom_app_runtime, qcom_readonly on database '${targetDb}'.`);
      } finally {
        await targetPool.end();
      }
    })
    .catch((err) => {
      console.error('[ProvisionRoles] Failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => maintenancePool.end());
}
