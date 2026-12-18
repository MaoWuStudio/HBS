// SPDX-License-Identifier: MPL-2.0
import { attachUi, button, el, newId, request, showNotice, t, tool } from './view.mjs';
import { openReplyHistory, readReplies, replyScene } from './reply-history.mjs';
import { replyDictation } from './reply-dictation.mjs';

// This composer alone owns the editable draft. Contributions supply a direction, never a callback.
export function replySuggestions({ draft, context, presentMenu }) {
  const panel = el('section', null, 'reply-suggestions');
  panel.hidden = true;
  panel.setAttribute('aria-live', 'polite');
  const composer = draft.closest('#composer');
  composer.before(panel);
  const anchor = tool('spark', '', choose);
  anchor.id = 'predict-reply';
  anchor.hidden = true;
  let portable, disposeView;
  // Hide the presentation only. Losing activation (Alt+Tab, screenshot overlays)
  // does not change the owner of a pending prediction.
  function unmount() {
    disposeView?.();
    disposeView = undefined;
    panel.hidden = true;
    shownDraft = undefined;
    panel.replaceChildren();
  }
  let access, composing = false, pending, adopted, restoredFor, shownDraft;
  const parked = new Map();

  // A layout belongs to this work surface. An opaque candidate belongs only to
  // the exact role, conversation, history and draft revision that issued it.
  let picker, draftEpoch = 0, visible = true, items = [], loadedFor, layoutOwner, opening, listGeneration = 0;
  const dictation = replyDictation({ draft, context, cancelSuggestion: reset,
    currentRevision: () => JSON.stringify([context().revision, draftEpoch]) });
  const shortcuts = el('span', null, 'reply-shortcuts');
  function inputTarget() {
    const { thread, revision } = context();
    return thread && !thread.archived && {
      objectId: thread.sessionId || thread.id, inputTarget: 'reply',
      revision: JSON.stringify([thread.id, revision, draftEpoch]),
    };
  }
  const owner = () => {
    const { thread, active } = context();
    return picker && active && thread && !thread.archived && JSON.stringify([picker, thread.id, thread.sessionId]);
  };
  function resetCommands() {
    listGeneration++;
    loadedFor = layoutOwner = undefined;
    items = [];
    shortcuts.replaceChildren();
    if (opening || picker) void request('command-picker:invalidate').catch(() => {});
    opening = undefined;
  }
  async function reload() {
    const target = inputTarget(), key = owner();
    if (picker !== 'read' || !target || !key || opening) return;
    const generation = ++listGeneration;
    layoutOwner = key;
    loadedFor = undefined;
    try {
      const result = await request('command-picker:list', { target });
      if (generation !== listGeneration || key !== owner()) return;
      items = result.items;
      loadedFor = JSON.stringify(target);
      visible = items.some(item => item.source === 'host' && item.place === 'bar');
      const pinned = items.filter(item => item.source !== 'host' && item.place === 'bar');
      shortcuts.replaceChildren(...pinned.map(item => {
        const shortcut = button(item.label, () => openCommand(item));
        shortcut.title = item.label;
        return shortcut;
      }));
      refresh();
    } catch {
      if (generation !== listGeneration) return;
      items = [];
      shortcuts.replaceChildren();
    }
  }
  async function openCommand(item, layout = false) {
    const target = inputTarget(), scope = owner(), value = draft.value;
    if (!scope || !target || composing || opening || (item && !items.includes(item))) return;
    // Editing invalidates a handle, not the user's layout. Ask the Host to
    // present its authoritative menu on the click, without replaying a stale handle.
    const selected = loadedFor === JSON.stringify(target) ? item?.candidate : undefined;
    const start = draft.selectionStart, end = draft.selectionEnd;
    const token = opening = newId();
    listGeneration++;
    loadedFor = undefined;
    try {
      const answer = await request('command-picker:open', { target, ...(selected ? { candidate: selected } : {}), layout });
      if (!answer || token !== opening || scope !== owner() || composing || value !== draft.value ||
        start !== draft.selectionStart || end !== draft.selectionEnd || JSON.stringify(inputTarget()) !== JSON.stringify(target)) return;
      if (answer.kind === 'action' && answer.action === 'predict') return choose();
      if (answer.kind !== 'draft' || typeof answer.text !== 'string') return;
      draft.setRangeText(answer.text, start, end, 'end');
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      draft.focus();
    } catch {
      if (opening === token) showNotice(t('命令已变更，请重新选择。', 'Command unavailable. Choose again.'));
    } finally {
      if (opening === token) {
        opening = undefined;
        void reload();
      }
    }
  }
  function commands() {
    if (!owner()) return [];
    const pinned = [...shortcuts.children];
    let index = 0;
    const overflow = items.filter(item => {
      if (item.place === 'hidden') return false;
      if (item.source === 'host') return access && item.place !== 'bar';
      return item.place !== 'bar' || !pinned[index++]?.getClientRects().length;
    });
    return [
      ...overflow.map(item => [item.source === 'host' ? t('预测回复', 'Suggest a reply') : item.label, () => openCommand(item)]),
      [t('选择命令', 'Choose command'), () => openCommand()],
      [t('输入器布局', 'Composer layout'), () => openCommand(undefined, true)],
    ];
  }
  window.addEventListener('secretary-thread-switch', () => {
    draftEpoch++;
    composing = false;
    const session = context().thread?.sessionId;
    if (session && (pending || adopted || restoredFor)) parked.set(session, { pending, adopted, restoredFor });
    hide();
    adopted = restoredFor = undefined;
    resetCommands();
  });
  window.addEventListener('pagehide', resetCommands);
  draft.addEventListener('input', () => { draftEpoch++; });
  async function observe(item, event) {
    const id = item.saved?.[item.index]?.id;
    if (item.receiptId) await request('prediction:observe', { receiptId: item.receiptId, event });
    if (id && event !== 'expired' && event !== 'edited') {
      await readReplies(item.scene, { action: 'observe', id, event });
    }
  }
  function hide() {
    pending = null;
    unmount();
    anchor.removeAttribute('aria-busy');
  }
  function cancel(event = 'expired') {
    if (!pending) return;
    if (pending.receiptId || pending.saved) void observe(pending, event).catch(() => {});
    else void request('prediction:cancel', { predictionRequestId: pending.id }).catch(() => {});
    hide();
  }
  function reset() {
    cancel();
    if (adopted?.receiptId) void request('prediction:cancel', { predictionRequestId: adopted.id }).catch(() => {});
    adopted = null;
  }
  function forgetParked(sessionId) {
    const entry = parked.get(sessionId);
    parked.delete(sessionId);
    for (const item of [entry?.pending, entry?.adopted]) {
      if (item?.id) void request('prediction:cancel', { predictionRequestId: item.id }).catch(() => {});
    }
  }
  function retainThreads(threads) {
    const live = new Set(threads.filter(thread => !thread.archived).map(thread => thread.sessionId));
    for (const id of parked.keys()) if (!live.has(id)) forgetParked(id);
    if (pending && !live.has(pending.sessionId) || adopted && !live.has(adopted.sessionId)) reset();
  }
  function sceneFor(thread) {
    return { objectId: thread.id, instanceId: thread.sessionId, inputTarget: 'reply' };
  }
  function forgetMenu(confirm) {
    const { thread } = context();
    if (access !== 'read-write' || !thread || thread.archived) return [];
    const scene = sceneFor(thread);
    return [[t('清除此对话的预测学习记录', 'Clear reply learning for this chat'), () => confirm(
      t('清除与「' + thread.name + '」当前对话的预测学习记录？清除后无法恢复，聊天记录、草稿和用量统计会保留。',
        'Clear learned replies for this chat with ' + thread.name + '? This cannot be undone. Messages, drafts and usage statistics will remain.'),
      async () => {
        const current = context().thread;
        if (access !== 'read-write' || current?.sessionId !== scene.instanceId || current.id !== scene.objectId || current.archived) {
          throw new Error(t('对话已变更，请重新选择。', 'The chat has changed. Select it again.'));
        }
        reset();
        await request('prediction:reset-profile', { scene, profileScopeKey: 'im' });
        showNotice(t('已清除此对话的预测学习记录。', 'Learned replies cleared for this chat.'));
      }
    )]];
  }
  // The stream revision is global across Secretary threads. Compare the visible
  // exchange actually used by this request, not unrelated activity elsewhere.
  function exchangeStart(rows) {
    const start = rows.findLastIndex(row => row.role === 'user');
    return start < 0 ? Math.max(0, rows.length - 1) : start;
  }
  function exchange(rows) {
    return rows.slice(exchangeStart(rows)).map(({ id, role, text, at }) => ({ id, role, text, at }));
  }
  function sameExchange(item) {
    const { thread, rows } = context();
    if (thread?.sessionId !== item.sessionId || thread.id !== item.scene.objectId) return false;
    const start = exchangeStart(rows);
    return rows.length - start === item.exchange.length && item.exchange.every(({ id, role, text, at }, i) => {
      const row = rows[start + i];
      return row.id === id && row.role === role && row.text === text && row.at === at;
    });
  }
  function current(item) {
    const { thread } = context();
    return access && item === pending && !thread?.busy && !thread?.archived && sameExchange(item);
  }
  function projection(item) {
    if (!item?.candidates || item.loadingHistory || composing || !current(item) || !context().active || document.hidden) return;
    const choices = item.inserted ? [item.candidates[item.index].slice(item.inserted)] : item.candidates;
    const index = item.inserted ? 0 : item.index;
    if (portable?.matchPredictionDraft) {
      return portable.matchPredictionDraft(item.draftText, draft.value, choices, index, item.mode === 'completion' || !!item.inserted);
    }
    if (draft.value === item.draftText) return { suffix: choices[index], indices: choices.map((_, i) => i) };
  }
  function ready(item) {
    return !!projection(item) && draft.selectionStart === draft.value.length && draft.selectionEnd === draft.value.length;
  }
  function present(item) {
    const match = projection(item);
    if (!match) return unmount();
    render(item, match);
    if (item.id && !item.shown) {
      item.shown = true;
      void observe(item, 'shown').catch(() => {});
    }
  }
  function messageMenu(msg, target) {
    if (access !== 'read-write' || target.archived) return [];
    return [[t('预测历史', 'Reply history'), () => {
      const { thread, revision, rows } = context();
      if (!thread || thread.sessionId !== target.sessionId) return;
      const scene = pending?.scene.anchorId === msg.id && current(pending)
        ? pending.scene : replyScene({ thread, revision, rows }, msg.id);
      const epoch = draftEpoch, value = draft.value;
      const start = draft.selectionStart, end = draft.selectionEnd;
      if (pending && pending.scene.anchorId !== msg.id) cancel();
      return openReplyHistory(scene, {
        current() {
          const live = context();
          return access === 'read-write' && live.active && !live.thread?.archived && live.thread?.sessionId === thread.sessionId &&
            live.revision === revision && live.rows.some(row => row.id === msg.id && row.role === 'assistant') &&
            !composing && epoch === draftEpoch && draft.value === value;
        },
        onDelete(batchId, id) {
          if (pending?.batchId === batchId && (batchId === id || pending.saved?.some(row => row.id === id))) cancel();
        },
        insert(text) {
          reset();
          draft.setRangeText(text, start, end, 'end');
          draft.dispatchEvent(new Event('input', { bubbles: true }));
          draft.focus();
        },
      });
    }]];
  }
  async function restore(state) {
    const { thread } = state;
    const scene = replyScene(state);
    const key = JSON.stringify([thread.sessionId, scene.anchorId]);
    if (!scene.anchorId || restoredFor === key) return;
    restoredFor = key;
    if (draft.value || pending || adopted || composing || dictation.occupied()) return;
    const epoch = draftEpoch;
    const page = await readReplies(scene).catch(() => null);
    const latest = page?.batches.find(batch => batch.mode === 'next_turn');
    if (!latest?.restorable || !latest.candidates.length || epoch !== draftEpoch || pending || adopted || restoredFor !== key || dictation.occupied() ||
      draft.value || !context().active || context().rows.at(-1)?.id !== scene.anchorId) return;
    const index = Math.max(0, latest.candidates.findIndex(row => row.event === 'switched'));
    const item = { sessionId: thread.sessionId, draftText: '', mode: 'next_turn', scene, exchange: exchange(state.rows), index,
      candidates: latest.candidates.map(row => row.text), saved: latest.candidates, batchId: latest.id };
    pending = item;
    if (!current(item)) return hide();
    present(item);
  }
  function refresh(grant = access, commandsGrant = picker) {
    dictation.refresh(grant);
    if (picker && picker !== commandsGrant) resetCommands();
    picker = commandsGrant;
    if (access && access !== grant) {
      reset();
      for (const id of parked.keys()) forgetParked(id);
    }
    access = grant;
    if (!picker) visible = true;
    if (layoutOwner && layoutOwner !== owner()) resetCommands();
    if (owner() && !layoutOwner) void reload();
    const { thread, active } = context();
    anchor.hidden = !visible || !grant || !thread || !!thread.archived;
    anchor.disabled = !active || !!thread?.busy;
    anchor.title = t('预测回复', 'Suggest a reply');
    anchor.setAttribute('aria-label', anchor.title);
    if (active && thread && parked.has(thread.sessionId)) {
      ({ pending, adopted, restoredFor } = parked.get(thread.sessionId));
      parked.delete(thread.sessionId);
      if (pending && !pending.candidates) anchor.setAttribute('aria-busy', 'true');
    }
    if (!grant || thread?.archived || active && adopted && !sameExchange(adopted)) reset();
    else if (!active || document.hidden) unmount();
    else if (pending && !current(pending)) cancel();
    else if (pending) {
      if (panel.hidden || shownDraft !== draft.value) present(pending);
    } else if (grant === 'read-write' && thread && !thread.busy) void restore(context());
  }
  function choose() {
    if (composing) return;
    dictation.reset();
    if (pending && !pending.candidates) return cancel();
    const options = (context().contributions ?? []).flatMap(source =>
      (source.predictionDirections ?? []).map(item => [item.title + ' · ' + source.packageId,
        () => predict({ installationId: source.installationId, id: item.id })]));
    if (!options.length) return predict();
    presentMenu(anchor.hidden ? draft : anchor, [[t('根据当前对话', 'From this conversation'), () => predict()], ...options]);
  }
  async function predict(assistantDirection, excludeCandidates) {
    const { thread, revision, rows, active } = context();
    if (!access || !active || !thread || thread.busy || thread.archived || composing) return;
    draft.focus();
    if (draft.selectionStart !== draft.value.length || draft.selectionEnd !== draft.value.length) {
      return showNotice(t('把光标移到草稿末尾再续写。', 'Move the cursor to the end of the draft to continue.'));
    }
    reset();
    const draftText = draft.value;
    const mode = draftText.trim() ? 'completion' : 'next_turn';
    const scene = replyScene({ thread, revision, rows });
    const item = { id: newId(), sessionId: thread.sessionId, draftText, mode, scene, exchange: exchange(rows), assistantDirection, index: 0 };
    pending = item;
    restoredFor = JSON.stringify([thread.sessionId, scene.anchorId]);
    anchor.setAttribute('aria-busy', 'true');
    // Use only the latest visible exchange. No contact record, attachments, skills, credentials or private agent history.
    const recentTurns = item.exchange.filter(row => row.text?.trim()).map(({ id, role, text }) => ({ messageId: id, role, text }));
    try {
      const result = await request('prediction:suggest', { request: { predictionRequestId: item.id, mode, draftText,
        profileScopeKey: 'im', scene, recentTurns, assistantDirection, excludeCandidates } });
      if (pending !== item && parked.get(item.sessionId)?.pending !== item) return;
      if (result.predictionRequestId !== item.id || pending === item && !current(item)) {
        return pending === item ? cancel() : forgetParked(item.sessionId);
      }
      if (!result.candidates.length) {
        if (pending !== item) return forgetParked(item.sessionId);
        hide();
        return showNotice(t('当前没有合适的建议。', 'No suggestion for this conversation.'));
      }
      item.receiptId = result.receiptId;
      item.candidates = result.candidates;
      if (result.historyBatchId) {
        item.loadingHistory = true;
        const page = await readReplies(scene).catch(() => null);
        item.loadingHistory = false;
        item.batchId = result.historyBatchId;
        item.saved = page?.batches.find(batch => batch.id === item.batchId)?.candidates;
      }
      if (pending !== item) return;
      anchor.removeAttribute('aria-busy');
      present(item);
    } catch {
      if (parked.get(item.sessionId)?.pending === item) forgetParked(item.sessionId);
      if (pending !== item) return;
      cancel();
      showNotice(t('预测不可用，请检查预测开关、模型和用量限制。', 'Check prediction settings, model and usage limits.'));
    }
  }
  function render(item, match) {
    unmount();
    shownDraft = draft.value;
    const options = item.candidates;
    const index = match.indices.indexOf(item.inserted ? 0 : item.index), count = match.indices.length;
    if (portable) {
      const last = context().rows.find(row => row.id === item.scene.anchorId);
      panel.hidden = false;
      disposeView = portable.mountPrediction(draft, {
        mount: panel, floating: true, text: match.suffix,
        start: draft.value.length, end: draft.value.length, index, count,
        labels: {
          accept: t('采纳', 'Accept'), dismiss: t('忽略预测', 'Dismiss'), previous: t('上一条预测候选', 'Previous suggestion'),
          next: t('下一条预测候选', 'Next suggestion'), collapse: t('收起预览', 'Collapse preview'),
          resume: t('展开候选', 'Show suggestion'), return: t('回到续写处', 'Return to completion'),
          preview: item.draftText ? t('建议续写', 'Suggested continuation') : t('建议回复', 'Suggested reply'),
          more: t('更多操作', 'More'),
        },
        cycle, accept: () => accept(item), dismiss: () => { cancel('dismissed'); draft.focus(); },
        actions: {
          reroll: { label: t('换个思路', 'Try another suggestion'), run: () => {
            if (ready(item)) void predict(item.assistantDirection, options);
          } },
          history: access === 'read-write' && last && item.saved ? {
            label: t('预测历史', 'Reply history'), run: () => messageMenu(last, context().thread)[0]?.[1](),
          } : undefined,
          bookmark: access === 'read-write' && item.mode === 'completion' && !item.inserted && item.scene.anchorId && item.receiptId ? {
            label: t('收藏续写', 'Save completion'), run: async () => {
              if (!ready(item)) return;
              try {
                await readReplies(item.scene, { action: 'bookmark', receiptId: item.receiptId, index: item.index });
                if (ready(item)) showNotice(t('已收藏这条续写。', 'Completion saved.'));
              } catch (error) { if (current(item)) showNotice(error.message); }
            },
          } : undefined,
        },
      });
      return;
    }
    // Compatibility for hosts predating the portable prediction module.
    const mirror = el('div', null, 'reply-inline-fallback');
    mirror.setAttribute('aria-hidden', 'true');
    mirror.append(el('span', draft.value), document.createTextNode(match.suffix));
    draft.after(mirror);
    disposeView = () => mirror.remove();
    const text = button(t('采纳', 'Accept'), () => accept(item));
    text.setAttribute('aria-description', match.suffix);
    const close = tool('close', t('忽略 · Esc', 'Dismiss · Esc'), () => { cancel('dismissed'); draft.focus(); });
    panel.replaceChildren(text);
    if (count > 1) {
      panel.append(el('small', (index + 1) + ' / ' + count),
        tool('chevron', t('下一条', 'Next suggestion'), () => cycle(1)));
    }
    if (access === 'read-write' && item.mode === 'completion' && item.scene.anchorId && item.receiptId) {
      const favorite = tool('bookmark', t('收藏续写', 'Save completion'), async () => {
        if (!ready(item)) return;
        await readReplies(item.scene, { action: 'bookmark', receiptId: item.receiptId, index: item.index });
        if (!ready(item)) return;
        favorite.setAttribute('aria-pressed', 'true');
        showNotice(t('已收藏这条续写。', 'Completion saved.'));
      });
      panel.append(favorite);
    }
    panel.append(close);
    panel.hidden = false;
  }
  function cycle(step) {
    const item = pending;
    if (!item?.candidates || !ready(item) || item.inserted) return;
    const { indices } = projection(item);
    if (item.accepting || indices.length < 2) return;
    item.index = indices[(indices.indexOf(item.index) + step + indices.length) % indices.length];
    draft.focus();
    present(item);
    void observe(item, 'switched').catch(() => { if (pending === item) cancel(); });
  }
  async function accept(item, partial = false) {
    if (!ready(item) || item.accepting) return;
    const remaining = projection(item).suffix;
    const epoch = draftEpoch, before = draft.value;
    const chunk = partial ? /^\s*(?:[A-Za-z0-9_]+|[\u4e00-\u9fff]{1,4}|[^\sA-Za-z0-9_\u4e00-\u9fff]+)\s*/u.exec(remaining)?.[0] ?? remaining : remaining;
    const more = chunk.length < remaining.length;
    item.accepting = true;
    try { await observe(item, more ? 'partial' : 'accepted'); }
    catch { if (pending === item) cancel(); return; }
    finally { item.accepting = false; }
    if (!ready(item) || epoch !== draftEpoch || draft.value !== before) return;
    hide();
    draft.focus();
    draft.setRangeText(chunk, draft.value.length, draft.value.length, 'end');
    if (!more) adopted = { ...item, full: draft.value.trim() };
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    if (more) {
      item.originalDraft ??= item.draftText;
      item.inserted = item.candidates[item.index].length - remaining.length + chunk.length;
      item.draftText = draft.value;
      pending = item;
      present(item);
    }
  }
  function sending() {
    dictation.reset();
    cancel();
    const item = adopted;
    if (!item?.receiptId && !item?.saved) return;
    const text = draft.value.trim();
    return async sentRequestId => {
      if (adopted === item) adopted = null;
      const wasEdited = text !== item.full;
      if (wasEdited) await observe(item, 'edited').catch(() => {});
      if (item.receiptId && access === 'read-write' && text) {
        await request('prediction:record-feedback', { request: { receiptId: item.receiptId, sentRequestId, profileScopeKey: 'im',
          scene: item.scene, mode: item.mode, draftText: item.originalDraft ?? item.draftText, candidates: item.candidates, adoptedText: text, wasEdited } }).catch(() => {});
      }
      await observe(item, 'sent').catch(() => {});
    };
  }
  draft.addEventListener('compositionstart', () => { composing = true; unmount(); });
  draft.addEventListener('compositionend', () => { composing = false; refresh(); });
  draft.addEventListener('input', () => {
    if (!composing && !draft.value.trim() && adopted) reset();
  });
  document.addEventListener('visibilitychange', () => refresh());
  // A suggested reply or inserted template that looks like a command stays text.
  // Only a direct edit can arm the slash shortcut.
  let typedRequest;
  const predictPrefix = /^[/／](?:predict|预测)(?:\s|$)/iu;
  window.addEventListener('secretary-thread-switch', () => { typedRequest = undefined; });
  draft.addEventListener('input', event => {
    typedRequest = !dictation.occupied() && event.isTrusted && event.inputType === 'insertText' && predictPrefix.test(draft.value) ? draft.value : undefined;
  });
  function consumePrediction() {
    if (typedRequest !== draft.value || !predictPrefix.test(draft.value)) return false;
    const { thread, active } = context();
    if (!access || !active || !thread || thread.busy || thread.archived || composing) {
      showNotice(t('当前无法预测，请检查授权或稍后再试。', 'Prediction unavailable. Check access or try again later.'));
      return true;
    }
    draft.value = draft.value.replace(predictPrefix, '');
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    choose();
    return true;
  }
  draft.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && (event.repeat || composing || event.isComposing || event.keyCode === 229)) {
      if (event.repeat && !composing && !event.isComposing && event.keyCode !== 229) event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!event.defaultPrevented && event.key === 'Enter' && !event.shiftKey && consumePrediction()) {
      event.preventDefault(); event.stopImmediatePropagation();
      return;
    }
    if (!pending || event.isComposing || composing || event.keyCode === 229 || event.defaultPrevented ||
      document.querySelector('dialog[open],#menu:not([hidden])')) return;
    if (event.key === 'Escape' && (!panel.hidden || !pending.candidates)) cancel('dismissed');
    else if (!ready(pending)) return;
    else if (portable && pending.candidates && event.key === 'ArrowRight' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) void accept(pending, true);
    else if (pending.candidates && (event.key === 'Tab' || event.key === 'ArrowRight') && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) void accept(pending);
    else if (pending.candidates && event.altKey && (event.key === '[' || event.key === ']')) cycle(event.key === '[' ? -1 : 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.stopPropagation(); cancel('dismissed'); draft.focus(); }
  });
  window.addEventListener('secretary-host', ({ detail }) => {
    if (detail.channel === 'hbs:app-ready' && !portable) {
      attachUi('prediction', fn => window.addEventListener('pagehide', fn, { once: true }), api => {
        portable = api;
        if (pending) present(pending);
        return unmount;
      });
    }
    if (detail.channel !== 'hbs:workbench-changed' || detail.capability !== 'predictionV1' || detail.value?.type !== 'expired') return;
    if (!detail.value.receiptId) return;
    for (const [id, entry] of parked) {
      if (entry.pending?.receiptId === detail.value.receiptId || entry.adopted?.receiptId === detail.value.receiptId) forgetParked(id);
    }
    if (pending?.receiptId === detail.value.receiptId) hide();
    if (adopted?.receiptId === detail.value.receiptId) adopted = null;
  });
  window.addEventListener('pagehide', () => { reset(); for (const id of parked.keys()) forgetParked(id); });
  return { anchor, shortcuts, mic: dictation.mic, commands, consumePrediction, refresh, sending, reset, retainThreads, forgetMenu, messageMenu };
}
