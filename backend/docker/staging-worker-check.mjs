import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { verifyStagingSchema } from './staging-schema-check.mjs';

const bindings = [
  ['RAILWAY_PROJECT_ID', 'STAGING_RAILWAY_PROJECT_ID'],
  ['RAILWAY_ENVIRONMENT_ID', 'STAGING_RAILWAY_ENVIRONMENT_ID'],
  ['RAILWAY_SERVICE_ID', 'STAGING_RAILWAY_WORKER_SERVICE_ID'],
  ['RAILWAY_DEPLOYMENT_ID', 'STAGING_RAILWAY_WORKER_DEPLOYMENT_ID'],
  ['RAILWAY_GIT_COMMIT_SHA', 'REVIEWED_SHA'],
];

export function assertStagingWorkerContext(env) {
  if (
    env.PROCESS_ROLE !== 'worker' ||
    env.NODE_ENV !== 'production' ||
    env.GROQ_API_KEY ||
    env.OPENAI_API_KEY ||
    !env.DATABASE_URL ||
    !env.REDIS_URL ||
    !/^[a-f0-9]{40}$/.test(env.REVIEWED_SHA || '') ||
    bindings.some(([actual, expected]) => !env[actual] || env[actual] !== env[expected]) ||
    !env.STAGING_CANARY_WORKSPACE_ID ||
    !env.STAGING_CANARY_DOCUMENT_ID
  )
    throw new Error('Invalid staging worker check context');
}

async function verifyWorker(env) {
  assertStagingWorkerContext(env);
  const [
    { prisma },
    { getQueue, closeQueues, QueueNames },
    { disconnectRedis },
    { default: Redis },
  ] = await Promise.all([
    import('../dist/lib/prisma.js'),
    import('../dist/lib/queue.js'),
    import('../dist/lib/redis.js'),
    import('ioredis'),
  ]);
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: () => null,
    connectTimeout: 3000,
    commandTimeout: 5000,
    maxRetriesPerRequest: null,
  });
  redis.on('error', () => {});
  let events;
  let job;
  try {
    const schema = await verifyStagingSchema(prisma);
    const workspaceId = env.STAGING_CANARY_WORKSPACE_ID;
    const resourceId = env.STAGING_CANARY_DOCUMENT_ID;
    const synthetic = await prisma.withTenantTransaction(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findFirst({
        where: { id: workspaceId, name: 'DevSync staging worker canary', suspendedAt: null },
        select: { id: true },
      });
      const document = await tx.document.findFirst({
        where: {
          id: resourceId,
          workspaceId,
          title: 'DevSync staging worker canary',
          isArchived: false,
        },
        select: { id: true },
      });
      return Boolean(workspace && document);
    });
    if (!synthetic) throw new Error('Synthetic staging canary resources unavailable');
    await redis.connect();
    const { QueueEvents } = await import('bullmq');
    events = new QueueEvents(QueueNames.EMBEDDING, { connection: redis });
    events.on('error', () => {});
    await events.waitUntilReady();
    job = await getQueue(QueueNames.EMBEDDING).add(
      'staging-release-canary',
      { resourceType: 'document', resourceId, workspaceId },
      {
        jobId: `staging-canary-${randomUUID()}`,
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false,
      },
    );
    await job.waitUntilFinished(events, 20000);
    if ((await job.getState()) !== 'completed')
      throw new Error('Staging worker canary did not complete');
    console.log(
      JSON.stringify({
        status: 'completed',
        deploymentId: env.RAILWAY_DEPLOYMENT_ID,
        commit: env.RAILWAY_GIT_COMMIT_SHA,
        mechanism: 'existing embedding queue without model providers',
        ...schema,
      }),
    );
  } finally {
    if (job) await job.remove().catch(() => {});
    await Promise.allSettled([
      events?.close(),
      closeQueues(),
      disconnectRedis(),
      prisma.$disconnect(),
    ]);
    redis.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deadline = setTimeout(() => {
    console.error('Private staging worker check timed out');
    process.exit(1);
  }, 45000);
  try {
    await verifyWorker(process.env);
  } catch {
    console.error('Private staging worker check failed');
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}
