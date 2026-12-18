// SPDX-License-Identifier: MPL-2.0
import { roundedPicker } from './choices.mjs';
import { attachUi, button, el, hub, navigate, showError, t, tool } from './view.mjs';

const taskLabel = task => task === 'prediction' ? t('输入预测', 'Input prediction') : t('上下文压缩', 'Context compaction');
const taskNames = ['prediction', 'compaction'];
const sessionLabel = () => t('跟随会话模型', 'Use chat model');

function scopeFor(thread) {
  if (!thread) return { kind: 'default' };
  if (thread.kind === 'chief') return { kind: 'chief' };
  return { kind: thread.kind, id: thread.kind === 'topic' ? thread.sessionId : thread.id };
}

// Each request is bound to the captured role, even if the user changes conversations while saving.
export function mountConversationModels(editor, d, saver, options) {
  const host = el('section', null, 'conversation-models');
  const heading = el('div', null, 'conversation-model-heading');
  const content = el('div');
  const isDefault = !options.thread;
  const parentLabel = isDefault ? t('跟随全局', 'Use global') : t('跟随秘书默认', 'Use assistant default');
  const scope = scopeFor(options.thread);
  host.dataset.modelScope = scope.kind;
  const link = button(isDefault ? t('全局设置', 'Global settings') : t('秘书默认设置', 'Assistant defaults'),
    async () => {
      await saver.wait();
      if (!host.isConnected) return;
      if (isDefault) await navigate('auxiliary-routing');
      else options.openDefaults();
    }, 'inline-link-btn');
  heading.append(el('strong', isDefault ? t('秘书默认设置', 'Assistant defaults') : t('当前对话', 'Current conversation')), link);
  host.append(heading, content);
  editor.append(host);
  let view, disposed = false, generation = 0;
  const detach = [];
  const clear = () => { for (const fn of detach.splice(0)) fn(); };
  d.registerCleanup(() => { disposed = true; clear(); });
  const modelLabel = id => {
    if (id === 'session') {
      if (isDefault) return sessionLabel();
      id = options.chatModel();
    }
    return options.data().models?.find(item => item.id === id)?.name ?? t('待重新选择', 'Reselect');
  };
  function paint(focusTask) {
    if (disposed || !view) return;
    clear();
    const before = document.activeElement;
    const restore = focusTask && (host.contains(before) || before === document.body || before === editor);
    content.replaceChildren();
    for (const task of taskNames) {
      const state = view.rows[task];
      const label = taskLabel(task);
      const row = el('div', null, 'conversation-model-row');
      const copy = el('div');
      copy.append(el('span', label));
      const field = el('div', null, 'conversation-model-choice');
      const select = el('select');
      select.dataset.conversationTask = task;
      select.setAttribute('aria-label', label);
      const inherited = state.selection === 'parent';
      const session = state.selection === 'session';
      const catalog = options.data().models ?? [];
      const effective = state.effective === 'session' && !isDefault ? options.chatModel() : state.effective;
      const invalid = effective !== 'session' && (!catalog.some(item => item.id === effective)
        || state.localOnly && !view.localModels.includes(effective));
      const source = inherited ? parentLabel : session ? sessionLabel() : state.selection === 'inherit'
        ? t('默认辅助模型', 'Default auxiliary model') : catalog.find(item => item.id === effective)?.channel;
      const hint = invalid ? t('模型不可用', 'Model unavailable') : source;
      if (hint && hint !== modelLabel(state.effective)) {
        const small = el('small', hint);
        if (invalid) small.setAttribute('role', 'alert');
        else if (inherited || state.selection === 'inherit') {
          const sourceLink = button(hint, () => inherited ? link.click() : navigate('auxiliary-routing'));
          small.replaceChildren(sourceLink);
        }
        copy.append(small);
      }
      const follow = (id, text, target) => {
        const value = modelLabel(target);
        const option = new Option(text + (text === value ? '' : ' · ' + value), id);
        option.disabled = target === 'unavailable' && id !== state.selection;
        select.append(option);
      };
      follow('parent', parentLabel, state.parent);
      follow('session', sessionLabel(), 'session');
      follow('inherit', t('默认辅助模型', 'Default auxiliary model'), view.auxiliary);
      const groups = new Map();
      for (const item of catalog) {
        const channel = item.channel || t('模型', 'Model');
        if (!groups.has(channel)) {
          const group = el('optgroup');
          group.label = channel;
          groups.set(channel, group);
          select.append(group);
        }
        const option = new Option(item.name, item.id);
        option.disabled = state.localOnly && !view.localModels.includes(item.id);
        groups.get(channel).append(option);
      }
      if (![...select.options].some(item => item.value === state.selection)) {
        const missing = new Option(t('待重新选择', 'Reselect') + ' · ' + state.selection, state.selection);
        missing.disabled = true;
        select.append(missing);
      }
      select.value = state.selection;
      const applied = el('span', modelLabel(state.effective), 'conversation-model-applied');
      applied.setAttribute('aria-hidden', 'true');
      select.setAttribute('aria-description', [source, modelLabel(state.effective)].filter(Boolean).join(' · '));
      field.append(select, applied);
      const save = selection => {
        if (selection === state.selection || !host.isConnected) return;
        row.inert = true;
        void saver.enqueue(async () => {
          try {
            await load({ task, selection, previous: state.selection });
          } catch (error) {
            if (!disposed) await load().catch(() => paint(task));
            throw error;
          } finally { row.inert = false; }
        });
      };
      select.onchange = () => save(select.value);
      row.append(copy, field);
      if (!inherited) {
        const restore = tool('restoreModel', label + ' · ' + (isDefault ? t('恢复全局设置', 'Restore global settings')
          : t('恢复秘书默认', 'Restore assistant defaults')), () => save('parent'));
        row.append(restore);
      }
      content.append(row);
      if (!attachUi('controls', fn => detach.push(fn), ui => ui.enhanceSelect(select))) roundedPicker(select, label);
      if (restore && focusTask === task) (field.querySelector('.choice-trigger') ?? select).focus({ preventScroll: true });
    }
    options.preview?.(view, focusTask);
  }
  async function load(change) {
    const version = ++generation;
    const response = await hub('conversationModels', { ...scope, ...(change && { change }) });
    if (disposed || version !== generation) return;
    if (!response?.rows) { host.hidden = true; return; }
    view = response;
    paint(change?.task);
  }
  const refresh = () => load().catch(error => { if (!disposed && host.isConnected) showError(error); });
  d.heading.addEventListener('resume', refresh);
  const active = event => {
    if (event.source === parent && event.data?.channel === 'hbs:app-context' && event.data.context?.active && host.isConnected) {
      void saver.wait().then(refresh);
    }
  };
  window.addEventListener('message', active);
  d.registerCleanup(() => window.removeEventListener('message', active));
  void refresh();
  return { refresh, paint };
}
