import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';

const auditor = fileURLToPath(new URL('./audit-recovery-operations.mjs', import.meta.url));

function syntheticAudit({ skipped, lostAfterRestart } = {}) {
  // These are generated test inputs for the ledger, not browser or incident observations.
  const directory = mkdtempSync(join(tmpdir(), 'devsync-lifecycle-control-'));
  const server = new Y.Doc();
  const replicas = [new Y.Doc(), new Y.Doc()];
  try {
    server.clientID = 10;
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText()]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    const text = (doc) => doc.getXmlFragment('default').get(0).get(0);
    const encode = (bytes) => Buffer.from(bytes).toString('base64');
    const write = (file, value) => writeFileSync(join(directory, file), JSON.stringify(value));
    const transport = [];
    const local = replicas.map((doc, index) => {
      doc.clientID = index + 11;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
      return { events: [], diagnostics: [], truncated: false };
    });
    for (let n = 0; n < 35; n++) {
      for (const [replica, doc] of replicas.entries()) {
        const marker = `[${replica === 0 ? 'A' : 'B'}${n}]`;
        transport.push({ replica, marker, input: 'dispatched' });
        if (marker === skipped) continue;
        const vector = Y.encodeStateVector(doc);
        const before = text(doc).toString();
        text(doc).insert(text(doc).length, marker);
        const update = Y.encodeStateAsUpdate(doc, vector);
        const payload = encode(update);
        local[replica].events.push(
          { input: marker },
          { client: doc.clientID, beforeState: [...Y.decodeStateVector(vector)], update: payload },
        );
        local[replica].diagnostics.push({
          kind: 'prosemirror-transaction',
          input: marker,
          remote: false,
          before,
          after: text(doc).toString(),
        });
        transport.push(
          { replica, connection: replica + 1, direction: 'to-server', syncType: 2, payload },
          { replica, connection: replica + 1, direction: 'to-browser', status: 1 },
        );
        Y.applyUpdate(server, update);
        Y.applyUpdate(replicas[1 - replica], update);
      }
    }
    const state = () => ({ checkpoint: encode(Y.encodeStateAsUpdate(server)), journal: [] });
    write('operation-trace.json', { events: transport, truncated: false });
    write('local-edits.json', local);
    write('durable-before-crash.json', state());
    if (lostAfterRestart) {
      const index = text(server).toString().indexOf(lostAfterRestart);
      text(server).delete(index, lostAfterRestart.length);
    }
    write('durable-after-restart.json', state());
    write('replicas-after-restart.json', Array(4).fill(text(server).toString()));
    const result = spawnSync(process.execPath, [auditor, directory], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return { exit: result.status, report: JSON.parse(result.stdout) };
  } finally {
    for (const doc of [server, ...replicas]) doc.destroy();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('ledger keeps undispatched-effect inputs in its independent denominator', () => {
  const { exit, report } = syntheticAudit({ skipped: '[A4]' });
  assert.equal(exit, 1);
  assert.equal(report.lifecycle.counts.INTENDED, 70);
  assert.equal(report.lifecycle.counts.INPUT_DISPATCHED, 70);
  assert.equal(report.lifecycle.counts.INPUT_OBSERVED, 69);
  assert.deepEqual(report.lifecycle.incomplete, ['[A4]']);
  assert.deepEqual(report.missingAcknowledged, []);
  assert.equal(report.lifecycle.counts.RECOVERED, 69);
});

test('ledger rejects an acknowledged edit removed only after restart', () => {
  const { exit, report } = syntheticAudit({ lostAfterRestart: '[B23]' });
  assert.equal(exit, 1);
  assert.equal(report.lifecycle.counts.ACKNOWLEDGED, 70);
  assert.equal(report.lifecycle.counts.DURABLE, 70);
  assert.equal(report.lifecycle.counts.RECOVERED, 69);
  assert.deepEqual(report.missingAcknowledged, ['[B23]']);
  assert.equal(report.recoveryStateMismatch, true);
});

test('ledger accepts all independently intended stages in the complete control', () => {
  const { exit, report } = syntheticAudit();
  assert.equal(exit, 0);
  assert(Object.values(report.lifecycle.counts).every((count) => count === 70));
  assert.deepEqual(report.missingAcknowledged, []);
});
