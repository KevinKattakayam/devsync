import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recoveryDiagnostics } from '../recovery-diagnostics.mjs';

const secret = 'SYNTHETIC_PRIVATE_SENTINEL';
const stages = [
  'INTENDED',
  'INPUT_DISPATCHED',
  'INPUT_OBSERVED',
  'EDITOR_APPLIED',
  'YJS_CREATED',
  'TRANSMITTED',
  'ACKNOWLEDGED',
  'DURABLE',
  'RECOVERED',
  'CONVERGED',
];

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'devsync-recovery-projection-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const auditor = join(directory, 'audit.mjs');
  return {
    directory,
    auditor: (code) => writeFileSync(auditor, code),
    write: (file, value) => writeFileSync(join(directory, file), JSON.stringify(value)),
    project: (timeout) => recoveryDiagnostics(directory, { auditor, timeout }),
  };
}

test('projects an exit-1 audit and independent failure counts without leaking private fields', async (t) => {
  const input = fixture(t);
  const report = {
    lifecycle: {
      counts: {
        INTENDED: 70,
        INPUT_DISPATCHED: 70,
        INPUT_OBSERVED: 69,
        EDITOR_APPLIED: 69,
        YJS_CREATED: 69,
        TRANSMITTED: 69,
        ACKNOWLEDGED: 69,
        DURABLE: 69,
        RECOVERED: null,
        CONVERGED: null,
        [secret]: 42,
      },
      operations: [{ input: secret }],
    },
    pendingRecoveryUpdates: false,
    recoveryStateMismatch: false,
    verifiedIndexedDbReplicas: [0],
  };
  input.auditor(`
    console.error(${JSON.stringify(secret)});
    console.log(${JSON.stringify(JSON.stringify(report))});
    process.exitCode = 1;
  `);
  const replica = {
    text: secret,
    expectedCharacterCounts: true,
    missingMarkers: ['[A0]'],
    duplicatedMarkers: ['[B0]'],
  };
  input.write('convergence-failure.json', {
    equal: false,
    replicas: [replica, replica, replica],
    indexedDbReplicas: [
      { available: true, missingMarkers: [], updates: [secret] },
      { available: false, missingMarkers: ['[A0]'] },
      { available: false, missingMarkers: ['[A0]'] },
    ],
  });
  input.write('local-edits.json', [
    {
      truncated: false,
      diagnostics: [
        {
          kind: 'beforeinput',
          data: '[A0]',
          trusted: true,
          inEditor: false,
          focused: false,
          editable: true,
          target: secret,
        },
        {
          kind: 'prosemirror-transaction',
          input: '[A1]',
          remote: false,
          before: `[B5]${secret}`,
          after: `[B[A1]5]${secret}`,
        },
      ],
    },
    { truncated: false, diagnostics: [] },
  ]);
  const result = await input.project();
  assert.deepEqual(Object.keys(result.lifecycle), stages);
  assert.equal(result.lifecycle.INTENDED, 70);
  assert.equal(result.lifecycle.DURABLE, 69);
  assert.equal(result.lifecycle.RECOVERED, 'unavailable');
  assert.equal(result.lifecycle.CONVERGED, 'unavailable');
  assert.equal(result.auditor, 'reported');
  assert.equal(result.wrongTargetInputs, 1);
  assert.equal(result.splitMarkers, 1);
  assert.equal(result.replicaDivergence, true);
  assert.deepEqual(result.replicas[0], {
    missingMarkers: 1,
    duplicateMarkers: 1,
    expectedCharacterCounts: true,
    indexedDbMissingMarkers: 0,
  });
  assert.equal(result.pendingRecoveryUpdates, false);
  assert.equal(result.recoveryStateMismatch, 'unavailable');
  assert.equal(result.indexedDbReplicasVerified, 1);
  assert.equal(result.replicas[1].indexedDbMissingMarkers, 'unavailable');
  assert(!JSON.stringify(result).includes(secret));
});

