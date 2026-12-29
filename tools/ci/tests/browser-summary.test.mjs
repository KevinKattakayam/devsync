import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runPublicBrowser } from '../browser-summary.mjs';

const sensitive = 'SYNTHETIC_PRIVATE_SENTINEL';
const report = (outcome, status) => ({
  config: { project: { credentials: sensitive } },
  errors: outcome === 'unexpected' ? [{ message: sensitive }] : [],
  specs: [],
  suites: [
    {
      title: sensitive,
      specs: [],
      suites: [
        {
          specs: [
            {
              id: sensitive,
              title: sensitive,
              file: `https://example.invalid/user?token=${sensitive}`,
              line: 9,
              column: 2,
              tests: [
                {
                  projectId: sensitive,
                  status: outcome,
                  results: [
                    {
                      status,
                      stdout: [{ text: sensitive }],
                      stderr: [{ text: sensitive }],
                      error: { message: sensitive },
                      attachments: [{ name: 'trace.zip', body: sensitive }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  stats: {
    expected: Number(outcome === 'expected'),
    unexpected: Number(outcome === 'unexpected'),
    flaky: 0,
    skipped: 0,
  },
});

const emitRaw = `
  const fs = require('node:fs');
  const path = require('node:path');
  const raw = path.dirname(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE);
  for (const name of ['trace.zip', 'shot.png', 'video.webm', 'capture.har', 'state.json', 'summary.json']) {
    fs.mkdirSync(path.join(process.env.E2E_PLAYWRIGHT_OUTPUT_DIR, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(process.env.E2E_PLAYWRIGHT_OUTPUT_DIR, 'nested', name), process.env.SENSITIVE);
  }
  console.log(process.env.SENSITIVE);
  console.error(process.env.SENSITIVE);
  if (process.env.MODE === 'link') {
    fs.writeFileSync(path.join(raw, 'linked'), process.env.REPORT);
    fs.symlinkSync(path.join(raw, 'linked'), process.env.PLAYWRIGHT_JSON_OUTPUT_FILE);
  } else if (process.env.REPORT) {
    fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, process.env.REPORT);
  }
  process.exitCode = Number(process.env.EXIT_CODE);
`;

function fixture(t, data, exitCode, mode = '') {
  const directory = mkdtempSync(join(tmpdir(), 'devsync-public-summary-test-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const output = join(directory, 'summary.json');
  return {
    directory,
    output,
    run: () =>
      runPublicBrowser({
        command: process.execPath,
        args: ['-e', emitRaw],
        cwd: directory,
        env: {
          ...process.env,
          RUNNER_TEMP: directory,
          REPORT: data,
          EXIT_CODE: String(exitCode),
          MODE: mode,
          SENSITIVE: sensitive,
        },
        output,
      }),
  };
}

for (const [outcome, status, exitCode] of [
  ['expected', 'passed', 0],
  ['unexpected', 'timedOut', 7],
]) {
  test(`publishes only the projected ${outcome} summary and propagates exit ${exitCode}`, async (t) => {
    const { directory, output, run } = fixture(
      t,
      JSON.stringify(report(outcome, status)),
      exitCode,
    );
    assert.equal(await run(), exitCode);
    const publicText = readFileSync(output, 'utf8');
    assert(!publicText.includes(sensitive));
    assert(!/trace\.zip|shot\.png|webm|\.har|example\.invalid/.test(publicText));
    const summary = JSON.parse(publicText);
    assert.deepEqual(Object.keys(summary), ['exitCode', 'phase', 'counts', 'errorCount', 'tests']);
    assert.equal(summary.counts[outcome], 1);
    assert.equal(summary.counts[exitCode ? 'failed' : 'passed'], 1);
    assert.equal(summary.errorCount, exitCode ? 1 : 0);
    assert.match(summary.tests[0].id, /^[a-f0-9]{64}$/);
    assert.match(summary.tests[0].fileId, /^[a-f0-9]{64}$/);
    assert.deepEqual(summary.tests[0].attempts, [status]);
    const raw = readdirSync(directory).find((name) => name.startsWith('devsync-browser-private-'));
    assert(raw);
    assert.equal(
      readFileSync(join(directory, raw, 'playwright/nested/summary.json'), 'utf8'),
      sensitive,
    );
    assert(readFileSync(join(directory, raw, 'browser.log'), 'utf8').includes(sensitive));
  });
}

test('produces a bounded diagnostic when fixture startup fails before a report exists', async (t) => {
  const { output, run } = fixture(t, '', 1);
  assert.equal(await run(), 1);
  assert.deepEqual(JSON.parse(readFileSync(output)), {
    exitCode: 1,
    phase: 'before-report',
    counts: { expected: 0, unexpected: 0, flaky: 0, skipped: 0, passed: 0, failed: 0 },
    errorCount: 0,
    tests: [],
  });
});

test('invalid, missing and symlinked inputs cannot make a publishable success summary', async (t) => {
  const good = JSON.stringify(report('expected', 'passed'));
  for (const [data, mode, exitCode] of [
    ['malformed', '', 1],
    ['', '', 0],
    [good, 'link', 0],
    [JSON.stringify(report('unexpected', 'failed')), '', 0],
  ]) {
    const { output, run } = fixture(t, data, exitCode, mode);
    await assert.rejects(run);
    assert(!existsSync(output));
  }
});

test('workflow uploads only the fresh summary paths for browser and Compose jobs', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/main.yml', import.meta.url),
    'utf8',
  );
  const browser = workflow.split('\n  e2e:')[1].split('\n  compose:')[0];
  const compose = workflow.split('\n  compose:')[1].split('\n  hosting-config:')[0];
  for (const [job, id] of [
    [browser, 'browser'],
    [compose, 'compose'],
  ]) {
    assert.deepEqual(job.match(/^[ ]+path: .*$/gm), [
      `          path: \${{ steps.${id}.outputs.summary }}`,
    ]);
    assert(job.includes(`!cancelled() && steps.${id}.outputs.summary != ''`));
    assert(job.includes('if-no-files-found: error'));
    assert(job.includes('exit "$status"'));
    assert(!job.includes('continue-on-error'));
  }
  assert(!browser.includes('backend/test-results/'));
  assert(!browser.includes('backend/playwright-report/'));
});

test('container workflow suppresses implicit build records while retaining security checks', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/main.yml', import.meta.url),
    'utf8',
  );
  const containers = workflow.split('\n  containers:')[1].split('\n  e2e:')[0];
  assert.match(containers, /DOCKER_BUILD_RECORD_UPLOAD: 'false'/);
  assert.match(containers, /DOCKER_BUILD_SUMMARY: 'false'/);
  assert.equal((containers.match(/uses: docker\/build-push-action@/g) || []).length, 1);
  assert.match(containers, /Trivy blocks High and Critical vulnerabilities/);
  assert.match(containers, /--exit-code 1 --severity HIGH,CRITICAL/);
  assert.match(containers, /--format cyclonedx/);
  assert.match(containers, /actions\/attest-build-provenance@/);
  assert.match(containers, /path: security\/trivy\.json/);
  assert.match(containers, /path: security\/sbom\.cdx\.json/);
  assert(!containers.includes('continue-on-error'));
});

test('only static checkpoints and bounded categories survive nested sensitive data', async (t) => {
  const input = report('unexpected', 'failed');
  input.suites[0].suites[0].specs[0].tests[0].results[0].steps = [
    { title: 'CI_CHECKPOINT:AUTHENTICATION', duration: 1 },
    { title: 'CI_CHECKPOINT:EDIT', error: { message: sensitive }, steps: [{ title: sensitive }] },
    { title: `CI_CHECKPOINT:${sensitive}`, error: { message: sensitive } },
  ];
  const { output, run } = fixture(t, JSON.stringify(input), 1);
  assert.equal(await run(), 1);
  const text = readFileSync(output, 'utf8');
  assert(!text.includes(sensitive));
  assert.deepEqual(JSON.parse(text).tests[0].diagnostics, [
    {
      lastCompleted: 'AUTHENTICATION',
      failed: 'EDIT',
      location: null,
      category: 'CHECKPOINT_FAILURE',
    },
  ]);
});

test('timeout and unknown checkpoint data cannot claim a failure location', async (t) => {
  const input = report('unexpected', 'timedOut');
  input.suites[0].suites[0].specs[0].tests[0].results[0].steps = [
    { title: `CI_CHECKPOINT:${sensitive}`, error: { message: sensitive } },
  ];
  const { output, run } = fixture(t, JSON.stringify(input), 1);
  assert.equal(await run(), 1);
  const text = readFileSync(output, 'utf8');
  assert(!text.includes(sensitive));
  assert.deepEqual(JSON.parse(text).tests[0].diagnostics, [
    { lastCompleted: 'UNKNOWN', failed: 'UNKNOWN', location: null, category: 'TIMEOUT' },
  ]);
});

test('installed Playwright reporter supplies a validated assertion location and nonzero status', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'devsync-reporter-location-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const browser = join(directory, 'testing/browser');
  mkdirSync(browser, { recursive: true });
  const modules = new URL('../../../backend/node_modules', import.meta.url).pathname;
  symlinkSync(modules, join(directory, 'node_modules'));
  writeFileSync(
    join(browser, 'recovery.spec.ts'),
    "import {test, expect} from '@playwright/test';\ntest('synthetic', () => {\n  expect(1).toBe(2);\n});\n",
  );
  writeFileSync(
    join(directory, 'playwright.config.cjs'),
    "module.exports={testDir:'testing/browser',testMatch:'recovery.spec.ts',reporter:'json',retries:0};\n",
  );
  const output = join(directory, 'summary.json');
  const result = await runPublicBrowser({
    command: process.execPath,
    args: [
      join(modules, '@playwright/test/cli.js'),
      'test',
      '--config',
      join(directory, 'playwright.config.cjs'),
    ],
    cwd: directory,
    env: { ...process.env, RUNNER_TEMP: directory },
    output,
  });
  assert.notEqual(result, 0);
  const text = readFileSync(output, 'utf8');
  assert(!text.includes(directory));
  const summary = JSON.parse(text);
  assert.deepEqual(summary.tests[0].diagnostics[0].location, {
    fileId: summary.tests[0].fileId,
    line: 3,
    column: 13,
  });
});

test('ambiguous and injected source locations are suppressed', async (t) => {
  const input = report('unexpected', 'failed');
  const result = input.suites[0].suites[0].specs[0].tests[0].results[0];
  result.error.location = { file: sensitive, line: 3, column: 1 };
  result.errors = [{ location: { file: sensitive, line: 900000, column: 1 }, message: sensitive }];
  const { output, run } = fixture(t, JSON.stringify(input), 1);
  assert.equal(await run(), 1);
  const text = readFileSync(output, 'utf8');
  assert(!text.includes(sensitive));
  assert.equal(JSON.parse(text).tests[0].diagnostics[0].location, null);
});

test('malformed checkpoint structure fails closed', async (t) => {
  const input = report('unexpected', 'failed');
  input.suites[0].suites[0].specs[0].tests[0].results[0].steps = [{ title: 123 }];
  const { output, run } = fixture(t, JSON.stringify(input), 1);
  await assert.rejects(run);
  assert(!existsSync(output));
});

test('container scans can run after browser failure while publication still requires success', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/main.yml', import.meta.url),
    'utf8',
  );
  const containers = workflow.split('\n  containers:')[1].split('\n  e2e:')[0];
  assert.match(containers, /!cancelled\(\)/);
  assert.match(containers, /needs\.e2e\.result == 'success' \|\| needs\.e2e\.result == 'failure'/);
  for (const gate of ['quality', 'coverage', 'source-security', 'compose', 'hosting-config'])
    assert(containers.includes(`needs.${gate}.result == 'success'`));
  const publication = containers.split('- name: Publish exactly the scanned image')[1];
  assert.equal(
    (publication.match(/&& success\(\) && needs\.e2e\.result == 'success'/g) ?? []).length,
    2,
  );
});
