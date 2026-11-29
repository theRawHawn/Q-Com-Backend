import { runMigrations } from '../src/database/migrator.js';
import { createMigrationPool, closePool } from '../src/database/connection.js';
import { sanitizeConnectionString, env } from '../src/config/env.js';

async function main() {
  const migrationUrl = process.env.DATABASE_MIGRATION_URL || env.DATABASE_MIGRATION_URL || env.DATABASE_URL;
  console.log(`[Migration CLI] Starting QCOM database migration on ${sanitizeConnectionString(migrationUrl)}...`);
  const migPool = createMigrationPool();
  try {
    const applied = await runMigrations({ poolOverride: migPool });
    console.log(`[Migration CLI] Done. Applied ${applied.length} migrations.`);
  } catch (err: any) {
    console.error('[Migration CLI] Migration run failed:', err.message);
    process.exit(1);
  } finally {
    await closePool();
  }
}

main();
