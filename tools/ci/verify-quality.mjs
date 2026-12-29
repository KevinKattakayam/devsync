import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Match the required job matrix in .github/workflows/main.yml.
const requiredJobs = [
  'quality (backend)',
  'quality (frontend)',
  'coverage (backend)',
  'coverage (frontend)',
  'source-security',
  'hosting-config',
  'compose',
  ...[
    'core',
    'identity',
    'recovery',
    'github-trail',
    'decision-execution',
    'grounded',
    'automation',
    'search',
    'ai-cost',
    'editor',
    'kanban',
    'settings',
    'dashboard',
    'decisions',
    'snippet-safety',
    'async-digest',
    'shell',
  ].map((target) => `e2e (${target})`),
  'containers (backend, backend, runner, devsync-api)',
  'containers (backend, extractor, extractor, devsync-extractor)',
  'containers (frontend, frontend-ci-scan-only, ci-runner, devsync-web-ci-scan-only)',
];

export async function verifyQuality(env, request = fetch) {
  const sha = env.DEPLOY_SHA || '';
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Supply a full reviewed commit SHA');
  const repository = env.GITHUB_REPOSITORY || '';
  if (!env.GH_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error('Missing workflow repository credentials');

  async function read(path) {
    const response = await request(`https://api.github.com/repos/${repository}/actions/${path}`, {
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Cannot verify Quality status (${response.status})`);
    return response.json();
  }

  const runs = await read(`workflows/main.yml/runs?head_sha=${sha}&status=success&per_page=100`);
  // A pull_request checkout can test GitHub's synthetic merge commit instead of the head SHA.
  const candidates = (runs.workflow_runs || []).filter(
    (run) =>
      run.head_sha === sha &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      ['push', 'workflow_dispatch'].includes(run.event) &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0,
  );
  for (const run of candidates.slice(0, 5)) {
    const result = await read(`runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (!Array.isArray(result.jobs) || result.total_count !== result.jobs.length) continue;
    const jobs = new Map(result.jobs.map((job) => [job.name, job]));
    if (
      jobs.size === result.jobs.length &&
      requiredJobs.every((name) => {
        const job = jobs.get(name);
        return job?.head_sha === sha && job.status === 'completed' && job.conclusion === 'success';
      })
    )
      return { sha, runId: run.id, attempt: run.run_attempt };
  }
  throw new Error('No successful complete Quality workflow for this commit');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('Workflow output file unavailable');
  const { sha, runId, attempt } = await verifyQuality(process.env);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `sha=${sha}\nrun_id=${runId}\nrun_attempt=${attempt}\n`,
  );
}
