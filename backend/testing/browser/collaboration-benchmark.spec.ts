import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, cpus, platform } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as decoding from 'lib0/decoding';
import {
  type CollaborationSample,
  samplesCsv,
  summarizeCollaboration,
} from '../benchmark-collaboration';
import { login } from './identities';

const api = 'http://127.0.0.1:5501/api/v1';
const operationTimeoutMs = 10000;
const pollingMs = 10;
const editor = (page: Page) => page.getByRole('textbox', { name: 'Document content', exact: true });
const saved = (page: Page) => page.getByRole('status').filter({ hasText: /^Saved/ });
const text = (page: Page) =>
  editor(page).evaluate(
    (element) => {
      const instance = (element as HTMLElement & { editor?: { getText(): string } }).editor;
      if (!instance) throw new Error('TipTap unavailable');
      return instance.getText();
    },
    undefined,
    { timeout: operationTimeoutMs },
  );

function boundedInteger(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max)
    throw new Error('Invalid benchmark setting');
  return parsed;
}

function observeTransport(
  client: WebSocketRoute,
  counters: { ack: number; lastAckAt: number; rejected: number; closed: number },
  lag: number,
) {
  const server = client.connectToServer();
  let closed = false;
  let outgoing = Promise.resolve();
  let incoming = Promise.resolve();
  client.onMessage((message) => {
    const arrival = delay(lag);
    outgoing = outgoing
      .then(() => arrival)
      .then(() => {
        if (!closed) server.send(message);
      });
  });
  server.onMessage((message) => {
    const arrival = delay(lag);
    incoming = incoming
      .then(() => arrival)
      .then(() => {
        if (closed) return;
        const decoder = decoding.createDecoder(
          typeof message === 'string' ? Buffer.from(message) : message,
        );
        decoding.readVarString(decoder);
        if (decoding.readVarUint(decoder) === 8) {
          if (decoding.readVarInt(decoder) === 1) {
            counters.ack++;
            counters.lastAckAt = performance.now();
          } else counters.rejected++;
        }
        client.send(message);
      });
  });
  client.onClose((code, reason) => {
    closed = true;
    void server.close({ code, reason });
  });
  server.onClose((code, reason) => {
    if (!closed) counters.closed++;
    closed = true;
    void client.close({ code, reason });
  });
}

