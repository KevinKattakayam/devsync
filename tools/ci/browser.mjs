import { spawn } from 'node:child_process';
import { runPublicBrowser } from './browser-summary.mjs';
const targets = {
  inbox: { E2E_INBOX: '1', E2E_ASYNC_DIGEST: '1' },
  automation: { E2E_AUTOMATION: '1' },
  grounded: { E2E_GROUNDED: '1' },
  core: {},
  'collaboration-benchmark': { E2E_COLLABORATION_BENCHMARK: '1' },
  'decision-execution': { E2E_DECISION_EXECUTION: '1' },
  search: { E2E_SEARCH: '1' },
  'github-trail': { E2E_GITHUB_TRAIL: '1' },
  identity: { E2E_IDENTITY: '1' },
  recovery: {
    E2E_RECOVERY: '1',
    // Dedicated runs may retain raw recovery diagnostics outside the public artifact.
    E2E_RECOVERY_OUTPUT_DIR:
      process.env.E2E_RECOVERY_OUTPUT_DIR || 'test-results/recovery-evidence',
  },
  'ai-cost': { E2E_AI_COST: '1' },
  editor: { E2E_EDITOR: '1' },
  kanban: { E2E_KANBAN: '1' },
  settings: { E2E_SETTINGS: '1' },
  dashboard: { E2E_DASHBOARD: '1' },
  decisions: { E2E_DECISIONS: '1' },
  'snippet-safety': { E2E_SNIPPET_SAFETY: '1' },
  portability: { E2E_PORTABILITY: '1' },
  'async-digest': { E2E_ASYNC_DIGEST: '1' },
  shell: { E2E_SHELL: '1', E2E_SHELL_PASS: 'final' },
};
const target = process.argv[2];
if (!Object.hasOwn(targets, target)) throw new Error('Unknown browser target');
const args = ['--import', 'tsx', 'testing/run-browser.ts'];
const env = { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'warn', ...targets[target] };
const [flag, output] = process.argv.slice(3);
if (flag === '--public-summary' && output) {
  try {
    process.exitCode = await runPublicBrowser({
      command: process.execPath,
      args,
      cwd: 'backend',
      env,
      output,
      recovery: target === 'recovery',
    });
  } catch {
    console.error('Public browser summary could not be generated.');
    process.exitCode = 1;
  }
} else if (flag === undefined) {
  const child = spawn(process.execPath, args, { cwd: 'backend', stdio: 'inherit', env });
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
} else {
  throw new Error('Invalid browser runner arguments');
}
