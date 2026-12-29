import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync(
  new URL('../../../.github/workflows/preview.yml', import.meta.url),
  'utf8',
);
test('staging workflow is manual, read-only scoped, quality gated and blocks promotion before deploy', () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /node tools\/ci\/verify-quality\.mjs/);
  assert.match(workflow, /needs: verify/);
  assert.match(workflow, /environment: staging/);
  const gate = workflow.indexOf('node tools/ci/verify-staging-topology.mjs');
  assert.ok(gate > 0 && gate < workflow.indexOf('vercel@65.9.0 deploy'));
  assert.doesNotMatch(workflow, /--prod\b|environment: production/);
});
test('staging topology gate fails closed without verified release attestation', () => {
  const result = spawnSync(process.execPath, ['tools/ci/verify-staging-topology.mjs'], {
    encoding: 'utf8',
    // Exercise missing configuration without inheriting any operator credentials.
    env: {},
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /staging promotion blocked/i);
});

test('staging configuration is supplied to the fail-closed gate before deployment', () => {
  const gate = workflow.indexOf('node tools/ci/verify-staging-topology.mjs');
  const deploy = workflow.indexOf('vercel@65.9.0 deploy');
  assert.match(
    workflow.slice(gate, deploy),
    /REVIEWED_SHA: \$\{\{ needs\.verify\.outputs\.sha \}\}/,
  );
  assert.match(
    workflow.slice(gate, deploy),
    /STAGING_RAILWAY_TOKEN: \$\{\{ secrets\.STAGING_RAILWAY_TOKEN \}\}/,
  );
  assert.match(
    workflow.slice(gate, deploy),
    /STAGING_VERCEL_TOKEN: \$\{\{ secrets\.STAGING_VERCEL_TOKEN \}\}/,
  );
});

test('the gated preview uses the same project, scope, credential and alias as preflight', () => {
  const step = workflow.slice(workflow.indexOf('- name: Build and deploy'));
  for (const name of ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID', 'STAGING_FRONTEND_ORIGIN']) {
    const input = name.startsWith('STAGING_') ? name : `STAGING_${name}`;
    assert.ok(step.includes(`${name}: \${{ vars.${input} }}`));
  }
  assert.ok(step.includes('VERCEL_TOKEN: ${{ secrets.STAGING_VERCEL_TOKEN }}'));
  assert.match(step, /new URL\(process\.env\.STAGING_FRONTEND_ORIGIN\)\.hostname/);
});
