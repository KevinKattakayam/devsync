import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyQuality } from '../verify-quality.mjs';

const sha = 'a'.repeat(40);
const env = { DEPLOY_SHA: sha, GH_TOKEN: 'fixture', GITHUB_REPOSITORY: 'fixture/devsync' };
const run = {
  id: 12,
  run_attempt: 2,
  head_sha: sha,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
};
const jobNames = [
  'quality (backend)',
  'quality (frontend)',
  'coverage (backend)',
  'coverage (frontend)',
  'source-security',
  'hosting-config',
  'compose',
  ...'core identity recovery github-trail decision-execution grounded automation search ai-cost editor kanban settings dashboard decisions snippet-safety async-digest shell'
    .split(' ')
    .map((name) => `e2e (${name})`),
  'containers (backend, backend, runner, devsync-api)',
  'containers (backend, extractor, extractor, devsync-extractor)',
  'containers (frontend, frontend-ci-scan-only, ci-runner, devsync-web-ci-scan-only)',
];
const jobs = jobNames.map((name) => ({
  name,
  head_sha: sha,
  status: 'completed',
  conclusion: 'success',
}));

function github(runs = [run], attemptJobs = jobs) {
  return async (url, request) => {
    assert.equal(request.redirect, 'error');
    if (url.includes('/workflows/main.yml/runs?')) return Response.json({ workflow_runs: runs });
    assert.match(url, /\/runs\/12\/attempts\/2\/jobs\?per_page=100$/);
    return Response.json({ total_count: attemptJobs.length, jobs: attemptJobs });
  };
}

test('returns the verified run attempt for the exact reviewed commit', async () => {
  assert.deepEqual(await verifyQuality(env, github()), { sha, runId: 12, attempt: 2 });
});

test('rejects missing, failed or wrong-SHA runs and pull-request merge checkouts', async () => {
  for (const runs of [
    [],
    [{ ...run, conclusion: 'failure' }],
    [{ ...run, head_sha: 'b'.repeat(40) }],
    [{ ...run, event: 'pull_request' }],
  ])
    await assert.rejects(verifyQuality(env, github(runs)), /No successful complete Quality/);
});

test('rejects missing, skipped, failed and wrong-SHA required jobs', async () => {
  for (const invalid of [
    jobs.slice(1),
    [{ ...jobs[0], conclusion: 'skipped' }, ...jobs.slice(1)],
    [{ ...jobs[0], conclusion: 'failure' }, ...jobs.slice(1)],
    [{ ...jobs[0], head_sha: 'b'.repeat(40) }, ...jobs.slice(1)],
  ])
    await assert.rejects(
      verifyQuality(env, github([run], invalid)),
      /No successful complete Quality/,
    );
});
