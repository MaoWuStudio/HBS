// SPDX-License-Identifier: MPL-2.0
import { button, el, newId, request, showNotice, t, tool } from './view.mjs';

// The microphone belongs to the Host. The original stays available without a prediction grant.
export function replyDictation({ draft, context, cancelSuggestion, currentRevision }) {
  let capture, composing = false, inserting = false, access;
  const mic = tool('mic', t('语音听写', 'Dictate'), toggle);
  const field = el('div', null, 'reply-input');
  const mirror = button('', () => capture?.selected && accept(capture), 'reply-dictation');
  mirror.hidden = true;
  mirror.setAttribute('aria-live', 'polite');
  draft.replaceWith(field);
  field.append(draft, mirror);

  function valid(item) {
    const { thread, active } = context();
    return item === capture && active && !composing && !thread?.archived && thread?.sessionId === item.sessionId &&
      thread.id === item.objectId && draft.value === item.text && draft.selectionStart === item.start &&
      draft.selectionEnd === item.end && currentRevision() === item.revision;
  }
  function updateMic() {
    const phase = capture?.phase;
    mic.disabled = !!context().thread?.archived;
    mic.classList.toggle('recording', phase === 'recording');
    mic.title = phase === 'recording' ? t('结束并转文字', 'Finish dictation') :
      phase === 'starting' || phase === 'pending' ? t('取消听写', 'Cancel dictation') : t('语音听写', 'Dictate');
    mic.setAttribute('aria-label', mic.title);
  }
  function invoke(item, action) {
    return request('assistant-hub:dictate', { action, recordingId: item.id, sessionId: item.sessionId });
  }
  function reset() {
    if (!capture) return;
    const item = capture;
    capture = null;
    mirror.hidden = true;
    mirror.replaceChildren();
    updateMic();
    if (item.phase !== 'preview') void invoke(item, 'cancel').catch(() => {});
    if (item.review) void request('prediction:cancel', { predictionRequestId: item.review }).catch(() => {});
  }
  function refresh(grant) {
    if (capture && (!valid(capture) || (capture.reviewed || capture.review) && access !== grant)) reset();
    access = grant;
    updateMic();
  }
  function accept(item) {
    if (!valid(item)) return reset();
    const text = item.selected;
    reset();
    draft.focus({ preventScroll: true });
    inserting = true;
    try {
      if (!document.execCommand('insertText', false, text)) {
        draft.setRangeText(text, item.start, item.end, 'end');
        draft.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally { inserting = false; }
  }
  function render(item, text) {
    item.selected = text;
    const ghost = el('span', text);
    mirror.title = t('采纳到草稿 · Tab 或 →', 'Insert into draft · Tab or →') +
      (item.reviewed ? t('，Alt+[ 或 Alt+] 切换原文', ', Alt+[ or Alt+] to toggle original') : '');
    mirror.setAttribute('aria-label', mirror.title + ' · ' + text);
    mirror.replaceChildren(item.text.slice(0, item.start), ghost, item.text.slice(item.end));
    mirror.hidden = false;
    mirror.scrollTop = draft.scrollTop;
  }
  async function review(item) {
    if (!access) return;
    const scene = { objectId: item.objectId, instanceId: item.sessionId, inputTarget: 'reply', stateVersion: item.revision };
    const predictionRequestId = item.review = newId();
    try {
      const policy = await request('prediction:dictation-check', { scene });
      if (!policy?.enabled || !valid(item) || item.review !== predictionRequestId) return;
      const response = await request('prediction:dictation', { scene, text: item.original, predictionRequestId });
      if (!valid(item) || item.review !== predictionRequestId) return;
      if (response.status === 'reviewed' && response.text?.trim() && response.text !== item.original) {
        item.reviewed = response.text;
        render(item, item.reviewed);
      } else if (response.status === 'unavailable') {
        showNotice(t('整理不可用，已保留原始听写。', 'Review unavailable. Original retained.'));
      }
    } catch {
      if (valid(item)) showNotice(t('整理不可用，已保留原始听写。', 'Review unavailable. Original retained.'));
    } finally { item.review = undefined; }
  }
  async function toggle() {
    const { thread, active } = context();
    if (!thread || thread.archived || !active || composing) return;
    if (capture && capture.phase !== 'recording' && capture.phase !== 'preview') return reset();
    const start = capture?.phase !== 'recording';
    if (start) {
      reset();
      cancelSuggestion();
      capture = { id: newId(), sessionId: thread.sessionId, objectId: thread.id, revision: currentRevision(),
        text: draft.value, start: draft.selectionStart, end: draft.selectionEnd };
    }
    const item = capture;
    item.phase = start ? 'starting' : 'pending';
    updateMic();
    try {
      const text = await invoke(item, start ? 'start' : 'stop');
      if (item !== capture) return;
      if (!valid(item)) return reset();
      if (start) item.phase = 'recording';
      else {
        item.phase = 'preview';
        if (!text?.trim()) {
          reset();
          return showNotice(t('没有识别到文字。', 'No speech detected.'));
        }
        item.original = text;
        draft.focus({ preventScroll: true });
        render(item, text);
        void review(item);
      }
      updateMic();
    } catch (error) {
      if (capture !== item) return;
      reset();
      throw error;
    }
  }
  draft.addEventListener('compositionstart', () => { composing = true; reset(); });
  draft.addEventListener('compositionend', () => { composing = false; });
  draft.addEventListener('input', reset);
  draft.addEventListener('selectionchange', () => { if (capture && !valid(capture)) reset(); });
  field.addEventListener('keydown', event => {
    const item = capture;
    if (!item || event.defaultPrevented || composing || event.isComposing || event.keyCode === 229 ||
      document.querySelector('dialog[open],#menu:not([hidden])')) return;
    if (event.key === 'Escape') reset();
    else if (item.selected && event.target === draft && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
      if (!event.altKey && (event.key === 'ArrowRight' || event.key === 'Tab')) accept(item);
      else if (event.altKey && item.reviewed && ['[', ']'].includes(event.key)) {
        render(item, item.selected === item.original ? item.reviewed : item.original);
      } else return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  window.addEventListener('secretary-thread-switch', reset);
  window.addEventListener('pagehide', reset);
  document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); });
  return { mic, reset, refresh, occupied: () => !!capture || inserting };
}
