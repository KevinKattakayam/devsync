import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdtemp, open, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const outcomes = ['expected', 'unexpected', 'flaky', 'skipped'];
const attemptStatuses = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
const checkpoints = new Set([
  'AUTHENTICATION',
  'THEME',
  'LOADING',
  'ACCESSIBILITY',
  'OVERFLOW',
  'CREATE',
  'EDIT',
  'VIEWER',
  'AUTHORIZATION',
  'ACCEPT',
  'LINKED_EVIDENCE',
  'SUPERSESSION',
  'DELETE',
  'SOURCE_DELETE',
  'MISSING_SOURCE',
  'ERROR_RECOVERY',
]);

function checkpointResult(result) {
  let lastCompleted = 'UNKNOWN';
  let failed = 'UNKNOWN';
  for (const step of result.steps ?? []) {
    if (!step || typeof step.title !== 'string') throw invalid();
    const id = step.title.startsWith('CI_CHECKPOINT:') ? step.title.slice(14) : '';
    if (!checkpoints.has(id)) continue;
    if (step.error) failed = id;
    else lastCompleted = id;
  }
  return {
    lastCompleted,
    failed: result.status === 'failed' ? failed : 'UNKNOWN',
    category:
      result.status === 'timedOut'
        ? 'TIMEOUT'
        : result.status === 'interrupted'
          ? 'INTERRUPTED'
          : result.status === 'failed'
            ? failed === 'UNKNOWN'
              ? 'UNKNOWN'
              : 'CHECKPOINT_FAILURE'
            : 'NONE',
  };
}

const maxReportBytes = 32 * 1024 * 1024;
const invalid = () => new Error('Invalid Playwright summary input');
const list = (value) => {
  if (!Array.isArray(value)) throw invalid();
  return value;
};
const location = (value) => {
  if (!Number.isSafeInteger(value) || value < 1) throw invalid();
  return value;
};
const hash = (value) => createHash('sha256').update(value).digest('hex');

function summarize(report, exitCode) {
  const counts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0, passed: 0, failed: 0 };
  const tests = [];
  const seen = new Set();
  const suites = report ? [...list(report.suites)] : [];
  const errorCount = report ? list(report.errors).length : 0;
  while (suites.length) {
    const suite = suites.pop();
    if (suite.suites !== undefined) suites.push(...list(suite.suites));
    for (const spec of list(suite.specs)) {
      if (typeof spec.id !== 'string' || !spec.id || typeof spec.file !== 'string') throw invalid();
      for (const test of list(spec.tests)) {
        if (!outcomes.includes(test.status) || typeof test.projectId !== 'string') throw invalid();
        const id = hash(JSON.stringify([spec.id, test.projectId]));
        if (seen.has(id)) throw invalid();
        seen.add(id);
        const attempts = list(test.results).map(({ status }) => {
          if (!attemptStatuses.includes(status)) throw invalid();
          return status;
        });
        counts[test.status]++;
        const lastAttempt = attempts.at(-1);
        if (lastAttempt === 'passed') counts.passed++;
        else if (lastAttempt && lastAttempt !== 'skipped') counts.failed++;
        tests.push({
          id,
          fileId: hash(spec.file),
          line: location(spec.line),
          column: location(spec.column),
          outcome: test.status,
          attempts,
          diagnostics: list(test.results).map(checkpointResult),
        });
      }
    }
  }
  if (report && outcomes.some((outcome) => report.stats?.[outcome] !== counts[outcome]))
    throw invalid();
  if (exitCode === 0 && (!tests.length || counts.unexpected || errorCount)) throw invalid();
  return {
    exitCode,
    phase: report ? 'playwright' : 'before-report',
    counts,
    errorCount,
    tests,
  };
}

async function readReport(file) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid();
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxReportBytes) throw invalid();
    const raw = await handle.readFile('utf8');
    const report = JSON.parse(raw);
    if (!report || typeof report !== 'object') throw invalid();
    return report;
  } catch {
    throw invalid();
  } finally {
    await handle.close();
  }
}

export async function runPublicBrowser({ command, args, cwd, env, output }) {
  const raw = await mkdtemp(join(env.RUNNER_TEMP ?? tmpdir(), 'devsync-browser-private-'));
  const reportFile = join(raw, 'report.json');
  const log = await open(join(raw, 'browser.log'), 'wx', 0o600);
  let exitCode;
  try {
    exitCode = await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env: {
          ...env,
          E2E_PUBLIC_BROWSER_REPORT: '1',
          PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile,
          E2E_PLAYWRIGHT_OUTPUT_DIR: join(raw, 'playwright'),
          E2E_RECOVERY_OUTPUT_DIR: join(raw, 'recovery'),
        },
        stdio: ['ignore', log.fd, log.fd],
      });
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
  } finally {
    await log.close();
  }
  const summary = summarize(await readReport(reportFile), exitCode);
  const pending = output + '.pending';
  await writeFile(pending, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await link(pending, output);
  } finally {
    await unlink(pending);
  }
  return exitCode;
}
