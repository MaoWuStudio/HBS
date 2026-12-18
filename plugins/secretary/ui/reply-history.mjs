// SPDX-License-Identifier: MPL-2.0
import { button, el, locale, request, showNotice, t, tool } from './view.mjs';
import { dialog } from './forms.mjs';

export function replyScene({ thread, revision, rows }, anchorId = rows.at(-1)?.role === 'assistant' ? rows.at(-1).id : undefined) {
  return { objectId: thread.id, instanceId: thread.sessionId, inputTarget: 'reply', stateVersion: String(revision), anchorId };
}

export function readReplies(scene, change, before) {
  return request('prediction:history', { scene, change, query: before ? { before } : undefined });
}

// A historical suggestion is text. It cannot replay a receipt from another page or become an automatic send.
export async function openReplyHistory(scene, { current, insert, onDelete }) {
  const environment = await request('prediction:environment', { scene, fields: ['clock'] });
  if (!current()) return;
  if (!environment?.historyEnabled) return showNotice(t('当前回复未开启预测历史。', 'History is unavailable for this reply.'));
  const first = await readReplies(scene);
  if (!first || !current()) return;
  const form = dialog(t('预测历史', 'Reply history'));
  const host = form.heading.closest('dialog');
  const valid = () => form.heading.isConnected && host.open && current();
  const list = el('section', null, 'reply-history');
  const clock = environment.facts?.find(fact => fact.kind === 'clock');
  if (clock) list.append(el('small', t('本机时间 · ', 'Local time · ') + clock.value));
  const groups = el('div');
  list.append(groups);
  host.append(list);
  const changed = () => showNotice(t('当前对话已变化，请重新查看。', 'Chat changed. Open the history again.'));
  const close = () => { if (host.open) host.close(); };
  window.addEventListener('secretary-thread-switch', close);
  form.registerCleanup(() => window.removeEventListener('secretary-thread-switch', close));
  let busy = false;
  async function apply(change, after) {
    if (!valid()) return changed();
    if (busy) return;
    busy = true;
    try {
      const page = await readReplies(scene, change);
      if (!valid()) return changed();
      if (!page) throw new Error(t('本条预测已失效。', 'This suggestion has expired.'));
      after();
    } finally { busy = false; }
  }
  const empty = () => {
    if (!groups.childElementCount) groups.append(el('p', t('这条回复还没有预测历史。', 'No suggestions for this reply.')));
  };
  const deletion = (change, node, batchId) => {
    const remove = tool('trash', t('删除', 'Delete'), () => {
      const confirm = button(t('确认删除', 'Confirm deletion'), () => apply(change, () => {
        onDelete(batchId, change.id);
        const group = node.closest('article');
        node.remove();
        if (!group.querySelector('.reply-option')) group.remove();
        empty();
      }));
      const cancel = button(t('取消', 'Cancel'), () => { confirm.replaceWith(remove); cancel.remove(); remove.focus(); });
      remove.replaceWith(confirm, cancel);
      cancel.focus();
    });
    return remove;
  };
  function append(page) {
    for (const batch of page.batches) {
      const group = el('article');
      const header = el('div', null, 'reply-history-tools');
      const label = '#' + (groups.childElementCount + 1) + ' · ' + new Date(batch.createdAt).toLocaleString(locale()) +
        (batch.mode === 'completion' ? t(' · 续写', ' · Completion') : '');
      header.append(el('small', label), deletion({ action: 'delete_batch', id: batch.id }, group, batch.id));
      group.append(header);
      for (const candidate of batch.candidates) {
        const { id, text } = candidate;
        const entry = el('div', null, 'reply-option');
        const actions = el('div', null, 'reply-history-tools');
        let favorite = candidate.favorite;
        const star = tool('bookmark', t('收藏', 'Favorite'), () =>
          apply({ action: 'favorite', id, value: !favorite }, () => {
            favorite = !favorite;
            star.setAttribute('aria-pressed', String(favorite));
          }));
        star.setAttribute('aria-pressed', String(favorite));
        actions.append(button(t('插入草稿', 'Insert'), () => apply({ action: 'observe', id, event: 'accepted' }, () => {
          close();
          insert(text);
        })), star, tool('copy', t('复制', 'Copy'), async () => {
          if (!valid()) return changed();
          await request('assistant-hub:copy', { text });
          showNotice(t('已复制到剪贴板', 'Copied to clipboard'));
        }), deletion({ action: 'delete', id }, entry, batch.id));
        entry.append(el('p', text), actions);
        group.append(entry);
      }
      groups.append(group);
    }
    if (page.before) {
      const older = button(t('更早的预测', 'Earlier suggestions'), async () => {
        if (!valid()) return changed();
        older.disabled = true;
        try {
          const next = await readReplies(scene, undefined, page.before);
          if (!valid()) return changed();
          older.remove();
          append(next);
        } finally { older.disabled = false; }
      });
      groups.append(older);
    }
    empty();
  }
  append(first);
}
