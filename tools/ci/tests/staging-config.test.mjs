import test from 'node:test';
import assert from 'node:assert/strict';
import { validateStagingConfiguration } from '../staging-configuration.mjs';

const valid = {
  REVIEWED_SHA: 'a'.repeat(40),
  STAGING_RAILWAY_PROJECT_ID: 'stage-project',
  STAGING_RAILWAY_ENVIRONMENT_ID: 'stage-environment',
  STAGING_RAILWAY_API_SERVICE_ID: 'stage-api',
  STAGING_RAILWAY_WORKER_SERVICE_ID: 'stage-worker',
  PRODUCTION_RAILWAY_PROJECT_ID: 'prod-project',
  PRODUCTION_RAILWAY_ENVIRONMENT_ID: 'prod-environment',
  PRODUCTION_RAILWAY_API_SERVICE_ID: 'prod-api',
  PRODUCTION_RAILWAY_WORKER_SERVICE_ID: 'prod-worker',
  STAGING_VERCEL_PROJECT_ID: 'stage-vercel',
  PRODUCTION_VERCEL_PROJECT_ID: 'prod-vercel',
  STAGING_API_ORIGIN: 'https://api.staging.invalid',
  STAGING_FRONTEND_ORIGIN: 'https://app.staging.invalid',
  PRODUCTION_API_ORIGIN: 'https://api.production.invalid',
  PRODUCTION_FRONTEND_ORIGIN: 'https://app.production.invalid',
  STAGING_RAILWAY_TOKEN: 'fixture-token',
  STAGING_VERCEL_TOKEN: 'fixture-token',
};
test('accepts explicit distinct staging targets and a reviewed SHA', () => {
  assert.doesNotThrow(() => validateStagingConfiguration(valid));
});

test('rejects normalized origin overlap across stages and components', () => {
  assert.throws(
    () =>
      validateStagingConfiguration({
        ...valid,
        STAGING_FRONTEND_ORIGIN: 'https://APP.PRODUCTION.invalid:443/',
      }),
    /Invalid staging configuration/,
  );
});
test('rejects missing credentials and malformed reviewed SHA without exposing values', () => {
  for (const key of ['STAGING_RAILWAY_TOKEN', 'STAGING_VERCEL_TOKEN']) {
    assert.throws(
      () => validateStagingConfiguration({ ...valid, [key]: '' }),
      /Invalid staging configuration/,
    );
  }
  assert.throws(
    () => validateStagingConfiguration({ ...valid, REVIEWED_SHA: 'bad' }),
    /Invalid staging configuration/,
  );
  for (const key of Object.keys(valid)) {
    assert.throws(
      () => validateStagingConfiguration({ ...valid, [key]: '' }),
      /Invalid staging configuration/,
    );
  }
});
test('rejects production target reuse and unsafe or credential-bearing origins', () => {
  for (const [stage, production] of [
    ['STAGING_RAILWAY_PROJECT_ID', 'PRODUCTION_RAILWAY_PROJECT_ID'],
    ['STAGING_RAILWAY_ENVIRONMENT_ID', 'PRODUCTION_RAILWAY_ENVIRONMENT_ID'],
    ['STAGING_VERCEL_PROJECT_ID', 'PRODUCTION_VERCEL_PROJECT_ID'],
    ['STAGING_RAILWAY_API_SERVICE_ID', 'PRODUCTION_RAILWAY_API_SERVICE_ID'],
    ['STAGING_RAILWAY_WORKER_SERVICE_ID', 'PRODUCTION_RAILWAY_WORKER_SERVICE_ID'],
  ])
    assert.throws(
      () => validateStagingConfiguration({ ...valid, [stage]: valid[production] }),
      /Invalid staging configuration/,
    );
  for (const origin of [
    'http://example.invalid',
    'https://user:secret@example.invalid',
    'https://example.invalid/path',
  ])
    assert.throws(
      () => validateStagingConfiguration({ ...valid, STAGING_API_ORIGIN: origin }),
      /Invalid staging configuration/,
    );
  assert.throws(
    () =>
      validateStagingConfiguration({
        ...valid,
        STAGING_RAILWAY_API_SERVICE_ID: valid.PRODUCTION_RAILWAY_WORKER_SERVICE_ID,
      }),
    /Invalid staging configuration/,
  );
  assert.throws(
    () =>
      validateStagingConfiguration({
        ...valid,
        STAGING_RAILWAY_API_SERVICE_ID: valid.STAGING_RAILWAY_WORKER_SERVICE_ID,
      }),
    /Invalid staging configuration/,
  );
});

const { verifyStagingProviderTargets } = await import('../staging-provider-targets.mjs');
const scoped = { ...valid, STAGING_VERCEL_ORG_ID: 'staging-team' };
function providerResponses(change = {}) {
  const stage = {
    projectToken: {
      projectId: scoped.STAGING_RAILWAY_PROJECT_ID,
      environmentId: scoped.STAGING_RAILWAY_ENVIRONMENT_ID,
    },
    project: {
      id: scoped.STAGING_RAILWAY_PROJECT_ID,
      environments: { edges: [{ node: { id: scoped.STAGING_RAILWAY_ENVIRONMENT_ID } }] },
    },
    api: {
      id: scoped.STAGING_RAILWAY_API_SERVICE_ID,
      projectId: scoped.STAGING_RAILWAY_PROJECT_ID,
    },
    worker: {
      id: scoped.STAGING_RAILWAY_WORKER_SERVICE_ID,
      projectId: scoped.STAGING_RAILWAY_PROJECT_ID,
    },
    apiInstance: { id: 'api-instance' },
    workerInstance: { id: 'worker-instance' },
    ...change,
  };
  return async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://backboard.railway.com/graphql/v2') {
      assert.equal(options.headers['Project-Access-Token'], scoped.STAGING_RAILWAY_TOKEN);
      assert.match(JSON.parse(options.body).query, /^query StagingTargets/);
      return Response.json({ data: stage });
    }
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    if (
      url ===
      'https://api.vercel.com/v9/projects/stage-vercel/domains/app.staging.invalid?teamId=staging-team'
    )
      return Response.json({
        name: 'app.staging.invalid',
        projectId: scoped.STAGING_VERCEL_PROJECT_ID,
        verified: true,
      });
    assert.equal(url, 'https://api.vercel.com/v9/projects/stage-vercel?teamId=staging-team');
    return Response.json({
      id: scoped.STAGING_VERCEL_PROJECT_ID,
      accountId: scoped.STAGING_VERCEL_ORG_ID,
    });
  };
}

