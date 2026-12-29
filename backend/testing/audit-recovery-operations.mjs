import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import { checkRecoveryEffects, idKey, replayRecovery, updateEffects } from './recovery-effects.mjs';

const directory = process.argv[2];
assert(directory, 'Supply the output directory of the isolated browser recovery fixture');
const read = (file) => JSON.parse(readFileSync(join(directory, file), 'utf8'));
const decode = (payload) => Buffer.from(payload, 'base64');
const digest = (payload) => createHash('sha256').update(decode(payload)).digest('hex');

function replay(state) {
  return replayRecovery(
    [state.checkpoint, ...state.journal.map(({ update }) => update)].filter(Boolean).map(decode),
  );
}

const { truncated, events } = read('operation-trace.json');
assert(!truncated && events.every((event) => !event.undecodable), 'Incomplete wire capture');
const pending = new Map();
const acknowledged = [[], []];
const transmitted = [[], []];
for (const { replica, connection, direction, syncType, payload, status } of events) {
  if (replica > 1 || !direction) continue;
  if (!pending.has(connection)) pending.set(connection, []);
  const queue = pending.get(connection);
  // Hocuspocus sends one ordered SyncStatus per processed Step2 or Update on this connection.
  if (direction === 'to-server' && (syncType === 1 || syncType === 2)) {
    queue.push(payload);
    transmitted[replica].push(payload);
  }
  if (direction === 'to-browser' && status !== undefined) {
    const responseTo = queue.shift();
    assert(responseTo, 'A status has no forwarded update on the same connection');
    if (status === 1) acknowledged[replica].push(responseTo);
  }
}
const failure = existsSync(join(directory, 'convergence-failure.json'))
  ? read('convergence-failure.json')
  : null;
const durable = replay(failure?.serverState ?? read('durable-before-crash.json'));
const verifiedReplicas = [];
let restarted;
if (failure) {
  for (const [index, draft] of failure.indexedDbReplicas.entries()) {
    if (!draft.available) continue;
    const state = replay({
      checkpoint: null,
      journal: draft.updates.map((update) => ({ update })),
    });
    assert.deepEqual(state, durable, `IndexedDB replica ${index} differs from durable state`);
    verifiedReplicas.push(index);
  }
  const visibleText = durable.characters.map(([, , char]) => char).join('');
  for (const replica of failure.replicas) assert.equal(replica.text, visibleText);
} else {
  restarted = replay(read('durable-after-restart.json'));
}
const recoveryStateMismatch = !!restarted && !isDeepStrictEqual(restarted, durable);
const pendingRecoveryUpdates = durable.pending || !!restarted?.pending;
const replicaFile = join(directory, 'replicas-after-restart.json');
const replicaTexts = existsSync(replicaFile) ? read('replicas-after-restart.json') : null;
const finalText = durable.characters.map(([, , character]) => character).join('');
const converged = replicaTexts?.length === 4 && replicaTexts.every((text) => text === finalText);

const visible = new Map(
  durable.characters.map(([client, clock, character]) => [idKey(client, clock), character]),
);
assert.equal(visible.size, durable.characters.length, 'Duplicate visible Yjs IDs');

function stringItems(structs) {
  return structs.filter(
    (struct) => struct instanceof Y.Item && struct.content instanceof Y.ContentString,
  );
}

const local = read('local-edits.json');
assert.equal(local.length, 2);
const traced = [];
const missingInput = [];
const missingLocalUpdate = [];
const missingDurable = [];
const missingStatus = [];
const prefixShifted = [];
const stages = [];
const prospective = local.every((trace) => Array.isArray(trace.diagnostics));
const keysCarriedBy = (payloads) =>
  new Set(payloads.flatMap((payload) => [...updateEffects(decode(payload)).inserted.keys()]));
