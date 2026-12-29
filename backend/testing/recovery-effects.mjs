import * as Y from 'yjs';

export const idKey = (client, clock) => `${client}:${clock}`;

export function replayRecovery(updates) {
  const doc = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(doc, update);
    const characters = [];
    function collect(element) {
      for (const child of element.toArray()) {
        if (child instanceof Y.XmlElement) collect(child);
        if (!(child instanceof Y.XmlText)) continue;
        const text = child
          .toDelta()
          .map(({ insert }) => insert)
          .join('');
        for (let index = 0; index < text.length; index++) {
          const id = Y.createRelativePositionFromTypeIndex(child, index).item;
          if (!id) throw new Error('Visible recovery character has no Yjs identity');
          characters.push([id.client, id.clock, text[index]]);
        }
      }
    }
    const root = doc.getXmlFragment('default');
    collect(root);
    const tombstones = Y.decodeUpdate(Y.encodeStateAsUpdate(doc)).ds.clients;
    const byClient = ([left], [right]) => left - right;
    return {
      characters,
      xml: root.toString(),
      stateVector: [...Y.decodeStateVector(Y.encodeStateVector(doc))].sort(byClient),
      tombstones: [...tombstones].sort(byClient),
      pending: !!(doc.store.pendingStructs || doc.store.pendingDs),
    };
  } finally {
    doc.destroy();
  }
}

export function updateEffects(update) {
  const { structs, ds } = Y.decodeUpdate(update);
  const inserted = new Map();
  for (const item of structs) {
    if (!(item instanceof Y.Item && item.content instanceof Y.ContentString)) continue;
    for (let offset = 0; offset < item.length; offset++) {
      inserted.set(idKey(item.id.client, item.id.clock + offset), item.content.str[offset]);
    }
  }
  return { inserted, deleted: ds.clients };
}

export function checkRecoveryEffects(state, allowed, denied = []) {
  const visible = new Map(
    state.characters.map(([client, clock, text]) => [idKey(client, clock), text]),
  );
  const tombstones = new Map(state.tombstones);
  const vector = new Map(state.stateVector);
  const deleted = (sets, client, clock) =>
    sets.get(client)?.some(({ clock: start, len }) => clock >= start && clock < start + len) ??
    false;
  const checks = {
    missing: [],
    unexpected: [],
    duplicateIds: state.characters.length - visible.size,
    pending: state.pending,
  };
  const knownDeletions = new Map();
  for (const { deleted: ranges } of allowed) {
    for (const [client, spans] of ranges) {
      knownDeletions.set(client, [...(knownDeletions.get(client) ?? []), ...spans]);
      for (const { clock, len } of spans) {
        const allDeleted = Array.from({ length: len }, (_, index) => clock + index).every(
          (offset) => deleted(tombstones, client, offset) && !visible.has(idKey(client, offset)),
        );
        if (!allDeleted) checks.missing.push({ kind: 'deletion', client, clock, len });
      }
    }
  }
  for (const { inserted } of allowed) {
    for (const [key, text] of inserted) {
      const [client, clock] = key.split(':').map(Number);
      if (deleted(knownDeletions, client, clock)) continue;
      if (visible.get(key) !== text) checks.missing.push({ kind: 'insertion', key, text });
    }
  }
  for (const { inserted, deleted: ranges } of denied) {
    for (const key of inserted.keys()) {
      const [client, clock] = key.split(':').map(Number);
      if ((vector.get(client) ?? 0) > clock)
        checks.unexpected.push({ kind: 'denied-insertion', key });
    }
    for (const [client, spans] of ranges) {
      for (const { clock, len } of spans) {
        if (
          Array.from({ length: len }, (_, index) => clock + index).some(
            (offset) =>
              deleted(tombstones, client, offset) && !deleted(knownDeletions, client, offset),
          )
        )
          checks.unexpected.push({ kind: 'denied-deletion', client, clock, len });
      }
    }
  }
  return checks;
}
