import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { assertRuntimeRole } from './runtime-role-guard.mjs';

export async function verifyStagingSchema(
  db,
  migrations = new URL('../prisma/migrations/', import.meta.url),
) {
  await assertRuntimeRole(db);
  const entries = await readdir(migrations, { withFileTypes: true });
  const expected = new Map();
  for (const entry of entries.filter((entry) => entry.isDirectory())) {
    const migration = await readFile(
      new URL(`${encodeURIComponent(entry.name)}/migration.sql`, migrations),
    );
    expected.set(entry.name, createHash('sha256').update(migration).digest('hex'));
  }
  const rows = await db.$queryRaw`
    SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"
  `;
  const active = rows.filter((row) => row.rolled_back_at === null);
  if (
    expected.size === 0 ||
    active.length !== expected.size ||
    active.some((row) => !row.finished_at || row.checksum !== expected.get(row.migration_name)) ||
    new Set(active.map((row) => row.migration_name)).size !== expected.size
  )
    throw new Error('Reviewed migrations do not match applied migrations');
  const [postgres] = await db.$queryRaw`
    SELECT current_setting('server_version_num')::int BETWEEN 160000 AND 169999 AS postgres16,
      EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS vector
  `;
  if (postgres?.postgres16 !== true || postgres.vector !== true)
    throw new Error('Review requires PostgreSQL 16 with pgvector');
  return { migrations: active.length, postgres16: true, pgvector: true, runtimeRole: 'verified' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deadline = setTimeout(() => {
    console.error('Private staging schema check timed out');
    process.exit(1);
  }, 20000);
  try {
    if (
      !process.env.DATABASE_URL ||
      (process.env.PROCESS_ROLE !== 'worker' && process.env.PROCESS_ROLE !== 'api')
    )
      throw new Error('Missing runtime context');
    const { PrismaClient } = await import('@prisma/client');
    const db = new PrismaClient();
    try {
      console.log(JSON.stringify(await verifyStagingSchema(db)));
    } finally {
      await db.$disconnect();
    }
  } catch {
    console.error('Private staging schema check failed');
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}
