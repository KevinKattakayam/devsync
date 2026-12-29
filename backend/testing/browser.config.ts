import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './browser',
  outputDir: process.env.E2E_PLAYWRIGHT_OUTPUT_DIR,
  testMatch: process.env.E2E_PORTABILITY
    ? 'portability.spec.ts'
    : process.env.E2E_INBOX
      ? 'inbox.spec.ts'
      : process.env.E2E_AUTOMATION
        ? 'automation.spec.ts'
        : process.env.E2E_GROUNDED
          ? 'grounded-ai.spec.ts'
          : process.env.E2E_DECISION_EXECUTION
            ? 'decision-execution.spec.ts'
            : process.env.E2E_SEARCH
              ? 'search.spec.ts'
              : process.env.E2E_GITHUB_TRAIL
                ? 'github-trail.spec.ts'
                : process.env.E2E_RECOVERY
                  ? 'recovery.spec.ts'
                  : process.env.E2E_IDENTITY
                    ? 'identity-lifecycle.spec.ts'
                    : process.env.E2E_QUALITY
                      ? [
                          'journeys.spec.ts',
                          'contracts.spec.ts',
                          'shell.spec.ts',
                          'quality.spec.ts',
                        ]
                      : process.env.E2E_AI_COST
                        ? 'ai-cost.spec.ts'
                        : process.env.E2E_ASYNC_DIGEST
                          ? 'async-digest.spec.ts'
                          : process.env.E2E_SNIPPET_SAFETY
                            ? 'snippet-safety.spec.ts'
                            : process.env.E2E_DECISIONS
                              ? 'decisions.spec.ts'
                              : process.env.E2E_AI
                                ? 'ai.spec.ts'
                                : process.env.E2E_KANBAN
                                  ? 'kanban.spec.ts'
                                  : process.env.E2E_EDITOR
                                    ? 'editor.spec.ts'
                                    : process.env.E2E_SETTINGS
                                      ? 'settings.spec.ts'
                                      : process.env.E2E_DASHBOARD
                                        ? 'dashboard.spec.ts'
                                        : process.env.E2E_SHELL
                                          ? 'shell.spec.ts'
                                          : process.env.E2E_UI_CAPTURE
                                            ? 'capture.spec.ts'
                                            : ['journeys.spec.ts', 'contracts.spec.ts'],
  timeout:
    process.env.E2E_PORTABILITY ||
    process.env.E2E_RECOVERY ||
    process.env.E2E_QUALITY ||
    process.env.E2E_SHELL ||
    process.env.E2E_SETTINGS ||
    process.env.E2E_EDITOR
      ? 240000
      : 90000,
  ...(process.env.E2E_QUALITY_FILTER
    ? { grep: new RegExp(process.env.E2E_QUALITY_FILTER) }
    : process.env.E2E_EDITOR && process.env.E2E_EDITOR_FILTER
      ? { grep: new RegExp(process.env.E2E_EDITOR_FILTER) }
      : process.env.E2E_SETTINGS && process.env.E2E_SETTINGS_FILTER
        ? { grep: new RegExp(process.env.E2E_SETTINGS_FILTER) }
        : process.env.E2E_DASHBOARD && process.env.E2E_DASHBOARD_FILTER
          ? { grep: new RegExp(process.env.E2E_DASHBOARD_FILTER) }
          : {}),
  ...(process.env.E2E_SHELL_UPDATE === '1' ? { updateSnapshots: 'all' as const } : {}),
  expect: { timeout: 15000 },
  workers: 1,
  ...(process.env.E2E_RECOVERY_FAIL_FAST === '1' ? { maxFailures: 1 } : {}),
  retries: 0,
  forbidOnly: true,
  ...(process.env.E2E_COLLABORATION_BENCHMARK
    ? { testMatch: 'collaboration-benchmark.spec.ts' }
    : {}),
  reporter: process.env.E2E_PUBLIC_BROWSER_REPORT === '1' ? 'json' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:3001',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_PATH,
    },
  },
});
