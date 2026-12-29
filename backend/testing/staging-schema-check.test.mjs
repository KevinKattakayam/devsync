import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { verifyStagingSchema } from '../docker/staging-schema-check.mjs';

test('private schema verification requires exact completed migrations and safe runtime authority', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'devsync-migration-check-'));
  try {
    const name = '20260101000000_fixture';
    const sql = 'SELECT 1;\n';
    await mkdir(join(directory, name));
    await writeFile(join(directory, name, 'migration.sql'), sql);
    const migrations = pathToFileURL(directory + '/');
    const row = {
      migration_name: name,
      checksum: createHash('sha256').update(sql).digest('hex'),
      finished_at: new Date(),
      rolled_back_at: null,
    };
    const runtime = {
      privileged: false,
      member: false,
      database_create: false,
      schema_create: false,
      owns_object: false,
    };
    function database(rows, role = runtime, vector = true) {
      const results = [[role], rows, [{ postgres16: true, vector }]];
      return {
        async $queryRaw() {
          return results.shift();
        },
      };
    }
    assert.deepEqual(await verifyStagingSchema(database([row]), migrations), {
      migrations: 1,
      postgres16: true,
      pgvector: true,
      runtimeRole: 'verified',
    });
    for (const rows of [
      [],
      [{ ...row, finished_at: null }],
      [{ ...row, checksum: 'bad' }],
      [row, row],
    ])
      await assert.rejects(verifyStagingSchema(database(rows), migrations), /applied migrations/);
    await assert.rejects(
      verifyStagingSchema(database([row], { ...runtime, privileged: true }), migrations),
      /Unsafe database runtime role/,
    );
    await assert.rejects(
      verifyStagingSchema(database([row], runtime, false), migrations),
      /PostgreSQL 16 with pgvector/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