for (const [replica, trace] of local.entries()) {
  assert(!trace.unavailable && !trace.truncated, 'Incomplete local transaction capture');
  const accepted = keysCarriedBy(acknowledged[replica]);
  const sent = keysCarriedBy(transmitted[replica]);
  const byMarker = new Map();
  const inputs = [];
  let pendingInput;
  for (const event of trace.events) {
    if (event.input !== undefined) {
      pendingInput = event.input;
      inputs.push(pendingInput);
    }
    if (!event.update) continue;
    assert(pendingInput, 'Local update without a captured native input');
    const { structs, ds } = Y.decodeUpdate(decode(event.update));
    const items = stringItems(structs);
    assert.equal(items.length, 1, 'Expected one inserted Yjs string in the local update');
    assert.equal(ds.clients.size, 0, 'Unexpected deletion');
    const [{ id, content, origin }] = items;
    assert.equal(id.client, event.client);
    if (content.str !== pendingInput) {
      // The binding can reuse an equal text prefix and insert the remaining characters
      // plus that prefix on the far side. Verify the old prefix by identity and vector.
      const before = new Map(event.beforeState);
      const oldCharacters = durable.characters.filter(
        ([client, clock]) => clock < (before.get(client) ?? 0),
      );
      const anchor = oldCharacters.findIndex(
        ([client, clock]) => origin?.client === client && origin.clock === clock,
      );
      const prefix = pendingInput.split('').findIndex((_, shift) => {
        if (shift === 0 || anchor < shift - 1) return false;
        const shared = oldCharacters
          .slice(anchor - shift + 1, anchor + 1)
          .map(([, , character]) => character)
          .join('');
        return (
          pendingInput.startsWith(shared) && content.str === pendingInput.slice(shift) + shared
        );
      });
      assert(prefix > 0, `Cannot map Yjs insertion to native input ${pendingInput}`);
      prefixShifted.push({ marker: pendingInput, inserted: content.str });
    }
    assert(!byMarker.has(pendingInput), `Duplicate local update for ${pendingInput}`);
    byMarker.set(pendingInput, { id, update: event.update, inserted: content.str });
    pendingInput = undefined;
  }
  for (let n = 0; n < 35; n++) {
    const marker = `[${replica === 0 ? 'A' : 'B'}${n}]`;
    const inputCount = inputs.filter((input) => input === marker).length;
    assert(inputCount <= 1, `Duplicate native input for ${marker}`);
    if (inputCount === 0) missingInput.push(marker);
    const operation = byMarker.get(marker);
    const applied = trace.diagnostics?.some(
      (event) =>
        event.kind === 'prosemirror-transaction' &&
        event.input === marker &&
        !event.remote &&
        typeof event.before === 'string' &&
        typeof event.after === 'string' &&
        event.after.length - event.before.length === marker.length &&
        event.after.split(marker).length === event.before.split(marker).length + 1,
    );
    const effect = operation ? updateEffects(decode(operation.update)) : null;
    const ids = effect ? [...effect.inserted.keys()] : [];
    const matches = (keys) => ids.length > 0 && ids.every((key) => keys.has(key));
    const present = (state) =>
      effect && state ? checkRecoveryEffects(state, [effect]).missing.length === 0 : false;
    const persisted = present(durable);
    const recovered = present(restarted);
    const acknowledgedEffect = matches(accepted);
    stages.push({
      marker,
      INTENDED: true,
      INPUT_DISPATCHED: events.some(
        (event) =>
          event.replica === replica && event.marker === marker && event.input === 'dispatched',
      ),
      INPUT_OBSERVED: inputCount === 1,
      EDITOR_APPLIED: applied ?? null,
      YJS_CREATED: !!operation,
      TRANSMITTED: matches(sent),
      ACKNOWLEDGED: acknowledgedEffect,
      DURABLE: persisted,
      RECOVERED: restarted ? recovered : null,
      CONVERGED: replicaTexts ? recovered && converged && !recoveryStateMismatch : null,
    });
    if (!operation) {
      missingLocalUpdate.push(marker);
      continue;
    }
    byMarker.delete(marker);
    const { id, update } = operation;
    if (!acknowledgedEffect) missingStatus.push(marker);
    if (!persisted) missingDurable.push(marker);
    traced.push({
      marker,
      client: id.client,
      clock: id.clock,
      length: marker.length,
      sha256: digest(update),
    });
  }
  assert.equal(byMarker.size, 0, 'Unexpected synthetic local update');
}

const missingAcknowledged = stages
  .filter((entry) => entry.ACKNOWLEDGED && (!entry.DURABLE || (restarted && !entry.RECOVERED)))
  .map(({ marker }) => marker);
const incomplete = stages.filter(({ marker: _marker, ...checkpoints }) =>
  Object.values(checkpoints).some((value) => value !== true),
);
const lifecycle = {
  counts: Object.fromEntries(
    Object.keys(stages[0])
      .filter((key) => key !== 'marker')
      .map((key) => [
        key,
        stages.every((entry) => entry[key] === null)
          ? null
          : stages.filter((entry) => entry[key] === true).length,
      ]),
  ),
  incomplete: incomplete.map(({ marker }) => marker),
  operations: stages,
};
console.log(
  JSON.stringify(
    {
      ...(prospective ? { lifecycle, recoveryStateMismatch, pendingRecoveryUpdates } : {}),
      missingInput,
      missingLocalUpdate,
      missingStatus,
      missingDurable,
      missingAcknowledged,
      localRepeatedUpdates: traced.length,
      acknowledgedRepeatedUpdates: traced.length - missingStatus.length,
      durableRepeatedUpdates: traced.length - missingDurable.length,
      visibleCharacters: durable.characters.length,
      verifiedIndexedDbReplicas: verifiedReplicas,
      stateVector: durable.stateVector,
      ...(prefixShifted.length ? { prefixShiftedUpdates: prefixShifted } : {}),
      markerB23: traced.find(({ marker }) => marker === '[B23]'),
    },
    null,
    2,
  ),
);
if (
  failure ||
  recoveryStateMismatch ||
  pendingRecoveryUpdates ||
  (replicaTexts && !converged) ||
  (prospective && incomplete.length > 0) ||
  [missingInput, missingLocalUpdate, missingStatus, missingDurable].some((list) => list.length)
) {
  process.exitCode = 1;
}
