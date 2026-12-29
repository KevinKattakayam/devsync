import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { GenericContainer } from 'testcontainers';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import * as Y from 'yjs';
import { PrismaClient } from '@prisma/client';
import { verifyStagingSchema } from '../docker/staging-schema-check.mjs';

async function verifyRestoredApplication(databaseUrl) {
  const redis = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
  const stops = [];
  try {
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise((done) => listener.close(done));
    const origin = `http://127.0.0.1:${port}`;
    const secret = randomBytes(32).toString('hex');
    const env = {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
      E2E_RUN_SECRET: secret,
      ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      FRONTEND_URL: 'http://127.0.0.1:3001',
      OTEL_SDK_DISABLED: 'true',
      GROQ_API_KEY: '',
      OPENAI_API_KEY: '',
    };
    const launch = (args, environment) => {
      const child = spawn(process.execPath, args, { env: environment, stdio: 'ignore' });
      const exited = new Promise((done) => {
        child.once('exit', done);
        child.once('error', done);
      });
      stops.push(async () => {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 16000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      });
      return child;
    };
    const app = launch(['--import', 'tsx', 'testing/server.ts'], env);
    const deadline = performance.now() + 30000;
    let ready = false;
    while (!ready && performance.now() < deadline && app.exitCode === null) {
      try {
        ready = (await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        await delay(100);
      }
    }
    assert.equal(ready, true, 'fresh restored API must start');
    async function signIn(email) {
      const result = await fetch(`${origin}/__test/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-e2e-run-secret': secret },
        body: JSON.stringify({ email }),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(result.status, 200);
      const cookie = result.headers.getSetCookie()[0]?.split(';')[0];
      assert.ok(cookie, 'fixture session was issued');
      return cookie;
    }
    const owner = await signIn('restore@example.invalid');
    const outsider = await signIn('outsider@example.invalid');
    const documentUrl = `${origin}/api/v1/documents/restore-doc`;
    const request = (cookie, extra = {}) =>
      fetch(documentUrl, {
        ...extra,
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
    const before = await request(owner);
    assert.equal(before.status, 200);
    const baseline = await before.json();
    assert.equal(baseline.crdtRevision, 7);
    const canonical = await fetch(`${documentUrl}/export-markdown`, {
      headers: { Cookie: owner },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(canonical.status, 200);
    assert.match(await canonical.text(), /Restored checkpoint with journal tail/);
    const unauthorized = await request(outsider);
    assert.equal(unauthorized.status, 403);
    assert.doesNotMatch(await unauthorized.text(), /Private restore title/);
    assert.equal(
      (
        await request(outsider, {
          method: 'PATCH',
          body: JSON.stringify({ title: 'Unauthorized restore write' }),
        })
      ).status,
      403,
    );
    const after = await request(owner);
    assert.equal(after.status, 200);
    assert.deepEqual(await after.json(), baseline);
    const created = await fetch(`${origin}/api/v1/workspaces/restore-a/documents`, {
      method: 'POST',
      headers: { Cookie: owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'DevSync staging worker canary' }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(created.status, 201);
    const document = await created.json();
    launch(['dist/worker.js'], env);
    const canary = spawnSync(process.execPath, ['docker/staging-worker-check.mjs'], {
      env: {
        ...env,
        NODE_ENV: 'production',
        PROCESS_ROLE: 'worker',
        RAILWAY_PROJECT_ID: 'disposable',
        STAGING_RAILWAY_PROJECT_ID: 'disposable',
        RAILWAY_ENVIRONMENT_ID: 'disposable',
        STAGING_RAILWAY_ENVIRONMENT_ID: 'disposable',
        RAILWAY_SERVICE_ID: 'disposable-worker',
        STAGING_RAILWAY_WORKER_SERVICE_ID: 'disposable-worker',
        RAILWAY_DEPLOYMENT_ID: 'disposable-attempt',
        STAGING_RAILWAY_WORKER_DEPLOYMENT_ID: 'disposable-attempt',
        REVIEWED_SHA: 'a'.repeat(40),
        RAILWAY_GIT_COMMIT_SHA: 'a'.repeat(40),
        STAGING_CANARY_WORKSPACE_ID: 'restore-a',
        STAGING_CANARY_DOCUMENT_ID: document.id,
      },
      encoding: 'utf8',
      timeout: 50000,
    });
    assert.equal(canary.status, 0, 'existing disposable worker must complete the private canary');
    const confirmation = canary.stdout.split('\n').find((line) => line.startsWith('{"status":'));
    assert.ok(confirmation, 'private canary completed with a sanitized result');
    const result = JSON.parse(confirmation);
    assert.equal(result.deploymentId, 'disposable-attempt');
    assert.equal(result.commit, 'a'.repeat(40));
  } finally {
    await Promise.allSettled(stops.map((stop) => stop()));
    await redis.stop();
  }
}

test(
  'restores the migrated application schema, Yjs journal and tenant policy',
  { timeout: 180000 },
  async () => {
    const container = await new PostgreSqlContainer('pgvector/pgvector:pg16')
      .withDatabase('devsync_e2e_restore')
      .start();
    const source = new pg.Client({ connectionString: container.getConnectionUri() });
    let target;
    try {
      const migration = spawnSync(
        process.execPath,
        ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
        {
          cwd: process.cwd(),
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            DATABASE_URL: container.getConnectionUri(),
          },
          stdio: 'ignore',
          timeout: 120000,
        },
      );
      assert.equal(migration.status, 0, 'disposable migrations must succeed');
      await source.connect();
      await source.query(`INSERT INTO "User" (id, "clerkId", email, "updatedAt") VALUES ('restore-user', 'user_fixture_owner', 'restore@example.invalid', NOW()), ('restore-outsider', 'user_fixture_editor', 'outsider@example.invalid', NOW());
      INSERT INTO "Workspace" (id, name, slug, "updatedAt") VALUES ('restore-a', 'DevSync staging worker canary', 'restore-a', NOW()), ('restore-b', 'B', 'restore-b', NOW());
      INSERT INTO "WorkspaceMember" (id, "userId", "workspaceId", role) VALUES ('restore-owner-member', 'restore-user', 'restore-a', 'OWNER'), ('restore-outsider-member', 'restore-outsider', 'restore-b', 'OWNER');
      INSERT INTO "Document" (id, title, "authorId", "workspaceId", "updatedAt", "crdtRevision") VALUES ('restore-doc', 'Private restore title', 'restore-user', 'restore-a', NOW(), 7)`);
      await source.query(`INSERT INTO "Board" (id, name, "workspaceId", "updatedAt") VALUES ('restore-board', 'Board before backup', 'restore-a', NOW());
      INSERT INTO "Column" (id, name, position, "boardId") VALUES ('restore-column', 'In progress', 1, 'restore-board');
      INSERT INTO "Task" (id, title, description, position, "columnId", "assigneeId", "updatedAt") VALUES ('restore-task', 'Task before backup', 'Synthetic task details', 2, 'restore-column', 'restore-user', NOW());
      INSERT INTO "Snippet" (id, title, code, language, "authorId", "workspaceId", "updatedAt") VALUES ('restore-snippet', 'Snippet before backup', 'const fixture = 1;', 'javascript', 'restore-user', 'restore-a', NOW());`);
      const checkpoint = new Y.Doc();
      const paragraph = new Y.XmlElement('paragraph');
      const paragraphText = new Y.XmlText();
      paragraphText.insert(0, 'Restored checkpoint');
      paragraph.insert(0, [paragraphText]);
      checkpoint.getXmlFragment('default').insert(0, [paragraph]);
      const snapshot = Buffer.from(Y.encodeStateAsUpdate(checkpoint));
      await source.query('UPDATE "Document" SET "yjsState" = $1 WHERE id = $2', [
        snapshot,
        'restore-doc',
      ]);
      const document = new Y.Doc();
      document.getText('content').insert(0, 'Synthetic application journal');
      Y.applyUpdate(document, snapshot);
      const restoredText = document.getXmlFragment('default').get(0).get(0);
      restoredText.insert(restoredText.length, ' with journal tail');
      const update = Buffer.from(Y.encodeStateAsUpdate(document, Y.encodeStateVector(checkpoint)));
      document.destroy();
      checkpoint.destroy();
      const digest = createHash('sha256').update(update).digest('hex');
      await source.query(
        'INSERT INTO "DocumentUpdate" ("documentId", "workspaceId", digest, update) VALUES ($1, $2, $3, $4)',
        ['restore-doc', 'restore-a', digest, update],
      );
      const tableNames = await source.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      );
      const counts = async (client) => {
        const result = {};
        for (const { tablename } of tableNames.rows) {
          const identifier = `"${tablename.replaceAll('"', '""')}"`;
          result[tablename] = (
            await client.query(`SELECT count(*)::int AS count FROM ${identifier}`)
          ).rows[0].count;
        }
        return result;
      };
      const originalCounts = await counts(source);
      const dump = await container.exec([
        'pg_dump',
        '-U',
        container.getUsername(),
        '-Fc',
        '-f',
        '/tmp/application-restore.dump',
        container.getDatabase(),
      ]);
      assert.equal(dump.exitCode, 0, 'application-schema dump must succeed');
      await source.query('CREATE DATABASE devsync_e2e_restored');
      const restore = await container.exec([
        'pg_restore',
        '-U',
        container.getUsername(),
        '-d',
        'devsync_e2e_restored',
        '/tmp/application-restore.dump',
      ]);
      assert.equal(restore.exitCode, 0, 'application-schema restore must succeed');
      const uri = new URL(container.getConnectionUri());
      uri.pathname = '/devsync_e2e_restored';
      target = new pg.Client({ connectionString: uri.toString() });
      await target.connect();
      assert.deepEqual(
        (
          await target.query(
            `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
          )
        ).rows,
        tableNames.rows,
      );
      const policies = `SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname`;
      assert.deepEqual((await target.query(policies)).rows, (await source.query(policies)).rows);
      const rls = `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`;
      assert.deepEqual((await target.query(rls)).rows, (await source.query(rls)).rows);
      assert.deepEqual(await counts(target), originalCounts);
      for (const query of [
        `SELECT t.*, c."boardId", b."workspaceId" FROM "Task" t
         JOIN "Column" c ON c.id = t."columnId" JOIN "Board" b ON b.id = c."boardId"
         WHERE t.id = 'restore-task'`,
        `SELECT * FROM "Snippet" WHERE id = 'restore-snippet'`,
      ]) {
        const expected = (await source.query(query)).rows;
        assert.equal(expected.length, 1);
        assert.deepEqual((await target.query(query)).rows, expected);
      }
      const stored = await target.query(
        'SELECT update FROM "DocumentUpdate" WHERE "documentId" = $1',
        ['restore-doc'],
      );
      assert.equal(stored.rows.length, 1);
      const recovered = new Y.Doc();
      Y.applyUpdate(recovered, stored.rows[0].update);
      assert.equal(recovered.getText('content').toString(), 'Synthetic application journal');
      const restored = await target.query('SELECT "yjsState" FROM "Document" WHERE id = $1', [
        'restore-doc',
      ]);
      assert.deepEqual(restored.rows[0].yjsState, snapshot);
      Y.applyUpdate(recovered, restored.rows[0].yjsState);
      assert.match(
        recovered.getXmlFragment('default').toString(),
        /Restored checkpoint with journal tail/,
      );
      recovered.destroy();
      const membership =
        'SELECT "userId", "workspaceId", role FROM "WorkspaceMember" ORDER BY "userId"';
      assert.deepEqual(
        (await target.query(membership)).rows,
        (await source.query(membership)).rows,
      );
      const password = randomBytes(24).toString('hex');
      await target.query(
        `CREATE ROLE devsync_runtime LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`,
      );
      await target.query(
        await readFile(new URL('../docker/grant-runtime.sql', import.meta.url), 'utf8'),
      );
      const runtime = new URL(uri);
      runtime.username = 'devsync_runtime';
      runtime.password = password;
      const runtimeDb = new PrismaClient({ datasourceUrl: runtime.toString() });
      try {
        const schema = await verifyStagingSchema(runtimeDb);
        assert.ok(schema.migrations > 0);
      } finally {
        await runtimeDb.$disconnect();
      }
      await target.query(
        'CREATE ROLE audit_restore_reader NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT USAGE ON SCHEMA public TO audit_restore_reader; GRANT SELECT ON "Document", "Task", "Column", "Board", "Snippet" TO audit_restore_reader',
      );
      await target.query('BEGIN; SET LOCAL ROLE audit_restore_reader');
      const tenantCounts = `SELECT
        (SELECT count(*)::int FROM "Document") AS documents,
        (SELECT count(*)::int FROM "Task") AS tasks,
        (SELECT count(*)::int FROM "Snippet") AS snippets`;
      try {
        await target.query("SELECT set_config('app.current_tenant_id', 'restore-a', true)");
        assert.deepEqual((await target.query(tenantCounts)).rows[0], {
          documents: 1,
          tasks: 1,
          snippets: 1,
        });
        await target.query("SELECT set_config('app.current_tenant_id', 'restore-b', true)");
        assert.deepEqual((await target.query(tenantCounts)).rows[0], {
          documents: 0,
          tasks: 0,
          snippets: 0,
        });
      } finally {
        await target.query('ROLLBACK');
      }
      await verifyRestoredApplication(runtime.toString());
    } finally {
      await Promise.allSettled([target?.end(), source.end()]);
      await container.stop();
    }
  },
);