test('reads the staged project token scope and both provider project identities', async () => {
  await verifyStagingProviderTargets(scoped, providerResponses());
});

test('rejects provider-confirmed wrong project, environment, service and instance IDs', async () => {
  for (const change of [
    {
      projectToken: {
        projectId: scoped.PRODUCTION_RAILWAY_PROJECT_ID,
        environmentId: scoped.STAGING_RAILWAY_ENVIRONMENT_ID,
      },
    },
    {
      projectToken: {
        projectId: scoped.STAGING_RAILWAY_PROJECT_ID,
        environmentId: scoped.PRODUCTION_RAILWAY_ENVIRONMENT_ID,
      },
    },
    {
      api: {
        id: scoped.PRODUCTION_RAILWAY_API_SERVICE_ID,
        projectId: scoped.STAGING_RAILWAY_PROJECT_ID,
      },
    },
    { workerInstance: null },
  ])
    await assert.rejects(
      verifyStagingProviderTargets(scoped, providerResponses(change)),
      /Railway staging target identity mismatch/,
    );
  const railway = providerResponses();
  await assert.rejects(
    verifyStagingProviderTargets(scoped, (url, options) =>
      url.startsWith('https://api.vercel.com')
        ? Response.json({
            id: scoped.PRODUCTION_VERCEL_PROJECT_ID,
            accountId: scoped.STAGING_VERCEL_ORG_ID,
          })
        : railway(url, options),
    ),
    /Vercel staging project identity mismatch/,
  );
  await assert.rejects(
    verifyStagingProviderTargets(scoped, (url, options) =>
      url.includes('/domains/')
        ? Response.json({
            name: 'app.staging.invalid',
            projectId: scoped.STAGING_VERCEL_PROJECT_ID,
            verified: false,
          })
        : railway(url, options),
    ),
    /Vercel staging domain identity mismatch/,
  );
});

const { verifyStagingBackendDeployments } = await import('../staging-provider-targets.mjs');
const deployed = {
  ...scoped,
  STAGING_RAILWAY_API_DEPLOYMENT_ID: 'api-deployment',
  STAGING_RAILWAY_WORKER_DEPLOYMENT_ID: 'worker-deployment',
};
function deploymentResponses(
  change = {},
  readiness = { status: 'ready', configured: true, database: 'ok', redis: 'ok' },
) {
  const deployment = (id) => ({
    id,
    status: 'SUCCESS',
    meta: { commitHash: deployed.REVIEWED_SHA },
  });
  const apiDeployment = deployment(deployed.STAGING_RAILWAY_API_DEPLOYMENT_ID);
  const workerDeployment = deployment(deployed.STAGING_RAILWAY_WORKER_DEPLOYMENT_ID);
  return async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://backboard.railway.com/graphql/v2') {
      return Response.json({
        data: {
          projectToken: {
            projectId: deployed.STAGING_RAILWAY_PROJECT_ID,
            environmentId: deployed.STAGING_RAILWAY_ENVIRONMENT_ID,
          },
          api: { latestDeployment: apiDeployment },
          worker: { latestDeployment: workerDeployment },
          apiDeployment,
          workerDeployment,
          apiDomains: { serviceDomains: [{ domain: 'api.staging.invalid' }] },
          ...change,
        },
      });
    }
    assert.equal(options.headers, undefined);
    if (String(url) === 'https://api.staging.invalid/api/health')
      return Response.json({ status: 'ok' });
    assert.equal(String(url), 'https://api.staging.invalid/api/ready');
    return Response.json(readiness);
  };
}

test('verifies both current Railway deployment IDs and reviewed source before checking the registered HTTPS origin', async () => {
  assert.deepEqual(await verifyStagingBackendDeployments(deployed, deploymentResponses()), {
    apiDeploymentId: 'api-deployment',
    workerDeploymentId: 'worker-deployment',
    commit: deployed.REVIEWED_SHA,
  });
});

test('rejects partial deployments, stale or wrong source identity, and unhealthy API', async () => {
  for (const [change, error] of [
    [
      { worker: { latestDeployment: { id: 'previous-worker', status: 'SUCCESS' } } },
      /worker deployment/,
    ],
    [{ workerDeployment: { id: 'worker-deployment', status: 'FAILED' } }, /worker deployment/],
    [
      {
        apiDeployment: {
          id: 'api-deployment',
          status: 'SUCCESS',
          meta: { commitHash: 'b'.repeat(40) },
        },
      },
      /API deployment/,
    ],
    [
      { apiDomains: { serviceDomains: [{ domain: 'api.production.invalid' }] } },
      /origin is not registered/,
    ],
  ])
    await assert.rejects(
      verifyStagingBackendDeployments(deployed, deploymentResponses(change)),
      error,
    );
  await assert.rejects(
    verifyStagingBackendDeployments(deployed, deploymentResponses({}, { status: 'unavailable' })),
    /dependencies are unavailable/,
  );
});
