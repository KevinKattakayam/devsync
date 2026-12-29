import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  latencyPercentiles,
  samplesCsv,
  summarizeCollaboration,
} from './benchmark-collaboration.ts';

test('uses nearest-rank percentiles and keeps failure counts distinct from collected timings', () => {
  assert.deepEqual(latencyPercentiles([99, 1, 3, 2]), {
    samples: 4,
    p50: 2,
    p95: 99,
    p99: 99,
    max: 99,
  });
  assert.equal(latencyPercentiles([]), null);
  const sample = {
    run: 1,
    operation: 1,
    mode: 'alternating',
    status: 'passed',
    localMs: 0,
    visibleMs: 10,
    durableMs: 12,
    convergenceMs: null,
  };
  const failed = {
    ...sample,
    operation: 2,
    status: 'failed',
    visibleMs: null,
    durableMs: null,
  };
  const [online] = summarizeCollaboration([sample, failed, { ...sample, mode: 'warmup' }]);
  assert.deepEqual([online.attempted, online.passed, online.failed], [2, 1, 1]);
  assert.deepEqual(online.timings.visibleMs, { samples: 1, p50: 10, p95: 10, p99: 10, max: 10 });
  assert.match(samplesCsv([sample, failed]), /1,2,alternating,failed,0\.000,,,\n$/);
});
