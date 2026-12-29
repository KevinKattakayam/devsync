import assert from 'node:assert/strict';
import test from 'node:test';
import { assertStagingWorkerContext } from '../docker/staging-worker-check.mjs';

test('worker canary requires the intended Railway project, service, environment and deployment with AI off', () => {
  const valid = {
    PROCESS_ROLE: 'worker',
    NODE_ENV: 'production',
    RAILWAY_PROJECT_ID: 'staging',
    STAGING_RAILWAY_PROJECT_ID: 'staging',
    RAILWAY_ENVIRONMENT_ID: 'review',
    STAGING_RAILWAY_ENVIRONMENT_ID: 'review',
    RAILWAY_SERVICE_ID: 'worker',
    STAGING_RAILWAY_WORKER_SERVICE_ID: 'worker',
    RAILWAY_DEPLOYMENT_ID: 'candidate',
    STAGING_RAILWAY_WORKER_DEPLOYMENT_ID: 'candidate',
    REVIEWED_SHA: 'a'.repeat(40),
    RAILWAY_GIT_COMMIT_SHA: 'a'.repeat(40),
    DATABASE_URL: 'postgresql://fixture.invalid/database',
    REDIS_URL: 'redis://fixture.invalid',
    STAGING_CANARY_WORKSPACE_ID: 'disposable-workspace',
    STAGING_CANARY_DOCUMENT_ID: 'disposable-document',
  };
  assert.doesNotThrow(() => assertStagingWorkerContext(valid));
  for (const key of Object.keys(valid))
    assert.throws(
      () => assertStagingWorkerContext({ ...valid, [key]: undefined }),
      /Invalid staging worker/,
    );
  for (const change of [
    { PROCESS_ROLE: 'api' },
    { RAILWAY_PROJECT_ID: 'production' },
    { RAILWAY_ENVIRONMENT_ID: 'production' },
    { RAILWAY_SERVICE_ID: 'another-service' },
    { RAILWAY_DEPLOYMENT_ID: 'previous' },
    { RAILWAY_GIT_COMMIT_SHA: 'b'.repeat(40) },
    { GROQ_API_KEY: 'configured' },
    { OPENAI_API_KEY: 'configured' },
  ])
    assert.throws(
      () => assertStagingWorkerContext({ ...valid, ...change }),
      /Invalid staging worker/,
    );
});
