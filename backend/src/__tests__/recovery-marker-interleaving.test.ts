import * as Y from 'yjs';

const textOf = (doc: Y.Doc): Y.XmlText =>
  (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;

function visibleCharacters(doc: Y.Doc) {
  const text = textOf(doc);
  const value: string = text.toString();
  return value.split('').map((character, index) => {
    const id = Y.createRelativePositionFromTypeIndex(text, index).item;
    if (!id) throw new Error('Missing ID for visible fixture character');
    return { client: id.client, clock: id.clock, character };
  });
}

function sortById(characters: ReturnType<typeof visibleCharacters>) {
  return [...characters].sort((a, b) => a.client - b.client || a.clock - b.clock);
}

it('distinguishes a split marker from missing or duplicated operations across bounded replay', () => {
  const docs: Y.Doc[] = [];
  const replica = (client: number, updates: Uint8Array[] = []) => {
    const doc = new Y.Doc();
    docs.push(doc);
    doc.clientID = client;
    for (const update of updates) Y.applyUpdate(doc, update);
    return doc;
  };
  try {
    const server = replica(100);
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText()]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    const initialCheckpoint = Y.encodeStateAsUpdate(server);
    let owner = replica(101, [initialCheckpoint]);
    const editor = replica(102, [initialCheckpoint]);
    const viewer = replica(103, [initialCheckpoint]);
    const expected: ReturnType<typeof visibleCharacters> = [];
    const insert = (doc: Y.Doc, value: string, offset = textOf(doc).length) => {
      const vector = Y.encodeStateVector(doc);
      const clock = Y.decodeStateVector(vector).get(doc.clientID) ?? 0;
      for (const [index, character] of value.split('').entries()) {
        expected.push({ client: doc.clientID, clock: clock + index, character });
      }
      textOf(doc).insert(offset, value);
      return Y.encodeStateAsUpdate(doc, vector);
    };
    const deliver = (updates: Uint8Array[]) => {
      for (const target of [server, viewer, owner, editor]) {
        for (const update of updates) Y.applyUpdate(target, update);
      }
    };

    // Fixed barriers model latency, the offline reload, and reconnect with independent edits.
    deliver([insert(editor, 'EDITOR_CONCURRENT '), insert(owner, 'OWNER_CONCURRENT ')]);
    insert(owner, 'LOCAL_RELOAD_RECOVERY ');
    const offlineDraft = Y.encodeStateAsUpdate(owner);
    const onlineEdit = insert(editor, 'ONLINE_DURING_PARTITION ');
    Y.applyUpdate(server, onlineEdit);
    Y.applyUpdate(viewer, onlineEdit);
    owner = replica(104, [offlineDraft]);
    expect(textOf(owner).toString()).toContain('LOCAL_RELOAD_RECOVERY ');
    const reconnect = Y.encodeStateAsUpdate(owner, Y.encodeStateVector(server));
    deliver([onlineEdit, reconnect]);

    let checkpoint = Y.encodeStateAsUpdate(server);
    let journal: Uint8Array[] = [];
    const markers = Array.from({ length: 35 }, (_, n) => [`[A${n}]`, `[B${n}]`]);
    for (const [n, [a, b]] of markers.entries()) {
      // Inject an interior caret after B23 has arrived. The historical caret was not captured.
      const before = textOf(owner).toString();
      const offset = n === 24 ? before.indexOf('[B23]') + 2 : before.length;
      if (n === 24) expect(before.slice(offset - 2, offset + 3)).toBe('[B23]');
      const aUpdate = insert(owner, a, offset);
      const bUpdate = insert(editor, b);
      journal.push(bUpdate, aUpdate);
      deliver([bUpdate, aUpdate]);
      if (n === 31) {
        checkpoint = Y.encodeStateAsUpdate(server);
        journal = [];
      }
    }

    // Repeating a delivered binary update must be idempotent.
    const restarted = replica(105, [checkpoint, ...journal, ...journal]);
    const finalText = textOf(server).toString();
    expect(finalText).toHaveLength(411);
    expect(finalText).toContain('[B[A24]23]');
    expect(markers.flat().filter((marker) => finalText.split(marker).length !== 2)).toEqual([
      '[B23]',
    ]);
    const markerIds = expected.filter(
      ({ client, clock }) => client === 102 && clock >= 147 && clock < 152,
    );
    const splitCharacters = visibleCharacters(server).filter(
      ({ client, clock }) => client === 102 && clock >= 147 && clock < 152,
    );
    expect(markerIds.map(({ character }) => character).join('')).toBe('[B23]');
    expect(splitCharacters).toEqual(markerIds);
    for (const target of [owner, editor, viewer, restarted]) {
      expect(textOf(target).toString()).toBe(finalText);
      expect(Y.encodeStateVector(target)).toEqual(Y.encodeStateVector(server));
    }
    for (const target of [owner, editor, viewer, server, restarted]) {
      expect(sortById(visibleCharacters(target))).toEqual(sortById(expected));
    }

    // A tombstone can leave vectors equal. The visible ID check still detects the deletion.
    textOf(restarted).delete(finalText.indexOf('[B[A24]23]'), 1);
    expect(Y.encodeStateVector(restarted)).toEqual(Y.encodeStateVector(server));
    expect(sortById(visibleCharacters(restarted))).not.toEqual(sortById(expected));
    const duplicated = replica(106, [Y.encodeStateAsUpdate(server)]);
    textOf(duplicated).insert(textOf(duplicated).length, '[B23]');
    expect(sortById(visibleCharacters(duplicated))).not.toEqual(sortById(expected));
  } finally {
    for (const doc of docs) doc.destroy();
  }
});