test('measures replication and native journal acknowledgments with two disposable browser clients', async ({
  browser,
}) => {
  test.setTimeout(900000);
  const lag = boundedInteger(process.env.E2E_BENCHMARK_LAG_MS, 0, 600);
  const output = resolve(
    process.env.E2E_BENCHMARK_OUTPUT || 'test-results/collaboration-benchmark',
  );
  const startedAt = new Date().toISOString();
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const workingTreeModified =
    execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0;
  const samples: CollaborationSample[] = [];
  const totals = { missingMarkers: 0, duplicateMarkers: 0, rejectedFrames: 0, serverClosures: 0 };
  let completedRuns = 0;
  let stage = 'setup';
  try {
    for (let run = 1; run <= 3; run++) {
      const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
      const counters = contexts.map(() => ({ ack: 0, lastAckAt: 0, rejected: 0, closed: 0 }));
      const ownerLinks = new Set<WebSocketRoute>();
      let offline = false;
      try {
        stage = 'setup';
        await Promise.all([login(contexts[0], 'owner'), login(contexts[1], 'editor')]);
        const response = await contexts[0].request.post(`${api}/workspaces`, {
          data: { name: 'Synchronization timing fixture' },
        });
        expect(response.status()).toBe(201);
        const { id: workspaceId }: { id: string } = await response.json();
        expect(
          (
            await contexts[0].request.post(`${api}/workspaces/${workspaceId}/invite`, {
              data: { email: 'sample-editor@devsync.invalid', role: 'EDITOR' },
            })
          ).status(),
        ).toBe(201);
        const created = await contexts[0].request.post(
          `${api}/workspaces/${workspaceId}/documents`,
          {
            data: { title: 'Synthetic benchmark document' },
          },
        );
        expect(created.status()).toBe(201);
        const { id: documentId }: { id: string } = await created.json();
        for (const [index, context] of contexts.entries()) {
          await context.routeWebSocket('**/yjs', (client) => {
            if (index === 0 && offline) {
              void client.close({ code: 1001, reason: 'Benchmark partition' });
              return;
            }
            if (index === 0) ownerLinks.add(client);
            observeTransport(client, counters[index], lag);
          });
        }
        const pages = await Promise.all(contexts.map((context) => context.newPage()));
        const path = `/workspace/${workspaceId}/docs/${documentId}`;
        await Promise.all(
          pages.map(async (page) => {
            await page.goto(path);
            await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
            await expect(saved(page)).toBeVisible();
            await editor(page).click();
          }),
        );

        const markers: string[] = [];
        async function measure(
          operation: number,
          mode: CollaborationSample['mode'],
          senders: number[],
        ) {
          const sample: CollaborationSample = {
            run,
            operation,
            mode,
            status: 'failed',
            localMs: null,
            visibleMs: null,
            durableMs: null,
            convergenceMs: null,
          };
          samples.push(sample);
          const entries = senders.map((sender) => ({
            sender,
            marker: `DS_${run}_${operation}_${sender}_END`,
          }));
          markers.push(...entries.map(({ marker }) => marker));
          const previousAck = counters.map(({ ack }) => ack);
          const reconnect = mode === 'reconnect';
          if (reconnect) {
            offline = true;
            await contexts[0].setOffline(true);
            for (const link of ownerLinks)
              await link.close({ code: 1001, reason: 'Benchmark partition' });
            ownerLinks.clear();
            await expect(
              pages[0].getByRole('status').filter({ hasText: /^Offline/ }),
            ).toBeVisible();
          }
          const start = performance.now();
          await Promise.all(
            entries.map(async ({ sender, marker }) => {
              await pages[sender].keyboard.press('Control+End');
              await pages[sender].keyboard.insertText(` ${marker} `);
            }),
          );
          let restored = start;
          if (reconnect) {
            if (!(await text(pages[0])).includes(entries[0].marker))
              throw new Error('Offline marker missing locally');
            sample.localMs = performance.now() - start;
            restored = performance.now();
            offline = false;
            await contexts[0].setOffline(false);
          }
          while (performance.now() - restored < operationTimeoutMs) {
            const state = await Promise.all(pages.map(text));
            const now = performance.now();
            const observes = (replica: number, marker: string) => state[replica].includes(marker);
            if (
              sample.localMs === null &&
              entries.every(({ sender, marker }) => observes(sender, marker))
            )
              sample.localMs = now - start;
            if (
              sample.visibleMs === null &&
              entries.every(({ sender, marker }) => observes(1 - sender, marker))
            )
              sample.visibleMs = now - restored;
            if (
              sample.durableMs === null &&
              entries.every(
                ({ sender }) =>
                  counters[sender].ack > previousAck[sender] &&
                  counters[sender].lastAckAt >= restored,
              )
            )
              sample.durableMs =
                Math.max(...entries.map(({ sender }) => counters[sender].lastAckAt)) - restored;
            if (
              sample.convergenceMs === null &&
              state[0] === state[1] &&
              entries.every(({ marker }) => state[0].split(marker).length === 2)
            )
              sample.convergenceMs = now - restored;
            if (
              sample.localMs !== null &&
              sample.visibleMs !== null &&
              sample.durableMs !== null &&
              sample.convergenceMs !== null
            ) {
              await Promise.all(
                pages.map((page) =>
                  expect(saved(page)).toBeVisible({ timeout: operationTimeoutMs }),
                ),
              );
              sample.status = 'passed';
              return;
            }
            await delay(pollingMs);
          }
          throw new Error(`Operation deadline exceeded for ${mode} sample ${operation}`);
        }

        stage = 'measurement';
        for (let index = 0; index < 220; index++)
          await measure(index, index < 20 ? 'warmup' : 'alternating', [index % 2]);
        for (let index = 220; index < 240; index++) await measure(index, 'concurrent', [0, 1]);
        for (let index = 240; index < 245; index++) await measure(index, 'reconnect', [0]);

        stage = 'fresh-client-verification';
        const fresh = await browser.newContext();
        try {
          await login(fresh, 'owner');
          const page = await fresh.newPage();
          await page.goto(path);
          await expect(saved(page)).toBeVisible();
          const authoritative = await text(page);
          const record = await fresh.request.get(`${api}/documents/${documentId}`, {
            timeout: operationTimeoutMs,
          });
          expect(record.status()).toBe(200);
          const persisted = JSON.stringify((await record.json()).content);
          for (const marker of markers) {
            const occurrences = authoritative.split(marker).length - 1;
            const persistedOccurrences = persisted.split(marker).length - 1;
            if (!occurrences || !persistedOccurrences) totals.missingMarkers++;
            totals.duplicateMarkers += Math.max(0, occurrences - 1, persistedOccurrences - 1);
          }
        } finally {
          await fresh.close();
        }
        expect(totals.missingMarkers).toBe(0);
        expect(totals.duplicateMarkers).toBe(0);
        expect(counters.reduce((sum, counter) => sum + counter.rejected, 0)).toBe(0);
        completedRuns++;
      } finally {
        totals.rejectedFrames += counters.reduce((sum, counter) => sum + counter.rejected, 0);
        totals.serverClosures += counters.reduce((sum, counter) => sum + counter.closed, 0);
        await Promise.all(contexts.map((context) => context.close()));
      }
    }
  } finally {
    const summary = summarizeCollaboration(samples);
    const result = {
      sha,
      workingTreeModified,
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: 'loopback disposable PostgreSQL/Redis and fixture identities',
      hardware: {
        platform: platform(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        logicalCpus: cpus().length,
      },
      browser: browser.version(),
      clients: 2,
      artificialLagPerDirectionMs: lag,
      operationTimeoutMs,
      pollingMs,
      expectedRuns: 3,
      completedRuns,
      status: completedRuns === 3 ? 'passed' : 'failed',
      ...(completedRuns === 3 ? {} : { failureStage: stage }),
      ...totals,
      summary,
    };
    await mkdir(output, { recursive: true });
    await Promise.all([
      writeFile(resolve(output, 'benchmark-results.json'), JSON.stringify(result, null, 2) + '\n'),
      writeFile(resolve(output, 'benchmark-samples.csv'), samplesCsv(samples)),
      writeFile(
        resolve(output, 'benchmark-summary.md'),
        [
          '# Collaboration benchmark',
          '',
          `Base revision \`${sha}\`. Working tree modified: ${workingTreeModified}. ${completedRuns}/3 runs complete.`,
          '',
          `Loopback fixture with ${lag} ms injected per direction. Timings include coordinator observation overhead.`,
          '',
          '| Workload | Completed | Failed | Visible p50 | Visible p95 | Visible p99 |',
          '| --- | ---: | ---: | ---: | ---: | ---: |',
          ...summary.map(
            ({ mode, passed, failed, timings }) =>
              `| ${mode} | ${passed} | ${failed} | ${timings.visibleMs?.p50.toFixed(2) ?? '—'} | ${timings.visibleMs?.p95.toFixed(2) ?? '—'} | ${timings.visibleMs?.p99.toFixed(2) ?? '—'} |`,
          ),
          '',
          'All timing values are in milliseconds.',
          '',
        ].join('\n'),
      ),
    ]);
  }
});