test('missing or malformed captures do not report zero or false', async (t) => {
  const input = fixture(t);
  const missing = await input.project();
  assert.equal(missing.auditor, 'unavailable');
  assert.deepEqual(Object.values(missing.lifecycle), Array(10).fill('unavailable'));
  assert.equal(missing.replicaDivergence, 'unavailable');
  assert.equal(missing.indexedDbReplicasVerified, 'unavailable');

  input.auditor(`console.log(${JSON.stringify(secret)}); process.exitCode = 1;`);
  writeFileSync(join(input.directory, 'convergence-failure.json'), secret);
  input.write('local-edits.json', [
    { truncated: false, diagnostics: [null] },
    { truncated: false, diagnostics: [] },
  ]);
  assert.deepEqual(await input.project(), missing);

  input.auditor(`console.log(JSON.stringify({ lifecycle: {
    counts: { INTENDED: 71, RECOVERED: -1, CONVERGED: "0" }
  }, pendingRecoveryUpdates: 0, verifiedIndexedDbReplicas: [0, 0] }));`);
  const malformed = await input.project();
  assert.deepEqual(malformed, { ...missing, auditor: 'reported' });
});

test('audit timeout preserves independently available marker observations', async (t) => {
  const input = fixture(t);
  input.auditor(`console.error(${JSON.stringify(secret)}); setInterval(() => {}, 1000);`);
  input.write('convergence-failure.json', {
    equal: true,
    replicas: Array(3).fill({ missingMarkers: [], duplicatedMarkers: [] }),
  });
  const result = await input.project(100);
  assert.equal(result.auditor, 'timed-out');
  assert.equal(result.replicaDivergence, false);
  assert.equal(result.replicas[0].missingMarkers, 0);
  assert.equal(result.lifecycle.DURABLE, 'unavailable');
  assert(!JSON.stringify(result).includes(secret));
});

test('browser failure retains its original status when the public summary is malformed', (t) => {
  const { directory } = fixture(t);
  const output = join(directory, 'summary.json');
  const wrapper = new URL('../browser-summary.mjs', import.meta.url);
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { runPublicBrowser } from ${JSON.stringify(wrapper.href)};
    process.exitCode = await runPublicBrowser({
      command: process.execPath,
      args: ['-e', ${JSON.stringify(`
        require('node:fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, ${JSON.stringify(secret)});
        console.log(${JSON.stringify(secret)});
        process.exitCode = 7;
      `)}],
      cwd: ${JSON.stringify(directory)},
      env: { ...process.env, RUNNER_TEMP: ${JSON.stringify(directory)} },
      recovery: true,
      output: ${JSON.stringify(output)}
    });
  `,
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(result.status, 7);
  assert.match(result.stdout, /^Recovery failure diagnostics: /);
  assert.match(result.stderr, /^Public browser summary could not be generated\./);
  assert(!existsSync(output));
  assert(!(result.stdout + result.stderr).includes(secret));
});

test('runs the existing auditor on a complete early failure capture', async (t) => {
  const input = fixture(t);
  input.write('operation-trace.json', { truncated: false, events: [] });
  input.write('local-edits.json', Array(2).fill({ truncated: false, events: [], diagnostics: [] }));
  input.write('convergence-failure.json', {
    equal: true,
    replicas: Array(3).fill({ text: '', missingMarkers: ['[A0]'], duplicatedMarkers: [] }),
    indexedDbReplicas: Array(3).fill({ available: false }),
    serverState: { checkpoint: null, journal: [] },
  });
  const result = await recoveryDiagnostics(input.directory);
  assert.equal(result.auditor, 'reported');
  assert.equal(result.lifecycle.INTENDED, 70);
  assert.equal(result.lifecycle.INPUT_DISPATCHED, 0);
  assert.equal(result.lifecycle.DURABLE, 0);
  assert.equal(result.lifecycle.RECOVERED, 'unavailable');
  assert.equal(result.replicas[0].missingMarkers, 1);
  assert.equal(result.indexedDbReplicasVerified, 0);
});
