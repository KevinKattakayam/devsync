import type { Page } from '@playwright/test';
import type { Editor, EditorEvents } from '@tiptap/core';
import type * as Y from 'yjs';

export const editorSelector = '[role="textbox"][aria-label="Document content"]';

export function observeRecoveryInput(page: Page) {
  return page.evaluateHandle((selector) => {
    type EditorElement = HTMLElement & { editor?: Editor };
    const events: object[] = [];
    const diagnostics: object[] = [];
    const observed = new Map<Editor, () => void>();
    const instanceIds = new WeakMap<Editor, number>();
    let instanceSequence = 0;
    let input: string | undefined;
    let bytesRecorded = 0;
    let truncated = false;
    let current: EditorElement | null = null;
    let editable = false;
    let currentInstance: Editor | undefined;

    function record(entry: object) {
      if (diagnostics.length >= 4096) {
        truncated = true;
        return;
      }
      diagnostics.push({ time: performance.timeOrigin + performance.now(), ...entry });
    }

    function refreshEditor() {
      const root = document.querySelector<EditorElement>(selector);
      const instance = root?.editor;
      const nextEditable = root?.isContentEditable ?? false;
      if (instance && !instanceIds.has(instance)) instanceIds.set(instance, ++instanceSequence);
      const instanceId = instance && instanceIds.get(instance);
      if (root !== current || editable !== nextEditable || instance !== currentInstance) {
        record({
          kind: 'editor-state',
          rootChanged: root !== current,
          instanceChanged: instance !== currentInstance,
          instanceId,
          attached: !!root,
          editable: nextEditable,
          focused: root?.contains(document.activeElement) ?? false,
        });
        if (root !== current || instance !== currentInstance) input = undefined;
        current = root;
        currentInstance = instance;
        editable = nextEditable;
      }
      if (!instance || observed.has(instance)) return;
      const doc: Y.Doc | undefined = instance.extensionManager.extensions.find(
        ({ name }) => name === 'collaboration',
      )?.options.document;
      const onTransaction = ({ transaction }: EditorEvents['transaction']) => {
        const remote = !!transaction.getMeta('y-sync$');
        const before = transaction.docChanged ? transaction.before.textContent : undefined;
        const after = transaction.docChanged ? transaction.doc.textContent : undefined;
        record({
          kind: 'prosemirror-transaction',
          instanceId,
          input,
          remote,
          steps: transaction.steps.map((step) => step.toJSON()),
          from: transaction.selection.from,
          to: transaction.selection.to,
          before,
          after,
        });
      };
      const onUpdate = (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, tx: Y.Transaction) => {
        record({ kind: 'yjs-update', local: tx.local, client: doc?.clientID, size: bytes.length });
        if (!tx.local) return;
        if (events.length >= 256 || bytes.length > 65536 || bytesRecorded + bytes.length > 262144) {
          truncated = true;
          return;
        }
        bytesRecorded += bytes.length;
        events.push({
          client: doc?.clientID,
          beforeState: Array.from(tx.beforeState),
          update: btoa(String.fromCharCode(...bytes)),
        });
      };
      const onDestroy = () => record({ kind: 'editor-destroyed', instanceId });
      instance.on('transaction', onTransaction);
      instance.on('destroy', onDestroy);
      doc?.on('update', onUpdate);
      observed.set(instance, () => {
        instance.off('transaction', onTransaction);
        instance.off('destroy', onDestroy);
        doc?.off('update', onUpdate);
      });
    }

    const eventTypes = [
      'focusin',
      'focusout',
      'keydown',
      'keyup',
      'beforeinput',
      'input',
      'compositionstart',
      'compositionupdate',
      'compositionend',
      'selectionchange',
    ];
    const onEvent = (event: Event) => {
      refreshEditor();
      const target = event.target;
      const inEditor = !!current && target instanceof Node && current.contains(target);
      const selection = current?.editor?.state.selection;
      const data =
        event instanceof InputEvent || event instanceof CompositionEvent ? event.data : undefined;
      record({
        kind: event.type,
        target: target instanceof Element ? target.tagName : undefined,
        inEditor,
        focused: current?.contains(document.activeElement) ?? false,
        editable,
        trusted: event.isTrusted,
        key: event instanceof KeyboardEvent ? event.key : undefined,
        inputType: event instanceof InputEvent ? event.inputType : undefined,
        data,
        from: selection?.from,
        to: selection?.to,
      });
      if (event.type === 'beforeinput' && inEditor && event.isTrusted && typeof data === 'string') {
        input = data;
        if (events.length < 256)
          events.push({
            input,
            inputType: (event as InputEvent).inputType,
            from: selection?.from,
            to: selection?.to,
          });
        else truncated = true;
      }
    };
    for (const type of eventTypes) document.addEventListener(type, onEvent, true);
    const mutations = new MutationObserver(refreshEditor);
    mutations.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['contenteditable', 'aria-readonly'],
    });
    refreshEditor();
    return {
      finish() {
        mutations.disconnect();
        for (const type of eventTypes) document.removeEventListener(type, onEvent, true);
        for (const stop of observed.values()) stop();
        return { events, diagnostics, truncated };
      },
    };
  }, editorSelector);
}
