import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const markers = ['A', 'B'].flatMap((side) =>
  Array.from({ length: 35 }, (_, index) => `[${side}${index}]`),
);
const unavailable = 'unavailable';
const maxCaptureBytes = 8 * 1024 * 1024;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const flag = (value) => (typeof value === 'boolean' ? value : unavailable);
const count = (value) =>
  Number.isSafeInteger(value) && value >= 0 && value <= markers.length ? value : unavailable;

async function readCapture(directory, file) {
  try {
    const handle = await open(
      join(directory, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (stat.isFile() && stat.size <= maxCaptureBytes)
        return JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    // Failed tests may leave missing or incomplete captures.
  }
  return null;
}

function runAudit(directory, auditor, timeout) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [auditor, directory],
      { timeout, killSignal: 'SIGKILL', maxBuffer: maxCaptureBytes },
      (error, stdout) => {
        if (error?.killed) return resolve({ status: 'timed-out' });
        // The auditor can report valid counts and exit 1 when it finds a discrepancy.
        if (!error || error.code === 1) {
          try {
            const report = JSON.parse(stdout);
            if (object(report?.lifecycle?.counts)) return resolve({ status: 'reported', report });
          } catch {
            // Never forward auditor stdout, stderr or exception messages to the runner log.
          }
        }
        resolve({ status: unavailable });
      },
    );
  });
}

function projectInput(traces) {
  if (
    !Array.isArray(traces) ||
    traces.length !== 2 ||
    !traces.every(
      (trace) =>
        object(trace) &&
        trace.truncated === false &&
        !trace.unavailable &&
        Array.isArray(trace.diagnostics) &&
        trace.diagnostics.length <= 4096 &&
        trace.diagnostics.every((event) => object(event) && typeof event.kind === 'string'),
    )
  )
    return { wrongTargetInputs: unavailable, splitMarkers: unavailable };

  const wrongTargets = new Set();
  const splits = new Set();
  let completeTargets = true;
  let completeSplits = true;
  for (const { diagnostics } of traces) {
    for (const {
      kind,
      data,
      input,
      trusted,
      inEditor,
      focused,
      editable,
      remote,
      before,
      after,
    } of diagnostics) {
      if (kind === 'beforeinput' && markers.includes(data)) {
        if (![trusted, inEditor, focused, editable].every((value) => typeof value === 'boolean'))
          completeTargets = false;
        else if (trusted && !(inEditor && focused && editable)) wrongTargets.add(data);
      }
      if (kind !== 'prosemirror-transaction' || !markers.includes(input) || remote === true)
        continue;
      // Selection-only transactions omit both texts.
      if (before === undefined && after === undefined) continue;
      if (remote !== false || typeof before !== 'string' || typeof after !== 'string') {
        completeSplits = false;
        continue;
      }
      if (
        after.length === before.length + input.length &&
        after.split(input).length === before.split(input).length + 1
      ) {
        for (const marker of markers)
          if (before.includes(marker) && !after.includes(marker)) splits.add(marker);
      }
    }
  }
  return {
    wrongTargetInputs: completeTargets ? wrongTargets.size : unavailable,
    splitMarkers: completeSplits ? splits.size : unavailable,
  };
}

function markerCount(list) {
  return Array.isArray(list) &&
    list.length <= markers.length &&
    new Set(list).size === list.length &&
    list.every((marker) => markers.includes(marker))
    ? list.length
    : unavailable;
}

export async function recoveryDiagnostics(
  directory,
  {
    auditor = fileURLToPath(
      new URL('../../backend/testing/audit-recovery-operations.mjs', import.meta.url),
    ),
    timeout = 20_000,
  } = {},
) {
  const [{ status, report }, failure, traces] = await Promise.all([
    runAudit(directory, auditor, timeout),
    readCapture(directory, 'convergence-failure.json'),
    readCapture(directory, 'local-edits.json'),
  ]);
  const lifecycle = Object.fromEntries(
    stages.map((stage) => [stage, count(report?.lifecycle.counts[stage])]),
  );
  const verified = report?.verifiedIndexedDbReplicas;
  const replicas =
    Array.isArray(failure?.replicas) && failure.replicas.length === 3 ? failure.replicas : [];
  const drafts =
    Array.isArray(failure?.indexedDbReplicas) && failure.indexedDbReplicas.length === 3
      ? failure.indexedDbReplicas
      : [];
  return {
    auditor: status,
    lifecycle,
    ...projectInput(traces),
    replicaDivergence:
      replicas.length === 3 && typeof failure.equal === 'boolean' ? !failure.equal : unavailable,
    replicas: [0, 1, 2].map((index) => ({
      missingMarkers: markerCount(replicas[index]?.missingMarkers),
      duplicateMarkers: markerCount(replicas[index]?.duplicatedMarkers),
      expectedCharacterCounts: flag(replicas[index]?.expectedCharacterCounts),
      indexedDbMissingMarkers:
        drafts[index]?.available === true ? markerCount(drafts[index].missingMarkers) : unavailable,
    })),
    pendingRecoveryUpdates: flag(report?.pendingRecoveryUpdates),
    recoveryStateMismatch:
      lifecycle.RECOVERED === unavailable ? unavailable : flag(report?.recoveryStateMismatch),
    indexedDbReplicasVerified:
      drafts.length === 3 &&
      Array.isArray(verified) &&
      verified.length <= 3 &&
      new Set(verified).size === verified.length &&
      verified.every((index) => [0, 1, 2].includes(index) && drafts[index]?.available === true)
        ? verified.length
        : unavailable,
  };
}
