import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { checkRecoveryEffects, replayRecovery, updateEffects } from './recovery-effects.mjs';

test('audits concurrent and interior inserts, offline deletion, reordered retries and denied writes', () => {
  const docs = [];
  function replica(client, updates = []) {
    const doc = new Y.Doc();
    docs.push(doc);
    doc.clientID = client;
    for (const update of updates) Y.applyUpdate(doc, update);
    return doc;
  }
  function text(doc) {
    return doc.getXmlFragment('default').get(0).get(0);
  }
  function edit(doc, change) {
    let operation;
    const capture = (update) => {
      operation = update;
    };
    doc.once('update', capture);
    doc.transact(() => change(text(doc)));
    assert(operation);
    return operation;
  }
  try {
    const base = replica(10);
    const paragraph = new Y.XmlElement('paragraph');
    const body = new Y.XmlText();
    body.insert(0, 'ABCDE');
    paragraph.insert(0, [body]);
    base.getXmlFragment('default').insert(0, [paragraph]);
    const checkpoint = Y.encodeStateAsUpdate(base);
    const owner = replica(11, [checkpoint]);
    const offline = replica(12, [checkpoint]);
    const interior = edit(owner, (value) => value.insert(2, 'inside'));
    const remove = edit(offline, (value) => value.delete(3, 1));
    const append = edit(offline, (value) => value.insert(value.length, 'tail'));
    const denied = replica(13, [checkpoint]);
    const deniedEdit = edit(denied, (value) => {
      value.delete(0, 1);
      value.insert(0, 'denied');
    });

    const allowed = [interior, remove, append].map(updateEffects);
    const deniedEffects = [updateEffects(deniedEdit)];
    const journal = [append, interior, remove, append, interior];
    const recovered = replayRecovery([checkpoint, ...journal]);
    const synced = replayRecovery([checkpoint, remove, append, interior]);
    const restarted = replayRecovery([
      Y.encodeStateAsUpdate(replica(14, [checkpoint, ...journal])),
    ]);
    assert.deepEqual(recovered, synced);
    assert.deepEqual(recovered, restarted);
    assert.equal(recovered.xml, '<paragraph>ABinsideCEtail</paragraph>');
    assert.deepEqual(checkRecoveryEffects(recovered, allowed, deniedEffects), {
      missing: [],
      unexpected: [],
      duplicateIds: 0,
      pending: false,
    });

    const missingDelete = replayRecovery([checkpoint, interior, append]);
    assert(
      checkRecoveryEffects(missingDelete, allowed).missing.some(({ kind }) => kind === 'deletion'),
    );
    const missingInsert = replayRecovery([checkpoint, append, remove]);
    assert(
      checkRecoveryEffects(missingInsert, allowed).missing.some(({ kind }) => kind === 'insertion'),
    );
    const unauthorized = replayRecovery([checkpoint, ...journal, deniedEdit]);
    assert(
      checkRecoveryEffects(unauthorized, allowed, deniedEffects).unexpected.some(
        ({ kind }) => kind === 'denied-insertion',
      ),
    );
    assert(
      checkRecoveryEffects(unauthorized, allowed, deniedEffects).unexpected.some(
        ({ kind }) => kind === 'denied-deletion',
      ),
    );
    const duplicate = edit(replica(15, [checkpoint, ...journal]), (value) =>
      value.insert(value.length, 'tail'),
    );
    assert.notDeepEqual(replayRecovery([checkpoint, ...journal, duplicate]), recovered);
    const wrongAnchor = edit(replica(11, [checkpoint]), (value) => value.insert(0, 'inside'));
    const misplaced = replayRecovery([checkpoint, wrongAnchor, remove, append]);
    assert.deepEqual(misplaced.stateVector, recovered.stateVector);
    assert.deepEqual(checkRecoveryEffects(misplaced, allowed).missing, []);
    assert.notEqual(misplaced.xml, recovered.xml);
    assert.notDeepEqual(misplaced.characters, recovered.characters);
    const repeatedIdentity = {
      ...recovered,
      characters: [...recovered.characters, recovered.characters[0]],
    };
    assert.equal(checkRecoveryEffects(repeatedIdentity, allowed).duplicateIds, 1);
  } finally {
    for (const doc of docs) doc.destroy();
  }
});
