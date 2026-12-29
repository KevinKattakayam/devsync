const railwayEndpoint = 'https://backboard.railway.com/graphql/v2';
const vercelEndpoint = 'https://api.vercel.com';

async function readJson(request, url, options, label) {
  try {
    const response = await request(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return await response.json();
  } catch {
    // Fetch errors and provider responses may contain private values.
  }
  throw new Error(`${label} lookup failed`);
}

async function readRailway(env, request, query, variables) {
  const payload = await readJson(
    request,
    railwayEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Project-Access-Token': env.STAGING_RAILWAY_TOKEN,
      },
      body: JSON.stringify({ query, variables }),
    },
    'Railway staging',
  );
  if (!payload?.data || payload.errors?.length)
    throw new Error('Railway staging query unavailable');
  return payload.data;
}

/** Read-only target verification. Runtime bindings and deployment state require separate checks. */
export async function verifyStagingProviderTargets(env, request = fetch) {
  const projectId = env.STAGING_RAILWAY_PROJECT_ID;
  const environmentId = env.STAGING_RAILWAY_ENVIRONMENT_ID;
  const apiId = env.STAGING_RAILWAY_API_SERVICE_ID;
  const workerId = env.STAGING_RAILWAY_WORKER_SERVICE_ID;
  const vercelProject = env.STAGING_VERCEL_PROJECT_ID;
  const vercelTeam = env.STAGING_VERCEL_ORG_ID;
  if (!/^[\w-]{1,191}$/.test(vercelTeam || '')) throw new Error('Missing staging Vercel scope');

  const { projectToken, project, api, worker, apiInstance, workerInstance } = await readRailway(
    env,
    request,
    `query StagingTargets($project: String!, $environment: String!, $api: String!, $worker: String!) {
      projectToken { projectId environmentId }
      project(id: $project) { id environments { edges { node { id } } } }
      api: service(id: $api) { id projectId }
      worker: service(id: $worker) { id projectId }
      apiInstance: serviceInstance(serviceId: $api, environmentId: $environment) { id }
      workerInstance: serviceInstance(serviceId: $worker, environmentId: $environment) { id }
    }`,
    { project: projectId, environment: environmentId, api: apiId, worker: workerId },
  );
  if (
    projectToken?.projectId !== projectId ||
    projectToken?.environmentId !== environmentId ||
    project?.id !== projectId ||
    !project?.environments?.edges?.some(({ node }) => node?.id === environmentId) ||
    api?.id !== apiId ||
    api.projectId !== projectId ||
    worker?.id !== workerId ||
    worker.projectId !== projectId ||
    !apiInstance?.id ||
    !workerInstance?.id ||
    apiInstance.id === workerInstance.id
  )
    throw new Error('Railway staging target identity mismatch');

  const authorization = { Authorization: `Bearer ${env.STAGING_VERCEL_TOKEN}` };
  const vercel = await readJson(
    request,
    `${vercelEndpoint}/v9/projects/${encodeURIComponent(vercelProject)}?teamId=${encodeURIComponent(vercelTeam)}`,
    { headers: authorization },
    'Vercel staging project',
  );
  if (vercel?.id !== vercelProject || vercel?.accountId !== vercelTeam)
    throw new Error('Vercel staging project identity mismatch');
  const origin = new URL(env.STAGING_FRONTEND_ORIGIN);
  if (origin.protocol !== 'https:' || origin.port)
    throw new Error('Invalid staging frontend origin');
  const domain = await readJson(
    request,
    `${vercelEndpoint}/v9/projects/${encodeURIComponent(vercelProject)}/domains/${encodeURIComponent(origin.hostname)}?teamId=${encodeURIComponent(vercelTeam)}`,
    { headers: authorization },
    'Vercel staging domain',
  );
  if (
    domain?.projectId !== vercelProject ||
    domain.name !== origin.hostname ||
    domain.verified !== true ||
    domain.redirect
  )
    throw new Error('Vercel staging domain identity mismatch');
}

/** Check Railway source builds after a separately approved deployment. Call after target verification. */
export async function verifyStagingBackendDeployments(env, request = fetch) {
  const sha = env.REVIEWED_SHA;
  const api = env.STAGING_RAILWAY_API_DEPLOYMENT_ID;
  const worker = env.STAGING_RAILWAY_WORKER_DEPLOYMENT_ID;
  if (
    !/^[a-f0-9]{40}$/.test(sha || '') ||
    !/^[\w-]{1,191}$/.test(api || '') ||
    !/^[\w-]{1,191}$/.test(worker || '') ||
    api === worker
  )
    throw new Error('Missing distinct reviewed backend deployment identities');

  const data = await readRailway(
    env,
    request,
    `query StagingDeployments($project: String!, $environment: String!, $api: String!, $worker: String!, $apiDeployment: String!, $workerDeployment: String!) {
      projectToken { projectId environmentId }
      api: serviceInstance(serviceId: $api, environmentId: $environment) { latestDeployment { id status } }
      worker: serviceInstance(serviceId: $worker, environmentId: $environment) { latestDeployment { id status } }
      apiDeployment: deployment(id: $apiDeployment) { id status meta }
      workerDeployment: deployment(id: $workerDeployment) { id status meta }
      apiDomains: domains(projectId: $project, environmentId: $environment, serviceId: $api) {
        serviceDomains { domain }
        customDomains { domain }
      }
    }`,
    {
      project: env.STAGING_RAILWAY_PROJECT_ID,
      environment: env.STAGING_RAILWAY_ENVIRONMENT_ID,
      api: env.STAGING_RAILWAY_API_SERVICE_ID,
      worker: env.STAGING_RAILWAY_WORKER_SERVICE_ID,
      apiDeployment: api,
      workerDeployment: worker,
    },
  );
  if (
    data.projectToken?.projectId !== env.STAGING_RAILWAY_PROJECT_ID ||
    data.projectToken?.environmentId !== env.STAGING_RAILWAY_ENVIRONMENT_ID
  )
    throw new Error('Railway backend release scope mismatch');
  for (const [role, id, deployment] of [
    ['API', api, data.apiDeployment],
    ['worker', worker, data.workerDeployment],
  ]) {
    const latest = role === 'API' ? data.api?.latestDeployment : data.worker?.latestDeployment;
    if (
      latest?.id !== id ||
      latest.status !== 'SUCCESS' ||
      deployment?.id !== id ||
      deployment.status !== 'SUCCESS' ||
      deployment.meta?.commitHash !== sha
    )
      throw new Error(
        `Railway ${role} deployment is incomplete or its reviewed source identity differs`,
      );
  }
  const origin = new URL(env.STAGING_API_ORIGIN);
  const domains = [
    ...(data.apiDomains?.serviceDomains ?? []),
    ...(data.apiDomains?.customDomains ?? []),
  ];
  if (
    origin.protocol !== 'https:' ||
    origin.port ||
    !domains.some(({ domain }) => domain === origin.hostname)
  )
    throw new Error('Staging API origin is not registered on the verified Railway API service');
  const health = await readJson(request, new URL('/api/health', origin), {}, 'Staging API health');
  if (health?.status !== 'ok') throw new Error('Staging API is unhealthy');
  const readiness = await readJson(
    request,
    new URL('/api/ready', origin),
    {},
    'Staging API readiness',
  );
  if (
    readiness?.status !== 'ready' ||
    readiness.configured !== true ||
    readiness.database !== 'ok' ||
    readiness.redis !== 'ok'
  )
    throw new Error('Staging API dependencies are unavailable');
  return { apiDeploymentId: api, workerDeploymentId: worker, commit: sha };
}
