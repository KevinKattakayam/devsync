export type CollaborationSample = {
  run: number;
  operation: number;
  mode: 'warmup' | 'alternating' | 'concurrent' | 'reconnect';
  status: 'passed' | 'failed';
  localMs: number | null;
  visibleMs: number | null;
  durableMs: number | null;
  convergenceMs: number | null;
};

const metrics = ['localMs', 'visibleMs', 'durableMs', 'convergenceMs'] as const;

export function latencyPercentiles(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  if (!sorted.length) return null;
  const nearestRank = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1];
  return {
    samples: sorted.length,
    p50: nearestRank(0.5),
    p95: nearestRank(0.95),
    p99: nearestRank(0.99),
    max: sorted[sorted.length - 1],
  };
}

export function summarizeCollaboration(samples: readonly CollaborationSample[]) {
  return (['alternating', 'concurrent', 'reconnect'] as const).map((mode) => {
    const group = samples.filter((sample) => sample.mode === mode);
    const passed = group.filter((sample) => sample.status === 'passed').length;
    const timings = Object.fromEntries(
      metrics.map((metric) => [
        metric,
        latencyPercentiles(group.flatMap((sample) => sample[metric] ?? [])),
      ]),
    );
    return { mode, attempted: group.length, passed, failed: group.length - passed, timings };
  });
}

export function samplesCsv(samples: readonly CollaborationSample[]) {
  return (
    [
      ['run', 'operation', 'mode', 'status', ...metrics].join(','),
      ...samples.map((sample) =>
        [
          sample.run,
          sample.operation,
          sample.mode,
          sample.status,
          ...metrics.map((metric) => sample[metric]?.toFixed(3) ?? ''),
        ].join(','),
      ),
    ].join('\n') + '\n'
  );
}
