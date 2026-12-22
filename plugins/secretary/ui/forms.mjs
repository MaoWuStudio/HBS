// SPDX-License-Identifier: MPL-2.0
import { renderRichMarkdown } from './secretary-markdown.mjs';
import { roundedPicker, capabilityChecks } from './choices.mjs';
import { githubRoute, planFields } from './routine-plan.mjs';
import { openLearning } from './learning.mjs';
import { contextPage } from './context.mjs';
import { openMemory } from './memory.mjs';
import { mountConversationModels } from './conversation-models.mjs';
import { timeZoneField } from './time-zone.mjs';
import { mountDocumentModal } from './doc-modal.mjs';
import { newId, button, el, hub, icon, navigate, request, t, locale, tool, showError, showNotice, connectionsAccess, attachUi, supportsUiService } from './view.mjs';

const editor = document.querySelector('#editor');
const emailFormDrafts = new Map();
let contacts, recent, snapshot, refresh, openThread, authorExtension, openBrowserUrl, openIdentity, openBrowserPane, followUp, openExternalUrl, showMailCodeAssist;
export function bindForms(data, reload, select, author, browseUrl, identity, showBrowser, followUpActions, threads, openActivity, externalUrl, mailAssist) {
  contacts = threads;
  recent = openActivity;
  snapshot = data;
  refresh = reload;
  openThread = select;
  authorExtension = author;
  openBrowserUrl = browseUrl;
  openIdentity = identity;
  openBrowserPane = showBrowser;
  followUp = followUpActions;
  openExternalUrl = externalUrl;
  showMailCodeAssist = mailAssist;
  if (editor.open && editor.querySelector('[data-dream]')) paintDream();
}

export function openEmailAccountDraft(accountId, isNew = false) {
  editEmailAccount({ id: accountId, isNew, focusPassword: true });
}

export function clearEmailAccountDraft(accountId) {
  if (accountId) emailFormDrafts.delete(accountId);
}

const stack = [];
let drawerTab = 'accounts';
let roleRenderSeq = 0;
let activeFlushes = [];
let activeCleanups = [];

function runCleanups() {
  const list = activeCleanups;
  activeCleanups = [];
  for (const fn of list) {
    try { fn(); } catch { /* ignore cleanup failure */ }
  }
}

async function flushCurrent() {
  const flushes = activeFlushes;
  activeFlushes = [];
  if (flushes.length) {
    await Promise.allSettled(flushes.map(fn => Promise.resolve().then(fn)));
  }
  runCleanups();
}

export const clearDirty = () => {};
function discardEdits() {
  const heading = editor.querySelector('.form-head');
  if (!heading?.hasEdits?.()) return true;
  let warning = editor.querySelector('.discard-edits');
  if (!warning) {
    warning = el('div', null, 'discard-edits');
    warning.append(el('span', t('尚未保存更改。', 'You have unsaved changes.')),
      button(t('继续编辑', 'Keep editing'), () => { warning.remove(); heading.querySelector('button')?.focus(); }, 'secondary-action'),
      button(t('放弃更改', 'Discard changes'), back, 'danger-btn'));
    heading.after(warning);
  }
  warning.querySelector('button').focus();
  return false;
}
export function closeEditor() {
  if (!discardEdits()) return;
  if (!activeFlushes.length) {
    runCleanups();
    editor.close();
    return;
  }
  void flushCurrent().finally(() => {
    editor.close();
  });
}

async function back() {
  await flushCurrent();
  const page = stack.pop();
  if (!page) {
    editor.close();
    return;
  }
  editor.replaceChildren(...page.nodes);
  editor.className = page.style;
  activeFlushes = page.flushes ?? [];
  activeCleanups = page.cleanups ?? [];
  page.focus?.focus();
  editor.querySelector('.form-head')?.dispatchEvent(new Event('resume'));
}

editor.addEventListener('cancel', event => {
  event.preventDefault();
  if (editor.querySelector('.form-head')?.backOnCancel && stack.length) {
    if (discardEdits()) void back();
    return;
  }
  closeEditor();
});
editor.addEventListener('click', event => {
  if (event.target !== editor) return;
  const box = editor.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
    closeEditor();
  }
});
editor.addEventListener('close', () => {
  if (!editor.open) {
    runCleanups();
    for (const page of stack) {
      for (const fn of page.cleanups ?? []) {
        try { fn(); } catch { /* ignore */ }
      }
    }
    stack.length = 0;
    activeFlushes = [];
  }
});

function dialog(title, mode = false) {
  if (!editor.open || mode === true) {
    runCleanups();
    stack.length = 0;
    activeFlushes = [];
  } else if (mode === 'replace' || mode === 'refresh') {
    runCleanups();
    activeFlushes = [];
  } else {
    stack.push({
      nodes: [...editor.childNodes],
      focus: document.activeElement,
      style: editor.className,
      flushes: activeFlushes,
      cleanups: activeCleanups,
    });
    activeFlushes = [];
    activeCleanups = [];
  }
  editor.className = mode === true || mode === 'replace' || stack.some(page => page.style === 'drawer') ? 'drawer' : 'form-modal';
  const heading = el('header', null, 'form-head');
  if (stack.length) heading.append(tool('back', t('返回', 'Back'), () => { if (discardEdits()) void back(); }));
  heading.append(el('h2', title));
  const saveStatus = el('span', '', 'save-status-pill');
  saveStatus.dataset.saveStatus = '';
  heading.append(saveStatus);
  heading.append(tool('close', t('关闭', 'Close'), closeEditor));
  editor.replaceChildren(heading);
  if (!editor.open) editor.showModal();

  let statusFadeTimer;
  const setSaveState = state => {
    clearTimeout(statusFadeTimer);
    if (state === 'saving') {
      saveStatus.textContent = t('保存中…', 'Saving…');
      saveStatus.dataset.state = 'saving';
      saveStatus.dataset.visible = 'true';
    } else if (state === 'saved') {
      saveStatus.textContent = t('已保存', 'Saved');
      saveStatus.dataset.state = 'saved';
      saveStatus.dataset.visible = 'true';
      statusFadeTimer = setTimeout(() => {
        delete saveStatus.dataset.visible;
      }, 1800);
    } else if (state === 'error') {
      saveStatus.textContent = t('保存失败', 'Save failed');
      saveStatus.dataset.state = 'error';
      saveStatus.dataset.visible = 'true';
    } else {
      delete saveStatus.dataset.visible;
      saveStatus.textContent = '';
    }
  };
  const registerFlush = fn => { if (typeof fn === 'function') activeFlushes.push(fn); };
  const registerCleanup = fn => { if (typeof fn === 'function') activeCleanups.push(fn); };
  registerCleanup(() => clearTimeout(statusFadeTimer));

  const finish = (...buttons) => {
    const footer = el('footer');
    for (const item of buttons) {
      if (item.classList.contains('primary') || item.classList.contains('danger-btn') || item.classList.contains('footer-action')) {
        footer.append(item);
      } else {
        item.classList.add('secondary-action');
        editor.append(item);
      }
    }
    if (footer.childElementCount) editor.append(footer);
  };
  const field = (label, value = '', kind = 'text', choices, calendarOptions) => {
    const wrap = el(choices ? 'div' : 'label', label, choices ? 'choice-field' : undefined);
    const control = el(choices ? 'select' : kind === 'textarea' ? 'textarea' : 'input');
    if (choices) {
      for (const [key, name] of choices) {
        const opt = el('option', name);
        opt.value = key;
        control.append(opt);
      }
    } else if (kind !== 'textarea') {
      control.type = kind;
    }
    if (kind === 'checkbox') control.checked = Boolean(value);
    else control.value = value ?? '';
    wrap.append(control);
    editor.append(wrap);
    if (choices) {
      control.setAttribute('aria-label', label);
      if (!attachUi('controls', registerCleanup, ui => ui.enhanceSelect(control))) roundedPicker(control, label);
    } else if (kind === 'time' || kind === 'datetime-local' || kind === 'date') {
      attachUi('calendar', registerCleanup, ui => ui.enhanceDateField(control, calendarOptions));
    }
    return control;
  };
  const save = (action, afterSave) => button(t('保存', 'Save'), async () => {
    await action();
    await refresh();
    if (afterSave) afterSave();
    else if (editor.className === 'drawer' && stack.length) openHubSettings(drawerTab);
    else editor.close();
  }, 'primary');
  return {
    heading,
    back,
    saveStatus,
    setSaveState,
    registerFlush,
    registerCleanup,
    field,
    finish,
    save,
  };
}

export function openDocumentModal(options = {}) {
  const d = dialog(options.title ?? t('文档预览', 'Document'), options.mode ?? false);
  return mountDocumentModal(editor, d, {
    onOpenLink: (url, preferBuiltin) => (
      preferBuiltin && openBrowserUrl
        ? openBrowserUrl(url)
        : request('assistant-hub:link', { url })
    ),
    ...options,
  });
}

function attachRichExpandButton(control, title, onUpdated) {
  const labelWrap = control.parentElement;
  if (!labelWrap) return;
  const labelText = labelWrap.firstChild?.nodeType === Node.TEXT_NODE ? labelWrap.firstChild.textContent : '';
  const row = el('span', null, 'field-label-row');
  row.append(el('span', labelText));
  const expand = button('', () => {
    openDocumentModal({
      title,
      value: control.value,
      editable: true,
      onSave: async nextValue => {
        control.value = nextValue;
        await onUpdated(nextValue);
      },
    });
  }, 'inline-link-btn');
  expand.append(icon('expand', 12), el('span', t('富文本检视', 'Expand')));
  row.append(expand);
  if (labelWrap.firstChild?.nodeType === Node.TEXT_NODE) labelWrap.firstChild.replaceWith(row);
  else labelWrap.prepend(row);
}

function confirmAction(title, action, afterConfirm) {
  const d = dialog(title);
  d.heading.classList.add('confirm-heading');
  d.finish(button(t('确认', 'Confirm'), async () => {
    await action();
    await refresh?.();
    if (afterConfirm) afterConfirm();
    else editor.close();
  }, 'primary'));
}

const MEMORY_TOPICS = () => [
  ['about', t('关于我', 'About me')],
  ['preferences', t('偏好', 'Preferences')],
  ['people', t('人物', 'People')],
  ['routines', t('惯例', 'Routines')],
];
function memoryTopicLabel(topic) {
  const hit = MEMORY_TOPICS().find(([key]) => key === topic);
  return hit ? hit[1] : (topic || t('关于我', 'About me'));
}

function editMemory(entry) {
  const isNew = !entry?.id;
  const id = entry?.id ?? newId();
  let version = entry?.version ?? 0;
  const persist = async (topic, text) => {
    if (isNew) return hub('saveMemory', { id, topic, text, expectedVersion:0, ...(entry?.source && { source:entry.source }) });
    const result = await hub('memory', { action:'save', collection:entry.collection, entry:{ id,topic,text,expectedVersion:version } });
    version = result.saved.version;
  };
  let currentTopic = entry?.topic ?? 'about';
  let currentText = entry?.text ?? '';

  const topicWrap = el('div', t('主题', 'Topic'), 'choice-field');
  const topicSelect = el('select');
  for (const [key, label] of MEMORY_TOPICS()) {
    const opt = el('option', label);
    opt.value = key;
    topicSelect.append(opt);
  }
  topicSelect.value = currentTopic;
  topicWrap.append(topicSelect);
  topicSelect.setAttribute('aria-label', t('主题', 'Topic'));

  const modal = openDocumentModal({
    title: isNew ? t('添加个人记忆', 'Add personal memory') : t('个人记忆', 'Personal memory'),
    badge: isNew ? undefined : memoryTopicLabel(currentTopic),
    value: currentText,
    placeholder: t('记录值得长期记住的事实、偏好或约定…', 'Record durable facts, preferences, or routines…'),
    editable: true,
    startInEdit: isNew,
    createMode: isNew,
    topControls: [topicWrap],
    onSave: async nextText => {
      currentText = nextText;
      await persist(topicSelect.value, nextText);
      const existing = snapshot?.memory?.find(item => item.id === id);
      if (existing) {
        existing.topic = topicSelect.value;
        existing.text = nextText;
      }
      void refresh?.();
    },
    afterCreate: async () => {
      await refresh?.();
      if (stack.length) openHubSettings('memory');
      else editor.close();
    },
    ...(isNew ? {} : {
      onDelete: () => confirmAction(
        t('移出当前记忆库？聊天原文和独立副本保留。', 'Remove from memory? Original messages and independent copies remain.'),
        () => hub('memory', { action:'remove', collection:entry.collection, id, expectedVersion:version }),
        () => {
          if (stack.length) openHubSettings('memory');
          else editor.close();
        }
      ),
    }),
  });

  if (!attachUi('controls', modal.registerCleanup, ui => ui.enhanceSelect(topicSelect))) roundedPicker(topicSelect, t('主题', 'Topic'));
  topicSelect.onchange = async () => {
    currentTopic = topicSelect.value;
    const badge = editor.querySelector('.doc-badge');
    if (badge) badge.textContent = memoryTopicLabel(currentTopic);
    if (!isNew) {
      try {
        await persist(currentTopic, modal.getValue());
        const existing = snapshot?.memory?.find(item => item.id === id);
        if (existing) existing.topic = currentTopic;
        void refresh?.();
      } catch (error) {
        showError(error);
      }
    }
  };
}

function withSaved(options = [], saved) {
  return saved && !options.some(x => x.id === saved) ? [...options, { id: saved, name: saved }] : options;
}

function workspaceFieldConfig(forChief, savedPath) {
  const workspaces = snapshot.workspaces ?? [];
  const builtin = workspaces.find(w => w.isBuiltinDefault);
  const extras = workspaces.filter(w => !w.isBuiltinDefault);
  const saved = typeof savedPath === 'string' ? savedPath.trim() : '';
  if (forChief) {
    const isBuiltin = !saved || (builtin && saved === builtin.path);
    const options = [
      ['', builtin ? t('内置默认工作区', 'Built-in workspace') + '（' + builtin.name + '）' : t('内置默认工作区', 'Built-in workspace')],
      ...extras.map(w => [w.path, w.name + ' · ' + w.path]),
      ...(!isBuiltin && !extras.some(w => w.path === saved) ? [[saved, saved]] : []),
    ];
    return { value: isBuiltin ? '' : saved, options };
  }
  const options = [
    ['', t('跟随主秘书默认工作区', 'Follow assistant default')],
    ...workspaces.map(w => [w.path, w.isBuiltinDefault ? t('内置默认 · ', 'Default · ') + w.name : w.name + ' · ' + w.path]),
    ...(saved && !workspaces.some(w => w.path === saved) ? [[saved, saved]] : []),
  ];
  return { value: saved, options };
}

function mountModelAndTierFields(d, { forChief, roleId = 'new', savedModel, savedTier, onChange }) {
  const defaultModelName = snapshot.models?.find(x => x.id === snapshot.defaultModel)?.name ?? snapshot.defaultModel ?? t('应用默认', 'App default');
  const modelDefaultLabel = forChief
    ? t('跟随应用默认对话模型', 'App default chat model')
    : t('跟随秘书默认模型', 'Assistant default') + '（' + defaultModelName + '）';
  const hostPicker = supportsUiService('model-picker');
  const label = forChief ? t('默认模型', 'Default model') : t('模型', 'Model');
  const model = hostPicker ? el('select') : d.field(label, '', 'text', [['', modelDefaultLabel]]);
  if (hostPicker) model.append(new Option(modelDefaultLabel, ''));
  const groups = new Map();
  for (const item of withSaved(snapshot.models, savedModel)) {
    const channel = item.channel ?? t('已保存', 'Saved');
    if (!groups.has(channel)) {
      const group = el('optgroup');
      group.label = channel;
      groups.set(channel, group);
      model.append(group);
    }
    groups.get(channel).append(new Option(item.name, item.id));
  }
  model.value = savedModel ?? '';
  if (hostPicker) {
    const wrap = el('div', label, 'choice-field');
    const scope = { purpose: 'assistant', objectId: roleId, roleId: forChief ? 'chief' : roleId,
      inputTarget: 'assistant-model', stateVersion: newId() };
    const trigger = button('', async () => {
      const choice = await request('model-picker:open', { selected: model.value, query: { scope } });
      if (!choice || !wrap.isConnected || !editor.open || typeof choice.assistantModel !== 'string') return;
      if (choice.assistantModel && ![...model.options].some(item => item.value === choice.assistantModel)) {
        showNotice(t('模型目录已变化，请重新打开角色设置。', 'Models changed. Reopen role settings.'));
        return;
      }
      model.value = choice.assistantModel;
      sync();
      model.dispatchEvent(new Event('change'));
    }, 'choice-trigger');
    const sync = () => {
      const picked = model.selectedOptions[0];
      const unavailable = model.value && !snapshot.models?.some(item => item.id === model.value);
      const title = unavailable ? t('待重新选择', 'Reselect') + ' · ' + model.value : picked?.text ?? modelDefaultLabel;
      trigger.replaceChildren(el('span', title), icon('down', 16));
      trigger.setAttribute('aria-label', label + ' · ' + title);
    };
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.dataset.modelPicker = '';
    sync();
    wrap.append(trigger);
    editor.append(wrap);
  }
  const allTiers = ['off', 'low', 'mid', 'high', 'xhigh', 'max'];
  const tierChoices = forChief
    ? allTiers.map(v => [v, v])
    : [['', t('跟随秘书默认档位', 'Assistant default')], ...allTiers.map(v => [v, v])];
  const tier = d.field(forChief ? t('默认推理档位', 'Default thinking tier') : t('推理档位', 'Thinking tier'), savedTier ?? (forChief ? 'off' : ''), 'text', tierChoices);
  function updateTiers() {
    const targetModelId = model.value || (forChief ? snapshot.appDefaultModel : snapshot.defaultModel);
    const selection = (snapshot.models ?? []).find(item => item.id === targetModelId);
    for (const option of tier.options) {
      option.disabled = !!option.value && (selection ? !selection.supportedTiers.includes(option.value) : option.value === 'max');
      option.hidden = option.disabled;
    }
    if (tier.selectedOptions[0]?.disabled) {
      tier.value = forChief ? (selection?.supportedTiers?.[0] ?? 'low') : '';
    }
  }
  updateTiers();
  model.onchange = () => {
    const priorTier = tier.value;
    updateTiers();
    if (tier.value !== priorTier) tier.dispatchEvent(new Event('change'));
    else onChange?.({ model: model.value, tier: tier.value });
  };
  tier.onchange = () => {
    onChange?.({ model: model.value, tier: tier.value });
  };
  return { model, tier };
}

function toolChecks(container, choices, saved, options = {}) {
  const groups = choices.toolGroups ?? [{ name: t('工具', 'Tools'), tools: (choices.tools ?? []).map(id => ({ id, name: id })) }];
  return capabilityChecks(container, groups, saved, options);
}

function mcpChecks(container, choices, saved, options = {}) {
  const servers = choices.mcpServers ?? [];
  return capabilityChecks(container, [{
    name: t('外部 MCP 服务', 'External MCP servers'),
    description: t('为当前角色按需挂载已安装的外部 MCP 工具服务。', 'Mount installed external MCP servers for this role.'),
    tools: servers,
  }], saved, { defaultOpen: servers.length > 0, ...options });
}

function categorizedSkillGroups(choices) {
  const list = choices.skills ?? [];
  return [
    {
      name: t('办公与文档', 'Office & documents'),
      description: t('制作与核验 Word、Excel、PowerPoint 与 PDF 文档。', 'Create and inspect Word, Excel, PowerPoint, and PDF files.'),
      tools: list.filter(s => s.category === 'office'),
    },
    {
      name: t('文本与写作', 'Writing & editing'),
      description: t('润色、校对、解释与结构化排版。', 'Refine, proofread, explain, and format text.'),
      tools: list.filter(s => s.category === 'writing'),
    },
    {
      name: t('自定义扩展技能', 'Custom skills'),
      description: t('工作台已安装或自建的扩展技能（配套说明书随工具自动挂载）。', 'Installed or user-created skills (tool manuals mount automatically).'),
      tools: list.filter(s => s.category !== 'office' && s.category !== 'writing'),
    },
  ].filter(group => group.tools.length > 0);
}

function buildSpecialistPayload(entry, patch = {}) {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    ...(entry.systemPrompt !== undefined ? { systemPrompt: entry.systemPrompt } : {}),
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    preferredThinkingTier: entry.preferredThinkingTier ?? null,
    ...(entry.voice !== undefined ? { voice: entry.voice } : {}),
    ...(entry.approvalMode !== undefined ? { approvalMode: entry.approvalMode } : {}),
    ...(entry.defaultWorkspacePath !== undefined ? { defaultWorkspacePath: entry.defaultWorkspacePath } : {}),
    ...(entry.allowedTools !== undefined ? { allowedTools: [...entry.allowedTools] } : {}),
    ...(entry.enabledSkills !== undefined ? { enabledSkills: [...entry.enabledSkills] } : {}),
    ...(entry.mcpServers !== undefined ? { mcpServers: [...entry.mcpServers] } : {}),
    ...patch,
  };
}

function buildTopicPayload(targetThread, patch = {}) {
  const cfg = targetThread.config ?? {};
  return {
    sessionId: targetThread.sessionId,
    ...(cfg.model !== undefined ? { model: cfg.model } : {}),
    ...(cfg.preferredThinkingTier !== undefined ? { preferredThinkingTier: cfg.preferredThinkingTier } : {}),
    ...(cfg.voice !== undefined ? { voice: cfg.voice } : {}),
    ...(cfg.approvalMode !== undefined ? { approvalMode: cfg.approvalMode } : {}),
    ...(cfg.defaultWorkspacePath !== undefined ? { defaultWorkspacePath: cfg.defaultWorkspacePath } : {}),
    ...(cfg.allowedTools !== undefined ? { allowedTools: [...cfg.allowedTools] } : {}),
    ...(cfg.enabledSkills !== undefined ? { enabledSkills: [...cfg.enabledSkills] } : {}),
    ...(cfg.mcpServers !== undefined ? { mcpServers: [...cfg.mcpServers] } : {}),
    ...patch,
  };
}

function createAutoSaver(d) {
  let chain = Promise.resolve();
  const timers = new Set();
  d.registerCleanup(() => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  function enqueue(work) {
    d.setSaveState('saving');
    chain = chain.then(async () => {
      try {
        await work();
        d.setSaveState('saved');
      } catch (error) {
        d.setSaveState('error');
        showError(error);
      }
    });
    return chain;
  }
  function bindText(control, initialValue, onCommit) {
    let lastSent = initialValue ?? '';
    let composing = false;
    let timer;
    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timers.delete(timer);
        timer = undefined;
      }
      const nextVal = control.value;
      if (nextVal === lastSent) return chain;
      lastSent = nextVal;
      return enqueue(() => onCommit(nextVal));
    };
    control.addEventListener('compositionstart', () => { composing = true; });
    control.addEventListener('compositionend', () => {
      composing = false;
      if (timer) { clearTimeout(timer); timers.delete(timer); }
      timer = setTimeout(() => { void flush(); }, 450);
      timers.add(timer);
    });
    control.addEventListener('input', event => {
      if (composing || event.isComposing) return;
      if (timer) { clearTimeout(timer); timers.delete(timer); }
      timer = setTimeout(() => { void flush(); }, 450);
      timers.add(timer);
    });
    control.addEventListener('change', () => { void flush(); });
    control.addEventListener('blur', () => { void flush(); });
    d.registerFlush(flush);
    return { setSynced: val => { lastSent = val ?? ''; } };
  }
  return { enqueue, bindText, wait: () => chain };
}

function approvalChoices(includeFollow) {
  return [
    ...(includeFollow ? [['', t('跟随主秘书审批策略', 'Follow chief policy')]] : []),
    ['autonomous', t('高自主（仅桌面控制访问鸿宝书窗口时询问）', 'Autonomous (ask only for desktop access to HBS windows)')],
    ['approve_for_me', t('替我批准（独立审查会话自动把关）', 'Approve for me (guardian review)')],
    ['strict', t('严格（每次操作询问）', 'Strict (ask every time)')],
  ];
}

function mountActivityFields(d, p, saveChief) {
  const idle = p.activityIdleMinutes;
  const presets = [5, 30, 60];
  const selection = idle == null ? 'auto' : presets.includes(idle) ? String(idle) : 'custom';
  const mode = d.field(t('主聊活跃时长', 'Chat activity duration'), selection, 'text', [
    ['auto', t('跟随渠道', 'Follow channel')],
    ...presets.map(n => [String(n), n + t(' 分钟', ' min')]),
    ['custom', t('自定义时长', 'Custom duration')],
  ]);
  const number = (key, label, value, min = 0) => {
    const field = d.field(label, String(value), 'number');
    field.min = String(min);
    field.dataset.contextSetting = key;
    field.onchange = () => {
      const next = Number(field.value);
      if (!field.value || !Number.isSafeInteger(next) || next < min) {
        field.value = String(value);
        return;
      }
      value = next;
      void saveChief({ [key]: next });
    };
    return field;
  };
  const custom = number('activityIdleMinutes', t('自定义活跃时长（分钟）', 'Custom duration (minutes)'), idle ?? p.activityDefaultMinutes, 1);
  const fallback = number('activityDefaultMinutes', t('未知渠道活跃时长（分钟）', 'Fallback duration (minutes)'), p.activityDefaultMinutes, 1);
  const show = () => {
    custom.parentElement.hidden = mode.value !== 'custom';
    fallback.parentElement.hidden = mode.value !== 'auto';
  };
  show();
  mode.onchange = () => {
    show();
    if (mode.value === 'custom') custom.focus();
    else void saveChief({ activityIdleMinutes: mode.value === 'auto' ? null : Number(mode.value) });
  };
  number('recentActivityCount', t('冷启动活动索引数', 'Recent activities after cooldown'), p.recentActivityCount);
  number('recentMessageCount', t('冷启动消息数', 'Recent messages after cooldown'), p.recentMessageCount);
  number('historyTokenBudget', t('历史 Token 预算', 'History token budget'), p.historyTokenBudget);
}

export function openContext(thread, initial) {
  const target = thread ?? contacts.find(x => x.kind === 'chief');
  if (!target?.sessionId) return;
  const role = target.kind === 'chief' ? 'chief' : target.kind === 'specialist' ? 'specialist:' + target.id : target.sessionId;
  return contextPage({dialog,thread:target,snapshot,task:routineDetails,recent,followEvent:id=>followUp.event(id),
    memory:() => openMemory(dialog,refresh,role), learning:() => openLearning(dialog,refresh,snapshot,role)},initial);
}

function roleModels(d, saver, thread, model) {
  const fields = mountConversationModels(editor, d, saver, {
    thread, data: () => snapshot,
    chatModel: () => model.value || (thread.kind === 'chief' ? snapshot.appDefaultModel : snapshot.defaultModel),
    openDefaults: () => openHubSettings('models'),
  });
  const role = thread.kind === 'chief' ? 'chief' : thread.kind === 'specialist' ? 'specialist:' + thread.id : thread.sessionId;
  if (thread.sessionId) editor.append(button(t('上下文与运行详情','Context and runs'), () => openContext(thread), 'secondary-action'));
  if (role) editor.append(button(t('记忆与共享', 'Memory and sharing'), () => openMemory(dialog, refresh, role), 'secondary-action'));
  if (role) editor.append(button(t('角色学习与人格', 'Role learning & persona'), () => openLearning(dialog, refresh, snapshot, role), 'secondary-action'));
  model.addEventListener('change', () => fields.paint());
  return fields;
}

export function openRoleSettings(targetThread, tab = 'persona', options = {}) {
  const kind = targetThread?.kind ?? 'chief';
  const specialistEntry = kind === 'specialist'
    ? (snapshot.specialists ?? []).find(s => s.id === targetThread.id || 'specialist:' + s.id === targetThread.id) ?? options.entry
    : undefined;
  const roleName = kind === 'chief'
    ? snapshot.profile.nickname
    : kind === 'specialist'
      ? (specialistEntry?.name ?? targetThread.name)
      : targetThread.name;
  const mode = options.replace ? 'replace' : (options.stacked ? false : true);
  const d = dialog(roleName + t(' · 角色设定', ' · Role settings'), mode);
  const saver = createAutoSaver(d);
  const tabs = el('nav', null, 'tabs');
  for (const [id, label] of [
    ['persona', t('人设与路由', 'Identity & routing')],
    ['tools', t('能力与工具', 'Tools & MCP')],
    ['skills', t('扩展技能', 'Skills')],
  ]) {
    tabs.append(button(label, async () => {
      await flushCurrent();
      openRoleSettings(targetThread, id, { ...options, replace: true });
    }, id === tab ? 'selected' : ''));
  }
  editor.append(tabs);

  if (tab === 'persona') {
    if (targetThread?.sessionId && openIdentity) {
      const identityRow = button('', () => openIdentity(targetThread), 'settings-row');
      identityRow.append(el('strong', t('更换头像与显示名称', 'Avatar and display name')), el('small', roleName), icon('chevron', 16));
      editor.append(identityRow);
    }
    if (kind === 'chief') {
      const p = snapshot.profile;
      const saveChief = patch => {
        Object.assign(snapshot.profile, patch);
        return saver.enqueue(() => hub('updateProfile', patch));
      };
      const name = d.field(t('昵称', 'Name'), p.nickname);
      saver.bindText(name, p.nickname, val => {
        if (!val.trim()) return;
        snapshot.profile.nickname = val;
        return hub('updateProfile', { nickname: val });
      });
      const salutation = d.field(t('如何称呼我', 'Address me as'), p.salutation);
      saver.bindText(salutation, p.salutation, val => {
        snapshot.profile.salutation = val;
        return hub('updateProfile', { salutation: val });
      });
      const style = d.field(t('说话风格', 'Speaking style'), p.style);
      saver.bindText(style, p.style, val => {
        snapshot.profile.style = val;
        return hub('updateProfile', { style: val });
      });
      const habit = d.field(t('消息发送习惯', 'Reply style'), p.replyHabit ?? 'assistant', 'text', [
        ['assistant', t('简洁助手', 'Concise assistant')],
        ['lively', t('自然活人感', 'Conversational')],
        ['custom', t('自定义', 'Custom')],
      ]);
      const custom = d.field(t('自定义发送习惯', 'Custom instructions'), p.customReplyHabitPrompt ?? '', 'textarea');
      const customSync = saver.bindText(custom, p.customReplyHabitPrompt ?? '', val => {
        snapshot.profile.customReplyHabitPrompt = val;
        return hub('updateProfile', { customReplyHabitPrompt: val });
      });
      attachRichExpandButton(custom, t('自定义发送习惯', 'Custom instructions'), async nextVal => {
        customSync.setSynced(nextVal);
        await saveChief({ customReplyHabitPrompt: nextVal });
      });
      const syncCustomVisible = () => { custom.parentElement.hidden = habit.value !== 'custom'; };
      syncCustomVisible();
      habit.onchange = () => {
        syncCustomVisible();
        void saveChief({ replyHabit: habit.value });
      };

      const taskHabit = d.field(t('通话中任务风格', 'During a call'), p.voiceTaskHabit ?? 'multitask', 'text', [
        ['multitask', t('一心多用', 'Multitask')],
        ['focused', t('专注处理', 'Stay focused')],
      ]);
      taskHabit.onchange = () => { void saveChief({ voiceTaskHabit: taskHabit.value }); };

      const voiceReply = d.field(t('语音回复', 'Voice replies'), p.voiceReplyMode ?? 'off', 'text', [
        ['off', t('仅文字', 'Text only')],
        ['smart', t('智能穿插语音', 'Situational')],
        ['always', t('优先语音', 'Prefer voice')],
      ]);
      voiceReply.onchange = () => { void saveChief({ voiceReplyMode: voiceReply.value }); };

      const { model } = mountModelAndTierFields(d, {
        forChief: true,
        savedModel: p.defaultModel,
        savedTier: p.defaultThinkingTier,
        onChange: ({ model, tier }) => {
          void saveChief({ defaultModel: model, defaultThinkingTier: tier || 'off' });
        },
      });
      roleModels(d, saver, { kind: 'chief' }, model);
      const voice = d.field(t('通话音色', 'Call voice'), p.voice, 'text', [
        ['', t('系统/渠道默认', 'Channel default')],
        ...withSaved(snapshot.voices, p.voice).map(v => [v.id, v.name]),
      ]);
      voice.onchange = () => { void saveChief({ voice: voice.value }); };

      const wsConfig = workspaceFieldConfig(true, p.defaultWorkspacePath);
      const workspace = d.field(t('指向工作区', 'Default workspace'), wsConfig.value, 'text', wsConfig.options);
      workspace.onchange = () => { void saveChief({ defaultWorkspacePath: workspace.value || null }); };

      const approval = d.field(t('操作审批策略', 'Approval policy'), p.approvalMode ?? 'autonomous', 'text', approvalChoices(false));
      approval.onchange = () => { void saveChief({ approvalMode: approval.value }); };

      const defaultConductPrompt = snapshot.defaultConductPrompt ?? '';
      const isCustomConduct = Boolean(p.conductPrompt?.trim());
      const effectiveConductPrompt = p.conductPrompt?.trim() || snapshot.conductPrompt || defaultConductPrompt;
      const conductRow = button('', () => {
        openDocumentModal({
          title: t('内置行为与汇报准则', 'Conduct & reporting rules'),
          badge: isCustomConduct ? t('已自定义', 'Custom') : t('内置默认准则', 'Built-in default'),
          subtitle: t('可自由阅读、调整秘书的沟通与巡检汇报边界；恢复默认即回到内置准则。', 'Inspect and customize conduct and patrol reporting rules, or restore defaults.'),
          value: effectiveConductPrompt,
          defaultValue: defaultConductPrompt,
          editable: true,
          onSave: async nextText => {
            const stored = nextText.trim() === defaultConductPrompt.trim() ? '' : nextText;
            await hub('updateProfile', { conductPrompt: stored });
            snapshot.profile.conductPrompt = stored;
            snapshot.conductPrompt = stored.trim() || defaultConductPrompt;
            void refresh();
          },
          onResetDefault: async () => {
            await hub('updateProfile', { conductPrompt: '' });
            snapshot.profile.conductPrompt = '';
            snapshot.conductPrompt = defaultConductPrompt;
            void refresh();
          },
        });
      }, 'settings-row');
      conductRow.dataset.conductPromptRow = '';
      conductRow.append(
        el('strong', t('内置行为与汇报准则', 'Conduct & reporting rules')),
        el('small', (isCustomConduct ? t('已自定义', 'Custom') : t('内置默认准则', 'Default')) + (effectiveConductPrompt ? ' · ' + effectiveConductPrompt.split('\n')[0].slice(0, 48) : '')),
        icon('chevron', 16),
      );
      editor.append(conductRow);

      mountActivityFields(d, p, saveChief);
      return;
    }

    if (kind === 'specialist' && specialistEntry) {
      const saveSpec = patch => {
        const payload = buildSpecialistPayload(specialistEntry, patch);
        Object.assign(specialistEntry, patch);
        if (patch.preferredThinkingTier === null) delete specialistEntry.preferredThinkingTier;
        return saver.enqueue(() => hub('saveSpecialist', payload));
      };
      const name = d.field(t('名字', 'Name'), specialistEntry.name);
      saver.bindText(name, specialistEntry.name, val => {
        if (!val.trim()) return;
        const payload = buildSpecialistPayload(specialistEntry, { name: val });
        specialistEntry.name = val;
        return hub('saveSpecialist', payload);
      });
      const description = d.field(t('职责', 'Role'), specialistEntry.description);
      saver.bindText(description, specialistEntry.description, val => {
        if (!val.trim()) return;
        const payload = buildSpecialistPayload(specialistEntry, { description: val });
        specialistEntry.description = val;
        return hub('saveSpecialist', payload);
      });
      const prompt = d.field(t('角色说明', 'Instructions'), specialistEntry.systemPrompt ?? '', 'textarea');
      const promptSync = saver.bindText(prompt, specialistEntry.systemPrompt ?? '', val => {
        const payload = buildSpecialistPayload(specialistEntry, { systemPrompt: val });
        specialistEntry.systemPrompt = val;
        return hub('saveSpecialist', payload);
      });
      attachRichExpandButton(prompt, specialistEntry.name + t(' · 角色说明', ' · Instructions'), async nextVal => {
        promptSync.setSynced(nextVal);
        await saveSpec({ systemPrompt: nextVal });
      });

      const { model } = mountModelAndTierFields(d, {
        forChief: false,
        roleId: specialistEntry.id,
        savedModel: specialistEntry.model,
        savedTier: specialistEntry.preferredThinkingTier,
        onChange: ({ model, tier }) => {
          void saveSpec({ model, preferredThinkingTier: tier || null });
        },
      });
      roleModels(d, saver, { kind: 'specialist', id: specialistEntry.id }, model);
      const voice = d.field(t('通话音色', 'Call voice'), specialistEntry.voice ?? '', 'text', [
        ['', t('跟随秘书默认音色', 'Follow assistant default')],
        ...withSaved(snapshot.voices, specialistEntry.voice).map(v => [v.id, v.name]),
      ]);
      voice.onchange = () => { void saveSpec({ voice: voice.value }); };

      const wsConfig = workspaceFieldConfig(false, specialistEntry.defaultWorkspacePath);
      const workspace = d.field(t('指向工作区', 'Default workspace'), wsConfig.value, 'text', wsConfig.options);
      workspace.onchange = () => { void saveSpec({ defaultWorkspacePath: workspace.value || null }); };

      const approval = d.field(t('操作审批策略', 'Approval policy'), specialistEntry.approvalMode ?? '', 'text', approvalChoices(true));
      approval.onchange = () => { void saveSpec({ approvalMode: approval.value || undefined }); };

      const actions = el('div', null, 'role-action-group');
      if (options.fromHub) {
        const chatBtn = button('', async () => {
          await flushCurrent();
          const out = await hub('openSpecialist', { id: specialistEntry.id });
          await openThread(out.sessionId);
        });
        chatBtn.append(icon('chat', 14), el('span', t('发消息', 'Message')));
        actions.append(chatBtn);
      }
      const newChapBtn = button('', () => confirmAction(
        t('归档当前对话并为该分身开启新篇章？历史记录可在「归档」中回看。', 'Archive this chat and start a fresh chapter for this specialist?'),
        async () => {
          const out = await hub('resetSpecialist', { id: specialistEntry.id });
          await refresh();
          await openThread(out.sessionId);
        }
      ));
      newChapBtn.append(icon('archive', 14), el('span', t('归档并开启新篇章', 'Archive & new chapter')));
      actions.append(newChapBtn);

      const delBtn = button('', () => confirmAction(
        t('删除分身「' + specialistEntry.name + '」？其历史会话将移入「归档与回收站」，随时可恢复或彻底删除。', 'Delete specialist "' + specialistEntry.name + '"? Its chat history moves to Archive & Trash and can be restored.'),
        async () => {
          await hub('deleteSpecialist', { id: specialistEntry.id });
          await refresh();
        }
      ), 'danger-btn');
      delBtn.append(icon('trash', 14), el('span', t('删除分身', 'Delete specialist')));
      actions.append(delBtn);
      editor.append(actions);
      return;
    }

    const cfg = targetThread.config ?? {};
    const saveTopic = patch => {
      const payload = buildTopicPayload(targetThread, patch);
      targetThread.config = { ...(targetThread.config ?? {}), ...patch };
      return saver.enqueue(() => hub('saveTopicConfig', payload));
    };
    const name = d.field(t('事项名称', 'Topic name'), targetThread.name);
    saver.bindText(name, targetThread.name, async val => {
      const nextName = val.trim();
      if (!nextName || nextName === targetThread.name) return;
      targetThread.name = nextName;
      await hub('updateContact', { sessionId: targetThread.sessionId, name: nextName, avatar: targetThread.avatar });
    });
    const { model } = mountModelAndTierFields(d, {
      forChief: false,
      roleId: targetThread.sessionId,
      savedModel: cfg.model,
      savedTier: cfg.preferredThinkingTier,
      onChange: ({ model, tier }) => {
        void saveTopic({ model, preferredThinkingTier: tier || null });
      },
    });
    roleModels(d, saver, targetThread, model);
    const voice = d.field(t('通话音色', 'Call voice'), cfg.voice ?? '', 'text', [
      ['', t('跟随秘书默认音色', 'Follow assistant default')],
      ...withSaved(snapshot.voices, cfg.voice).map(v => [v.id, v.name]),
    ]);
    voice.onchange = () => { void saveTopic({ voice: voice.value }); };

    const wsConfig = workspaceFieldConfig(false, cfg.defaultWorkspacePath);
    const workspace = d.field(t('指向工作区', 'Default workspace'), wsConfig.value, 'text', wsConfig.options);
    workspace.onchange = () => { void saveTopic({ defaultWorkspacePath: workspace.value || null }); };

    const approval = d.field(t('操作审批策略', 'Approval policy'), cfg.approvalMode ?? '', 'text', approvalChoices(true));
    approval.onchange = () => { void saveTopic({ approvalMode: approval.value || undefined }); };
    return;
  }

  const slot = el('div', null, 'role-cap-slot');
  slot.append(el('p', t('正在读取能力选项…', 'Loading capabilities…'), 'empty-note'));
  editor.append(slot);
  const seq = ++roleRenderSeq;
  void hub('capabilityChoices', targetThread?.sessionId ? { sessionId: targetThread.sessionId } : {}).then(choices => {
    if (seq !== roleRenderSeq || !slot.isConnected) return;
    slot.replaceChildren();
    const resolved = choices ?? {};
    const saveRoleCaps = patch => {
      if (kind === 'chief') {
        Object.assign(snapshot.profile, patch);
        return saver.enqueue(() => hub('updateProfile', patch));
      }
      if (kind === 'specialist' && specialistEntry) {
        const payload = buildSpecialistPayload(specialistEntry, patch);
        Object.assign(specialistEntry, patch);
        return saver.enqueue(() => hub('saveSpecialist', payload));
      }
      const payload = buildTopicPayload(targetThread, patch);
      targetThread.config = { ...(targetThread.config ?? {}), ...patch };
      return saver.enqueue(() => hub('saveTopicConfig', payload));
    };
    if (tab === 'tools') {
      const savedTools = kind === 'chief'
        ? (snapshot.profile.allowedTools ?? snapshot.chiefTools ?? [])
        : kind === 'specialist'
          ? (specialistEntry?.allowedTools ?? [])
          : (targetThread.config?.allowedTools ?? snapshot.profile.allowedTools ?? snapshot.chiefTools ?? []);
      const savedMcp = kind === 'chief'
        ? (snapshot.profile.mcpServers ?? [])
        : kind === 'specialist'
          ? (specialistEntry?.mcpServers ?? [])
          : (targetThread.config?.mcpServers ?? snapshot.profile.mcpServers ?? []);
      let getTools, getMcp;
      const syncBoth = () => {
        if (!getTools || !getMcp) return;
        void saveRoleCaps({ allowedTools: getTools(), mcpServers: getMcp() });
      };
      getTools = toolChecks(slot, resolved, savedTools, { onChange: syncBoth });
      getMcp = mcpChecks(slot, resolved, savedMcp, { onChange: syncBoth });
      return;
    }
    const savedSkills = kind === 'chief'
      ? (snapshot.profile.enabledSkills ?? [])
      : kind === 'specialist'
        ? (specialistEntry?.enabledSkills ?? [])
        : (targetThread.config?.enabledSkills ?? snapshot.profile.enabledSkills ?? []);
    const packs = categorizedSkillGroups(resolved);
    if (!packs.length) {
      slot.append(el('p', t('当前暂无可按角色配置的扩展技能。配套工具说明书会随已启用工具自动挂载。', 'No user-facing skills available. Tool manuals mount automatically with their tools.'), 'empty-note'));
      return;
    }
    capabilityChecks(slot, packs, savedSkills, {
      defaultOpen: true,
      onChange: nextSkills => { void saveRoleCaps({ enabledSkills: nextSkills }); },
    });
  }).catch(showError);
}

async function editSpecialist(entry) {
  if (entry) {
    openRoleSettings({
      id: entry.id,
      sessionId: '',
      kind: 'specialist',
      name: entry.name,
      avatar: entry.icon ?? 'preset:bot',
    }, 'persona', { stacked: editor.open && editor.className === 'drawer', fromHub: true, entry });
    return;
  }
  const d = dialog(t('新建专职分身', 'New specialist')),
    id = newId();
  const name = d.field(t('名字', 'Name'), ''),
    description = d.field(t('职责', 'Role'), '');
  const prompt = d.field(t('角色说明', 'Instructions'), '', 'textarea');
  const { model, tier } = mountModelAndTierFields(d, { forChief: false, savedModel: '', savedTier: '' });
  const voice = d.field(t('通话音色', 'Call voice'), '', 'text', [
    ['', t('跟随秘书默认音色', 'Follow assistant default')],
    ...withSaved(snapshot.voices, '').map(v => [v.id, v.name]),
  ]);
  const wsConfig = workspaceFieldConfig(false, '');
  const workspace = d.field(t('指向工作区', 'Default workspace'), wsConfig.value, 'text', wsConfig.options);
  const approval = d.field(t('操作审批策略', 'Approval policy'), '', 'text', approvalChoices(true));
  const capSlot = el('div', null, 'role-cap-slot');
  capSlot.append(el('p', t('正在加载可用工具与技能…', 'Loading available tools and skills…'), 'empty-note'));
  editor.append(capSlot);
  let getTools = () => ['view_image', 'file_read'];
  let getMcp = () => [];
  let getSkills = () => [];
  d.finish(d.save(async () => {
    await hub('saveSpecialist', {
      id,
      name: name.value,
      description: description.value,
      systemPrompt: prompt.value,
      model: model.value,
      preferredThinkingTier: tier.value || null,
      voice: voice.value,
      defaultWorkspacePath: workspace.value || null,
      approvalMode: approval.value || undefined,
      allowedTools: getTools(),
      mcpServers: getMcp(),
      enabledSkills: getSkills(),
    });
  }));
  void hub('capabilityChoices').then(choices => {
    if (!capSlot.isConnected) return;
    const resolved = choices ?? {};
    capSlot.replaceChildren();
    getTools = toolChecks(capSlot, resolved, ['view_image', 'file_read']);
    getMcp = mcpChecks(capSlot, resolved, []);
    const packs = categorizedSkillGroups(resolved);
    getSkills = packs.length ? capabilityChecks(capSlot, packs, []) : () => [];
  }).catch(() => {
    if (capSlot.isConnected) capSlot.replaceChildren();
  });
}

export function localDateTimeValue(ms = Date.now() + 300000) {
  const date = new Date(Number.isFinite(ms) ? ms : Date.now() + 300000);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function routineScheduleLabel(task) {
  const rule = task.timing;
  if (rule?.kind === 'daily' && rule.daily?.time) return t('每日 ', 'Daily ') + rule.daily.time;
  if (rule?.kind === 'interval' && rule.everyMs) {
    const mins = Math.max(1, Math.round(rule.everyMs / 60000));
    return mins % 60 === 0 ? t('每 ' + mins / 60 + ' 小时', 'Every ' + mins / 60 + 'h') : t('每 ' + mins + ' 分钟', 'Every ' + mins + 'm');
  }
  if (Number.isFinite(task.nextRunAt)) {
    return new Date(task.nextRunAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  return '';
}

export function routineSubtitle(task) {
  const status = task.stopped ? t('已停止','Stopped') : task.preflight?.ready === false ? t('后台不可用','Blocked')
    : task.pendingRuns ? t('正在核查','Checking') : task.signInRequired
    ? t('需登录核验', 'Sign-in required')
    : task.status === 'paused'
      ? t('已暂停', 'Paused')
      : task.status === 'delivered'
        ? ({partial:t('已结束 · 部分覆盖','Ended · Partial'),unavailable:t('已结束 · 未核实','Ended · Unverified'),
          failed:t('执行失败','Failed'),skipped:t('已跳过','Skipped')}[task.lastOutcome] ?? t('已完成', 'Completed'))
        : task.preflight?.retryAt > Date.now() ? t('等待限流恢复','Waiting for rate limit reset')
          : task.watchMode ? t('正在跟踪', 'Tracking') : t('已启用', 'Scheduled');
  const cadence = routineScheduleLabel(task);
  const tail = task.preflight?.problems?.length ? task.preflight.problems.join(' · ') : task.signInRequired
    ? task.signInRequired.reason
    : task.lastError
      ? task.lastError
      : task.checkedAt
        ? t('最近巡检 ', 'Checked ') + new Date(task.checkedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : task.baselineObservation ?? '';
  return [status,cadence,githubRoute(task.plan?.github),tail].filter(Boolean).join(' · ');
}

function resolveTemplateSpecialist(specialistId, packageId) {
  if (!specialistId) return '';
  if (packageId && packageId !== 'hbs.secretary' && !specialistId.includes('/')) return packageId + '/' + specialistId;
  return specialistId;
}

function routineForm(template = {}, packageId, editing) {
  const d = dialog(editing ? t('编辑例程', 'Edit routine') : t('添加例程', 'Add routine'));
  const source = editing ?? template;
  const title = d.field(t('名称', 'Title'), source.title ?? ''),
    prompt = d.field(t('任务', 'Task'), source.prompt ?? '', 'textarea');
  const timing = editing?.timing
    ? {
        kind: editing.timing.kind,
        time: editing.timing.daily?.time,
        weekdays: editing.timing.daily?.weekdays,
        everyMs: editing.timing.everyMs,
      }
    : (template.suggestedTiming ?? {});
  const kind = d.field(t('频率', 'Frequency'), timing.kind ?? 'once', 'text', [['once', t('一次', 'Once')], ['daily', t('每日', 'Daily')], ['interval', t('固定间隔', 'Interval')]]);
  const at = d.field(t('首次执行时间', 'First occurrence'), localDateTimeValue(editing?.timing?.at ?? editing?.nextRunAt), 'datetime-local'),
    time = d.field(t('每日时间', 'Daily time'), timing.time ?? '08:30', 'time');
  const minutes = d.field(t('间隔（分钟）', 'Interval (minutes)'), (timing.everyMs ?? 3600000) / 60000, 'number');
  const initialSpecialist = editing ? (editing.specialistId ?? '') : resolveTemplateSpecialist(template.specialistId, packageId);
  const specialist = d.field(t('执行分身', 'Specialist'), initialSpecialist, 'text', [['', t('独立例程会话', 'Routine session')], ...(snapshot.specialists ?? []).map(s => [s.id, s.name])]);
  const watch = d.field(t('仅报告变化', 'Report changes only'), source.watchMode, 'checkbox'),
    readOnly = d.field(t('仅允许只读观察与生成草稿提案（禁止后台直接外发或改写）', 'Read-only observation & draft proposals only (recommended)'), editing ? editing.authority?.readOnly !== false : (source.authority?.readOnly !== false), 'checkbox'),
    phone = d.field(t('触发时来电', 'Call on trigger'), source.callOnTrigger, 'checkbox');
  readOnly.dataset.routineReadonly = '';
  const urgent = d.field(t('紧急单次闹钟可越过免打扰', 'Urgent one-time alarm may bypass quiet hours'), Boolean(editing?.urgent), 'checkbox');
  function fields() {
    time.parentElement.hidden = kind.value !== 'daily';
    at.parentElement.hidden = kind.value === 'daily';
    minutes.parentElement.hidden = kind.value !== 'interval';
    urgent.parentElement.hidden = kind.value !== 'once' || !phone.checked;
  }
  kind.onchange = fields;
  phone.onchange = fields;
  fields();
  const readPlan = planFields(d, source, { kind,minutes,readOnly,watch,phone,specialist,at },localDateTimeValue,snapshot.workAccounts?.github);
  d.finish(d.save(() => {
    const startMs = Date.parse(at.value);
    const options = readPlan();
    if (kind.value !== 'daily' && !Number.isFinite(startMs)) throw new Error(t('请选择有效的首次执行时间。', 'Please choose a valid start time.'));
    return hub('routine', {
      action: editing ? 'update' : 'create',
      ...(editing ? { id: editing.id, expected_revision: editing.revision } : {}),
      title: title.value,
      prompt: prompt.value,
      ...(kind.value === 'daily' ? {
        daily: {
          time: time.value,
          time_zone: editing?.timing?.daily?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(timing.weekdays ? { weekdays: timing.weekdays } : {}),
        },
      } : {
        at: new Date(startMs).toISOString(),
        ...(kind.value === 'interval' ? { every_ms: Number(minutes.value) * 60000 } : {}),
      }),
      ...options,
      urgent: options.callOnTrigger && kind.value === 'once' && urgent.checked,
      ...(editing ? { specialistId: specialist.value || null } : specialist.value ? { specialistId: specialist.value } : {}),
    });
  }));
}

export function outcomeLabel(outcome) {
  return ({
    reported: t('已汇报', 'Reported'),
    report_pending: t('等待文字投递', 'Awaiting message delivery'),
    triggered: t('提醒已触发', 'Reminder triggered'),
    verified_changed: t('已核查 · 有变化', 'Verified · Changed'),
    partial: t('部分覆盖','Partial coverage'),
    unchanged: t('已核查 · 无变化', 'Verified · Unchanged'),
    verified_unchanged: t('已核查 · 无变化', 'Verified · Unchanged'),
    unavailable: t('未检查（来源不可用）', 'Unavailable (not checked)'),
    sign_in_required: t('未检查（需登录核验）', 'Unavailable (sign-in required)'),
    missed_call_downgraded: t('离线来电转文字', 'Missed call downgraded'),
    failed: t('执行失败', 'Failed'),
  })[outcome] ?? outcome;
}

export function verificationBadgeLabel(verificationStatus, fallbackOutcome, delivery) {
  if (fallbackOutcome === 'missed_call_downgraded') return outcomeLabel(fallbackOutcome);
  if (verificationStatus === 'verified_changed' && delivery?.text?.state === 'failed') return t('文字未送达', 'Message not delivered');
  if (verificationStatus === 'verified_changed' && delivery?.text?.state === 'pending') return outcomeLabel('report_pending');
  if (verificationStatus) return outcomeLabel(verificationStatus);
  return outcomeLabel(fallbackOutcome ?? 'unchanged');
}

function normalizeReceiptCompare(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*_~`#>]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function cleanReceiptInline(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .trim();
}

export function renderRunReceipt(receipt, verificationStatus, options = {}) {
  if (!receipt || typeof receipt !== 'object') return null;
  const grid = el('dl', null, 'run-receipt-grid');
  grid.dataset.runReceipt = '';
  if (verificationStatus) grid.dataset.verification = verificationStatus;
  const effectMap = {
    none: t('无外部写操作', 'No external write'),
    draft_created: t('仅生成待确认草稿（未外发）', 'Draft proposal only (not sent)'),
    executed: t('已执行外部操作', 'Executed external action'),
  };
  const effectText = [effectMap[receipt.externalEffect] ?? receipt.externalEffect, receipt.externalEffectDetail].filter(Boolean).join(' · ');
  const { text, call } = receipt.delivery ?? {};
  const messageState = {
    pending: t('待发送', 'Pending'),
    sent: t('已发到秘书会话', 'Sent to assistant chat'),
    failed: t('未送达', 'Not delivered'),
  };
  const callState = {
    requested: t('正在请求来电', 'Call requested'),
    unavailable: t('来电服务暂不可用', 'Calling unavailable'),
    not_attempted: t('未拨打', 'Not placed'),
    quiet: t('免打扰，未响铃', 'Quiet hours, did not ring'),
    busy: t('忙线，未响铃', 'Busy, did not ring'),
    ringing: t('已发起来电，暂无接听结果', 'Ringing started, no further result'),
    connected: t('已接听', 'Answered'),
    declined: t('已拒接', 'Declined'),
    missed: t('未接听', 'Missed'),
    failed: t('来电服务失败', 'Call service failed'),
    unknown: t('来电结果未知', 'Call result unknown'),
  };
  const omitTitleNorm = options.omitTitle ? normalizeReceiptCompare(options.omitTitle) : '';
  const omitBodyNorm = options.omitBody ? normalizeReceiptCompare(options.omitBody) : '';
  const scopeVal = receipt.checkedScope && (!omitTitleNorm || normalizeReceiptCompare(receipt.checkedScope) !== omitTitleNorm)
    ? receipt.checkedScope
    : '';
  const evidenceVal = receipt.evidenceSummary && (!omitBodyNorm || normalizeReceiptCompare(receipt.evidenceSummary) !== omitBodyNorm)
    ? cleanReceiptInline(receipt.evidenceSummary)
    : '';
  for (const [label, value] of [
    [t('触发原因', 'Trigger'), receipt.triggerReason],
    [t('文字汇报', 'Message'), messageState[text?.state]],
    [t('来电', 'Call'), callState[call?.state]],
    [t('未接留言', 'Voicemail'), messageState[call?.voicemail]],
    [t('核查范围', 'Checked scope'), scopeVal],
    [t('结论与证据', 'Evidence'), evidenceVal],
    [t('对外执行', 'External effect'), effectText],
  ]) {
    if (!value) continue;
    const item = el('div', null, 'run-receipt-item');
    item.append(el('dt', label), el('dd', String(value)));
    grid.append(item);
  }
  return grid.childElementCount ? grid : null;
}

function routineDetails(task, runId) {
  const extras = [];
  if (task.signInRequired) {
    const box = el('div', null, 'routine-signin');
    box.append(el('strong', t('需要浏览器登录核验', 'Browser sign-in required')), el('p', task.signInRequired.reason));
    if (task.signInRequired.url) box.append(el('small', task.signInRequired.url));
    const actions = el('div', null, 'routine-signin-actions');
    if (openBrowserUrl) {
      actions.append(button(t('去秘书浏览器登录', 'Sign in in assistant browser'), () => openBrowserUrl(task.signInRequired.url || 'https://github.com/login'), 'primary'));
    }
    actions.append(button(t('已登录，立即复查', 'Signed in · Retry now'), async () => {
      await hub('routine', { action: 'clear_sign_in', id: task.id, runNow: true });
      editor.close();
      await refresh();
    }));
    box.append(actions);
    extras.push(box);
  }
  if (task.baselineObservation) {
    const base = el('div', null, 'routine-baseline');
    base.append(el('small', t('当前观察基线', 'Current baseline')));
    const baseBody = el('div', null, 'markdown-body');
    baseBody.append(renderRichMarkdown(task.baselineObservation, { t, onCopy: text => request('assistant-hub:copy', { text }), onNotice: msg => showNotice(msg) }));
    base.append(baseBody);
    extras.push(base);
  }
  if (task.plan) {
    const plan = task.plan;
    const scope = el('details',null,'routine-baseline');
    scope.append(el('summary',t('授权与交付','Access and delivery')));
    const next = !task.stopped && task.status === 'active' && task.nextRunAt;
    if (next) scope.append(el('p',t('下次执行 ','Next run ')+new Date(next).toLocaleString(locale())));
    scope.append(el('p',[plan.kind === 'reminder' ? t('直接交付','Direct delivery') : plan.kind === 'github' ? t('GitHub API 只读','Read-only GitHub API') : t('独立模型会话','Separate agent session'),
      plan.offline === 'catch_up' ? t('离线后合并补查','Catch up once') : plan.offline === 'skip' ? t('跳过错过的时段','Skip missed runs') : '',
      plan.finalReport && t('末次汇报','Final report'),plan.notify==='summary' && t('仅汇总','Summary only')].filter(Boolean).join(' · ')));
    if (task.authority) scope.append(el('pre',JSON.stringify(task.authority,null,2),'ledger-json'));
    extras.push(scope);
  }
  if (task.preflight) {
    const check = task.preflight;
    const detail = el('details',null,'routine-baseline');
    detail.open = !check.ready || !!check.problems.length || !!check.retryAt;
    detail.append(el('summary',t('后台能力','Background access')+' · '+task.plan?.kind+' · V'+task.planVersion));
    if (task.plan?.github) {
      detail.append(el('p',githubRoute(task.plan.github)),el('p',task.plan.github.repos.join(', ')+' · '+task.plan.github.events.join(', ')));
      if (check.retryAt) detail.append(el('p',t('限流至 ','Rate limited until ')+new Date(check.retryAt).toLocaleString(locale()),'notice'));
      if (check.ready && !task.verifiedThrough?.length) detail.append(el('small',t('本地配置通过，尚无已核实的仓库记录。','Local checks passed. No repository records verified yet.'),'memory-note'));
    }
    for (const source of task.verifiedThrough ?? []) detail.append(el('small',[source.repo,source.event,t('已核实至','Verified through'),new Date(source.through).toLocaleString(locale())].join(' · '),'memory-note'));
    if (check.tools.length) detail.append(el('p',check.tools.join(', ')));
    for (const problem of check.problems) detail.append(el('p',problem,'notice'));
    for (const item of check.excluded) detail.append(el('small',item.name+' · '+item.reason,'memory-note'));
    extras.push(detail);
  }
  if (task.lastError) extras.push(el('p', task.lastError, 'notice'));

  const runsSection = el('section', null, 'doc-runs-section');
  runsSection.dataset.routineRuns = '';
  runsSection.append(el('h3', t('最近巡检记录', 'Recent runs')), el('p', t('正在读取巡检记录…', 'Loading run log…'), 'empty-note'));
  extras.push(runsSection);

  const act = async action => {
    await hub('routine', { action, id: task.id, expected_revision: task.revision });
    editor.close();
    await refresh();
  };

  openDocumentModal({
    title: task.title,
    subtitle: task.removed ? t('计划已删除 · 保留的运行记录','Plan deleted · retained run history') : routineSubtitle(task),
    value: task.prompt ?? '',
    editable: false,
    extraSections: extras,
    footerButtons: task.stopped ? [
      button(t('清理运行记录','Clear run log'),()=>confirmAction(t('仅清理运行记录，保留聊天和活动？','Clear run log and keep chats and activities?'),()=>act('clear_history')),'footer-action'),
    ] : [
      button(t('立即复查', 'Run now'), () => act('run'), 'primary'),
      button(t('编辑', 'Edit'), () => routineForm({}, undefined, task), 'footer-action'),
      button(t('停止计划','Stop plan'),()=>act('stop'),'footer-action'),
      button(task.status === 'paused' ? t('恢复', 'Resume') : t('暂停', 'Pause'), () => act(task.status === 'paused' ? 'resume' : 'pause'), 'footer-action'),
    ],
    onDelete: async () => {
      const title = t('删除此定时例程？', 'Delete this scheduled routine?');
      if (!supportsUiService('confirm')) return confirmAction(title, () => act('delete'));
      const accepted = await request('ui:confirm', { title, body: task.title, label: t('删除', 'Delete'), tone: 'danger' });
      if (!accepted || !editor.open || !runsSection.isConnected) return;
      await act('delete');
      if (supportsUiService('notify')) await request('ui:notify', {
        message: t('已删除定时例程', 'Scheduled routine deleted'), tone: 'success',
      });
    },
  });

  void hub('routine', { action: 'runs', id: task.id, limit: 30, ...(runId && {runId}) }).then(result => {
    if (!runsSection.isConnected) return;
    const list = result?.items ?? [];
    runsSection.replaceChildren(el('h3', runId ? t('本次执行','Selected run') : t('最近巡检记录', 'Recent runs') + (list.length ? ' (' + list.length + ')' : '')));
    if (runId) runsSection.append(button(t('查看最近记录','View recent runs'),()=>routineDetails(task),'inline-link-btn'));
    if (!list.length) {
      runsSection.append(el('p', t('暂无巡检执行记录', 'No runs recorded yet'), 'empty-note'));
      return;
    }
    for (const item of list) {
      const row = el('div', null, 'doc-run-row');
      if (runId) row.append(el('small',item.id,'memory-note'));
      const head = el('div', null, 'doc-run-head');
      const badgeKey = item.verificationStatus ?? item.outcome;
      const label = {partial:t('部分覆盖','Partial'),skipped:t('已跳过','Skipped'),cancelled:t('已取消','Cancelled')}[item.outcome];
      const badge = el('span', label || verificationBadgeLabel(item.verificationStatus, item.outcome, item.receipt?.delivery), 'doc-run-badge');
      badge.dataset.outcome = badgeKey === 'sign_in_required' ? 'unavailable' : badgeKey;
      head.append(badge, el('time', new Date(item.finishedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
      row.append(head);
      if (item.trial) row.append(el('small',t('手动试跑 · 未更新正式基线','Trial · scheduled baseline unchanged'),'memory-note'));
      if (item.final || item.missed) row.append(el('small',[item.final && t('末次执行','Final run'),item.missed && t('错过次数 ','Missed ')+item.missed].filter(Boolean).join(' · '),'memory-note'));
      if (item.runSession && task.plan?.kind==='agent') row.append(button(t('本次运行账本','Run requests'),()=>openContext(null,{runId:item.id}),'inline-link-btn'));
      if (item.summary) row.append(el('p', item.summary, 'doc-run-summary'));
      for (const source of item.observations ?? []) row.append(el('small',[source.tool,source.repo,source.reason || t('调用成功','Tool succeeded'),source.callId].filter(Boolean).join(' · '),'memory-note'));
      if (item.coverage?.length) {
        const detail=el('details');
        detail.append(el('summary',t('按来源查看覆盖范围','Coverage by source')+' · V'+item.planVersion));
        for (const c of item.coverage) {
          detail.append(el('p',[c.repo,c.event,c.status,new Date(c.from).toLocaleString(locale())+' – '+new Date(c.through).toLocaleString(locale()),c.requests+' HTTP',c.reason,c.retryAt && t('限流至 ','Rate limited until ')+new Date(c.retryAt).toLocaleString(locale())].filter(Boolean).join(' · ')));
          for (const change of c.changes ?? []) detail.append(el('small',[change.author,change.membership,new Date(change.at).toLocaleString(locale()),change.url].join(' · '),'memory-note'));
        }
        row.append(detail);
      }
      const receiptNode = renderRunReceipt(item.receipt, item.verificationStatus, { omitTitle: task.title, omitBody: item.summary });
      if (receiptNode) row.append(receiptNode);
      runsSection.append(row);
    }
  }).catch(error => {
    if (runsSection.isConnected) {
      runsSection.replaceChildren(el('h3', t('最近巡检记录', 'Recent runs')), el('p', error.message, 'notice'));
    }
  });
}

const emailPresets = {
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpTls: true },
  outlook: { imapHost: 'outlook.office365.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpTls: false },
  qq: { imapHost: 'imap.qq.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.qq.com', smtpPort: 465, smtpTls: true },
  '163': { imapHost: 'imap.163.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.163.com', smtpPort: 465, smtpTls: true },
  feishu: { imapHost: 'imap.feishu.cn', imapPort: 993, imapTls: true, smtpHost: 'smtp.feishu.cn', smtpPort: 465, smtpTls: true },
  exmail_qq: { imapHost: 'imap.exmail.qq.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.exmail.qq.com', smtpPort: 465, smtpTls: true },
};

function inferPresetFromDomain(domain) {
  const lower = String(domain || '').toLowerCase();
  if (lower === 'gmail.com') return 'gmail';
  if (['outlook.com', 'hotmail.com', 'live.com'].includes(lower)) return 'outlook';
  if (['qq.com', 'foxmail.com'].includes(lower)) return 'qq';
  if (lower === '163.com') return '163';
  if (lower === 'feishu.cn') return 'feishu';
  if (lower === 'exmail.qq.com') return 'exmail_qq';
  return 'custom';
}

function workAccountsState() {
  return snapshot.workAccounts ?? {
    oauthClients: {
      google: { configured: false, source: 'none' },
      microsoft: { configured: false, source: 'none' },
      github: { configured: false, source: 'none' },
    },
    github: { enabled: false, hasToken: false, tokenHint: null, apiBaseUrl: 'https://api.github.com', accountLogin: null, repos: [], pollIntervalSec: 120, decisionMode: 'confirm', instructions: '', lastCheckedAt: null, lastError: null },
    email: { id: 'primary', label: '', authType: 'password', enabled: false, hasPassword: false, preset: 'gmail', emailAddress: '', displayName: '', username: '', imapHost: 'imap.gmail.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpTls: true, pollIntervalSec: 60, decisionMode: 'confirm', allowDirectSend: true, instructions: '', idleConnected: false, lastCheckedAt: null, lastError: null },
    emails: [],
    pendingProposalCount: 0,
  };
}

function editGithubAccount() {
  const wa = workAccountsState();
  const gh = wa.github;
  let oauthClients = wa.oauthClients ?? { github: { configured: false, source: 'none' }, google: { configured: false, source: 'none' }, microsoft: { configured: false, source: 'none' } };
  const d = dialog(t('专属 GitHub 工作账号', 'Dedicated GitHub account'));
  const statusLine = el('p', '', 'notice');

  const onboarding = el('div', null, 'onboarding-card');
  onboarding.dataset.ghOnboarding = '';
  const headingText = gh.accountLogin
    ? t('已连接身份：@', 'Connected as @') + gh.accountLogin
    : t('一键接入 GitHub 账号', 'One-click GitHub connection');
  const titleNode = el('strong', headingText);
  const subNode = el('small', gh.lastError || t('支持直接复用本机已登录 GitHub CLI 或浏览器授权登录，令牌仅存于宿主加密库。', 'Reuse local GitHub CLI or sign in via browser OAuth. Credentials stay encrypted locally.'));
  const quickActions = el('div', null, 'onboarding-actions');
  const deviceBox = el('div', null, 'oauth-device-box');
  deviceBox.hidden = true;
  onboarding.append(titleNode, subNode, quickActions, deviceBox);
  editor.append(onboarding);

  const selectedRepos = new Set(gh.repos ?? []);
  const repoPicker = el('div', null, 'repo-picker');
  repoPicker.dataset.ghRepos = '';
  repoPicker.hidden = !gh.hasToken;
  const repoHead = el('div', null, 'repo-picker-head');
  const repoCount = el('span', t('选择监听仓库（已选 ' + selectedRepos.size + ' 个）', 'Watched repos (' + selectedRepos.size + ' selected)'));
  const repoSearch = el('input');
  repoSearch.type = 'search';
  repoSearch.placeholder = t('筛选仓库…', 'Filter repositories…');
  repoHead.append(repoCount);
  const repoList = el('div', null, 'repo-list');
  const loadMoreBtn = button(t('加载更多仓库', 'Load more'), () => { void loadRepos(nextRepoPage, true); }, 'inline-link-btn');
  loadMoreBtn.hidden = true;
  repoPicker.append(repoHead, repoSearch, repoList, loadMoreBtn);
  editor.append(repoPicker);

  const enabled = d.field(t('启用动态 PR 巡检（304 零 Token 条件监听）', 'Enable dynamic PR watch (zero-token ETag)'), gh.enabled, 'checkbox');
  enabled.dataset.ghEnabled = '';
  const repos = d.field(t('托管仓库（每行一个 owner/repo）', 'Watched repositories (owner/repo per line)'), (gh.repos ?? []).join('\n'), 'textarea');
  const decisionMode = d.field(t('处理决策方式', 'Decision policy'), gh.decisionMode ?? 'confirm', 'text', [
    ['confirm', t('先审后报，等我点确认再合并或关闭', 'Review & propose; wait for my confirmation')],
    ['autonomous', t('交由秘书自主决定并直接执行', 'Let assistant decide and execute directly')],
  ]);
  const instructions = d.field(t('审查与代决准则（选填）', 'Review & decision instructions'), gh.instructions ?? '', 'textarea');
  attachRichExpandButton(instructions, t('GitHub 审查与代决准则', 'GitHub review instructions'), async nextVal => {
    instructions.value = nextVal;
  });

  const advanced = el('details', null, 'account-details');
  advanced.append(el('summary', t('OAuth 客户端与手动令牌（高级）', 'OAuth client & manual token (Advanced)')));
  editor.append(advanced);

  const oauthId = d.field(t('GitHub OAuth Client ID', 'GitHub OAuth Client ID'), '');
  oauthId.placeholder = oauthClients.github?.configured
    ? t('已配置（' + (oauthClients.github.clientIdHint ?? '') + '）', 'Configured (' + (oauthClients.github.clientIdHint ?? '') + ')')
    : t('选填：自定义 OAuth App Client ID', 'Optional custom OAuth Client ID');
  const saveOAuthBtn = button(t('保存 GitHub OAuth 客户端', 'Save GitHub OAuth client'), async () => {
    const res = await hub('workAccount', { action: 'save_github_oauth_client', clientId: oauthId.value.trim() });
    if (res?.oauthClients) oauthClients = res.oauthClients;
    oauthId.value = '';
    oauthId.placeholder = t('已配置（' + (oauthClients.github?.clientIdHint ?? '') + '）', 'Configured (' + (oauthClients.github?.clientIdHint ?? '') + ')');
    statusLine.textContent = t('已保存 GitHub OAuth 客户端配置。', 'GitHub OAuth client saved.');
  }, 'inline-link-btn');
  const token = d.field(t('GitHub Token（手动 PAT 兜底）', 'GitHub token (manual PAT)'), '', 'password');
  token.placeholder = gh.hasToken ? t('已保存加密令牌（' + (gh.tokenHint ?? '') + '），留空保持不变', 'Encrypted token saved; leave blank to keep') : 'ghp_... / github_pat_...';
  const pollIntervalSec = d.field(t('检查间隔（秒）', 'Check interval (seconds)'), gh.pollIntervalSec ?? 120, 'number');
  const apiBaseUrl = d.field(t('GitHub API 地址', 'GitHub API base URL'), gh.apiBaseUrl ?? 'https://api.github.com');
  for (const node of [oauthId.parentElement, saveOAuthBtn, token.parentElement, pollIntervalSec.parentElement, apiBaseUrl.parentElement]) {
    advanced.append(node);
  }
  editor.append(statusLine);

  const syncTextareaFromSet = () => {
    repos.value = [...selectedRepos].join('\n');
    repoCount.textContent = t('选择监听仓库（已选 ' + selectedRepos.size + ' 个）', 'Watched repos (' + selectedRepos.size + ' selected)');
  };
  repos.addEventListener('change', () => {
    selectedRepos.clear();
    for (const line of repos.value.split(/[\r\n,]+/u)) {
      const clean = line.trim();
      if (clean) selectedRepos.add(clean);
    }
    repoCount.textContent = t('选择监听仓库（已选 ' + selectedRepos.size + ' 个）', 'Watched repos (' + selectedRepos.size + ' selected)');
  });

  let nextRepoPage = 1;
  let repoReqSeq = 0;
  async function loadRepos(page = 1, append = false) {
    const seq = ++repoReqSeq;
    if (!append) repoList.replaceChildren(el('p', t('正在读取仓库列表…', 'Loading repositories…'), 'empty-note'));
    repoPicker.hidden = false;
    try {
      const res = await hub('workAccount', { action: 'list_github_repos', page, query: repoSearch.value.trim() });
      if (seq !== repoReqSeq || !repoList.isConnected) return;
      const items = res?.items ?? [];
      nextRepoPage = res?.nextPage ?? null;
      loadMoreBtn.hidden = !nextRepoPage;
      if (!append) repoList.replaceChildren();
      if (!append && !items.length) {
        repoList.append(el('p', t('未找到匹配仓库，可在下方手动输入 owner/repo。', 'No matching repositories found.'), 'empty-note'));
        return;
      }
      for (const fullName of items) {
        const row = el('label', null, 'repo-row');
        const check = el('input');
        check.type = 'checkbox';
        check.checked = selectedRepos.has(fullName);
        check.onchange = () => {
          if (check.checked) selectedRepos.add(fullName);
          else selectedRepos.delete(fullName);
          syncTextareaFromSet();
        };
        row.append(el('span', fullName), check);
        repoList.append(row);
      }
    } catch {
      if (seq === repoReqSeq && repoList.isConnected && !append) {
        repoList.replaceChildren(el('p', t('暂无法拉取仓库列表，可直接在下方填写 owner/repo。', 'Could not fetch repos; enter owner/repo below.'), 'empty-note'));
      }
    }
  }

  let repoSearchTimer;
  d.registerCleanup(() => clearTimeout(repoSearchTimer));
  repoSearch.oninput = () => {
    clearTimeout(repoSearchTimer);
    repoSearchTimer = setTimeout(() => { void loadRepos(1, false); }, 260);
  };
  if (gh.hasToken) void loadRepos(1, false);

  let pollTimer;
  d.registerCleanup(() => clearTimeout(pollTimer));

  const oauthBtn = button('', async () => {
    if (!oauthClients.github?.configured) {
      advanced.open = true;
      oauthId.focus();
      statusLine.textContent = t('请先在高级设置中填入并保存 GitHub OAuth Client ID，或使用本机 CLI / PAT 连接。', 'Configure GitHub OAuth Client ID below first, or connect via CLI / PAT.');
      return;
    }
    const flow = await hub('workAccount', { action: 'start_github_oauth', flow: 'device', openIn: 'external' });
    deviceBox.hidden = false;
    const codeRow = el('div', null, 'oauth-device-code');
    codeRow.append(
      el('span', flow.userCode),
      button(t('复制验证码', 'Copy code'), async () => {
        await request('assistant-hub:copy', { text: flow.userCode });
        showNotice(t('已复制设备验证码', 'Verification code copied'));
      }, 'inline-link-btn')
    );
    deviceBox.replaceChildren(
      el('small', t('请在打开的 GitHub 授权页输入下方验证码：', 'Enter this code in the GitHub sign-in window:')),
      codeRow,
      el('small', flow.verificationUri)
    );
    const poll = async () => {
      if (!deviceBox.isConnected) return;
      try {
        const res = await hub('workAccount', { action: 'poll_github_oauth', deviceFlowId: flow.deviceFlowId });
        if (!deviceBox.isConnected) return;
        if (res?.status === 'connected') {
          deviceBox.hidden = true;
          titleNode.textContent = t('已连接身份：@', 'Connected as @') + res.login;
          statusLine.textContent = t('GitHub 授权连接成功：@', 'Connected GitHub as @') + res.login;
          await refresh();
          void loadRepos(1, false);
          return;
        }
        const delayMs = Math.max(2000, Number(res?.intervalSeconds ?? flow.intervalSeconds ?? 5) * 1000);
        pollTimer = setTimeout(() => { void poll(); }, delayMs);
      } catch (error) {
        deviceBox.hidden = true;
        showError(error);
      }
    };
    pollTimer = setTimeout(() => { void poll(); }, Math.max(2000, Number(flow.intervalSeconds ?? 5) * 1000));
  });
  oauthBtn.dataset.startGhOauth = '';
  oauthBtn.append(icon('globe', 14), el('span', t('浏览器授权登录 GitHub', 'Sign in with GitHub')));
  quickActions.append(oauthBtn);

  void hub('workAccount', { action: 'probe_github_cli' }).then(probe => {
    if (!quickActions.isConnected || !probe?.loggedIn || !probe.login) return;
    const cliBtn = button('', async () => {
      cliBtn.disabled = true;
      try {
        const res = await hub('workAccount', { action: 'connect_github_cli', confirmed: true });
        titleNode.textContent = t('已连接身份：@', 'Connected as @') + res.login;
        statusLine.textContent = t('已一键接入本机 GitHub 账号 @', 'Connected local GitHub account @') + res.login;
        await refresh();
        void loadRepos(1, false);
      } finally {
        cliBtn.disabled = false;
      }
    }, 'primary');
    cliBtn.dataset.connectGhCli = '';
    cliBtn.append(icon('check', 14), el('span', t('一键接入本机 GitHub 账号 (@' + probe.login + ')', 'Connect local GitHub (@' + probe.login + ')')));
    quickActions.prepend(cliBtn);
  }).catch(() => {});

  d.finish(
    d.save(() => hub('workAccount', {
      action: 'save_github',
      enabled: enabled.checked,
      ...(token.value.trim() ? { token: token.value.trim() } : {}),
      repos: repos.value,
      decisionMode: decisionMode.value,
      instructions: instructions.value,
      pollIntervalSec: Number(pollIntervalSec.value),
      apiBaseUrl: apiBaseUrl.value,
    })),
    button(t('测试连接', 'Test connection'), async () => {
      statusLine.textContent = t('正在校验 GitHub 账号…', 'Verifying GitHub account…');
      const res = await hub('workAccount', {
        action: 'test_github',
        ...(token.value.trim() ? { token: token.value.trim() } : {}),
        apiBaseUrl: apiBaseUrl.value,
      });
      statusLine.textContent = t('连接正常 · 登录身份 @', 'Connected as @') + res.login;
    }, 'footer-action'),
    ...(gh.hasToken ? [button(t('清除已存令牌', 'Clear saved token'), () => confirmAction(
      t('清除已加密保存的 GitHub Token？', 'Clear the saved GitHub token?'),
      () => hub('workAccount', { action: 'save_github', enabled: false, clearToken: true })
    ), 'danger-btn')] : [])
  );
}

function capabilityShortLabel(cap) {
  return ({
    'mail.read': t('读邮件', 'Read mail'),
    'mail.send': t('代发邮件', 'Send mail'),
    'calendar.read': t('查日程', 'Read calendar'),
    'calendar.write': t('改日程', 'Edit calendar'),
    'drive.read': t('看云盘', 'Read drive'),
    'contacts.read': t('读联系人', 'Read contacts'),
  })[cap] ?? cap;
}

function emailDecisionLabel(mode) {
  if (mode === 'read_only') return t('仅只读巡检', 'Read-only');
  if (mode === 'autonomous') return t('秘书自主决定', 'Autonomous');
  return t('需我确认', 'Confirm');
}

function editEmailAccount(target) {
  const wa = workAccountsState();
  const storedList = Array.isArray(wa.emails) && wa.emails.length
    ? wa.emails
    : (wa.email && (wa.email.emailAddress || wa.email.hasPassword || wa.email.authType === 'oauth2') ? [wa.email] : []);
  const isNew = Boolean(target?.isNew);
  const existing = !isNew
    ? (target?.id ? storedList.find(item => item.id === target.id) : (storedList[0] ?? wa.email))
    : undefined;
  const mail = existing ?? {
    id: target?.id || 'primary',
    label: '',
    authType: 'password',
    enabled: false,
    hasPassword: false,
    preset: 'gmail',
    emailAddress: '',
    displayName: '',
    username: '',
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapTls: true,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpTls: true,
    pollIntervalSec: 60,
    decisionMode: 'confirm',
    allowDirectSend: true,
    instructions: '',
    idleConnected: false,
    lastCheckedAt: null,
    lastError: null,
  };
  const accountId = mail.id || 'primary';
  const savedDraft = emailFormDrafts.get(accountId);
  const initialMail = savedDraft ? { ...mail, ...savedDraft } : mail;
  const isConfiguredExisting = !isNew && Boolean(existing && (existing.emailAddress || existing.hasPassword || existing.authType === 'oauth2'));
  const targetAccountParam = target?.id ? { accountId } : {};
  let oauthClients = wa.oauthClients ?? { google: { configured: false, source: 'none' }, microsoft: { configured: false, source: 'none' }, github: { configured: false, source: 'none' } };
  const d = dialog(isNew ? t('添加工作邮箱', 'Add work mailbox') : t('专属工作邮箱', 'Dedicated work mailbox'));
  const statusLine = el('p', savedDraft ? t('已恢复刚才未保存的邮箱草稿。', 'Restored your unsaved mailbox draft.') : '', 'notice');

  const label = d.field(t('邮箱标签（选填）', 'Mailbox label (optional)'), initialMail.label ?? '');
  label.placeholder = t('例如：工作主邮、开源通知、个人 QQ', 'e.g. Work, Open Source, Personal');
  const emailAddress = d.field(t('邮箱地址', 'Email address'), initialMail.emailAddress ?? '', 'email');
  emailAddress.placeholder = t('输入要托管的邮箱，如 name@qq.com、name@163.com、name@gmail.com', 'Enter mailbox address, e.g. name@qq.com or name@gmail.com');
  emailAddress.dataset.emailAddress = '';
  const emailInputId = 'mail-addr-' + newId();
  emailAddress.id = emailInputId;
  const emailFieldWrap = el('div', null, 'email-address-field');
  const emailLabelRow = el('div', null, 'field-label-row');
  const emailLabelEl = el('label', t('邮箱地址', 'Email address'), 'email-address-label');
  emailLabelEl.htmlFor = emailInputId;
  const tipId = 'mail-tip-' + newId();
  const tipTrigger = el('button', null, 'email-tip-trigger');
  tipTrigger.type = 'button';
  tipTrigger.dataset.emailTipTrigger = '';
  tipTrigger.setAttribute('aria-controls', tipId);
  tipTrigger.setAttribute('aria-expanded', 'false');
  emailLabelRow.append(emailLabelEl, tipTrigger);

  const providerTip = el('div', null, 'provider-tip provider-tip-popover');
  providerTip.id = tipId;
  providerTip.setAttribute('role', 'region');
  providerTip.dataset.emailProviderTip = '';
  providerTip.hidden = true;
  const originalEmailLabel = emailAddress.parentElement;
  emailFieldWrap.append(emailLabelRow, emailAddress, providerTip);
  originalEmailLabel.replaceWith(emailFieldWrap);

  const defaultProviderHintText = t('填好邮箱地址后将自动匹配服务器，并给出官方 16 位授权码获取入口（QQ、163、Gmail 均免配 OAuth）。', 'Enter your email address to auto-match server settings and open the official app-password page (no OAuth needed).');
  let tipPinned = false;
  let tipCloseTimer;
  const setPopoverOpen = (open, { pin = false } = {}) => {
    clearTimeout(tipCloseTimer);
    if (open) {
      tipPinned = Boolean(pin);
      providerTip.hidden = false;
      tipTrigger.setAttribute('aria-expanded', 'true');
    } else {
      tipPinned = false;
      providerTip.hidden = true;
      tipTrigger.setAttribute('aria-expanded', 'false');
    }
  };
  const scheduleHoverClose = () => {
    clearTimeout(tipCloseTimer);
    if (tipPinned) return;
    tipCloseTimer = setTimeout(() => {
      if (!tipPinned && !tipTrigger.matches(':hover') && !providerTip.matches(':hover') && !emailFieldWrap.contains(document.activeElement)) {
        setPopoverOpen(false);
      }
    }, 160);
  };
  const renderTipTriggerIdle = () => {
    tipTrigger.className = 'email-tip-trigger';
    tipTrigger.setAttribute('aria-label', t('邮箱自动配参与授权码说明', 'Server auto-match & app password help'));
    tipTrigger.title = t('邮箱自动配参与授权码说明', 'Server auto-match & app password help');
    tipTrigger.replaceChildren(icon('info', 14));
    providerTip.replaceChildren(el('span', defaultProviderHintText));
  };
  renderTipTriggerIdle();

  tipTrigger.addEventListener('pointerenter', () => {
    clearTimeout(tipCloseTimer);
    if (providerTip.hidden) setPopoverOpen(true, { pin: false });
  });
  tipTrigger.addEventListener('pointerleave', scheduleHoverClose);
  tipTrigger.addEventListener('focus', () => {
    clearTimeout(tipCloseTimer);
    if (providerTip.hidden) setPopoverOpen(true, { pin: false });
  });
  tipTrigger.addEventListener('blur', scheduleHoverClose);
  tipTrigger.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (!providerTip.hidden && tipPinned) setPopoverOpen(false);
    else setPopoverOpen(true, { pin: true });
  });
  providerTip.addEventListener('pointerenter', () => clearTimeout(tipCloseTimer));
  providerTip.addEventListener('pointerleave', scheduleHoverClose);

  const onOutsidePointer = event => {
    if (!providerTip.hidden && !emailFieldWrap.contains(event.target)) {
      setPopoverOpen(false);
    }
  };
  const onTipEscape = event => {
    if (event.key === 'Escape' && !providerTip.hidden) {
      event.preventDefault();
      event.stopPropagation();
      setPopoverOpen(false);
      tipTrigger.focus({ preventScroll: true });
    }
  };
  document.addEventListener('pointerdown', onOutsidePointer);
  editor.addEventListener('keydown', onTipEscape, true);
  d.registerCleanup(() => {
    clearTimeout(tipCloseTimer);
    document.removeEventListener('pointerdown', onOutsidePointer);
    editor.removeEventListener('keydown', onTipEscape, true);
  });

  const password = d.field(t('授权码 / 应用专用密码', 'App password'), '', 'password');
  password.addEventListener('focus', () => setPopoverOpen(false));
  password.placeholder = initialMail.authType === 'oauth2'
    ? t('当前使用 OAuth 2.0 授权，无需填写密码', 'Connected via OAuth 2.0; password optional')
    : initialMail.hasPassword
      ? t('已加密保存授权码，留空保持不变', 'App password saved; leave blank to keep')
      : t('输入授权码或应用专用密码（Gmail/Outlook 可免配 OAuth）', 'Enter app password (works for Gmail/Outlook without OAuth)');
  const decisionMode = d.field(t('处理决策方式', 'Decision policy'), initialMail.decisionMode ?? 'confirm', 'text', [
    ['read_only', t('仅只读巡检与摘要（严禁代发或改动邮件）', 'Read-only digest (never send or modify mail)')],
    ['confirm', t('提炼摘要与草稿，等我点确认再发信', 'Draft & propose; wait for my confirmation')],
    ['autonomous', t('交由秘书自主决定回复或归档', 'Let assistant decide to reply or archive')],
  ]);
  const allowDirectSend = d.field(
    t('允许按前台指令直接发送新邮件（关闭则先生成草稿卡待确认）', 'Allow sending new emails directly from chat instructions (uncheck to draft first)'),
    initialMail.allowDirectSend !== false,
    'checkbox',
  );
  allowDirectSend.dataset.emailDirectSend = '';
  const enabled = d.field(t('启用新邮件动态监听（IMAP IDLE 实时唤醒）', 'Enable dynamic mail watch (IMAP IDLE)'), initialMail.enabled, 'checkbox');
  const displayName = d.field(t('发件显示名称（选填）', 'Sender display name'), initialMail.displayName ?? '');
  const instructions = d.field(t('收信分拣与回复准则（选填）', 'Triage & reply instructions'), initialMail.instructions ?? '', 'textarea');
  const autonomousHint = el(
    'small',
    t('未填写自定义准则时，后台监听仅对确需礼貌确认的真实联系人来信稳妥处理，对通知与营销推送自动归档或静默。', 'Without custom instructions, background watch stays silent or archives notifications/promotions and only handles genuine contact messages conservatively.'),
    'notice',
  );
  instructions.parentElement.append(autonomousHint);
  attachRichExpandButton(instructions, t('邮箱分拣与回复准则', 'Email triage instructions'), async nextVal => {
    instructions.value = nextVal;
    syncAutonomousHint();
    persistDraft();
  });

  const advanced = el('details', null, 'account-details email-server-details');
  if (initialMail.preset === 'custom') advanced.open = true;
  advanced.append(el('summary', t('自定义服务器与端口（高级）', 'Custom server & ports (Advanced)')));
  editor.append(advanced);

  const preset = d.field(t('服务商预设', 'Provider preset'), initialMail.preset ?? 'gmail', 'text', [
    ['gmail', 'Gmail'],
    ['outlook', 'Outlook / Office 365'],
    ['qq', t('QQ 邮箱', 'QQ Mail')],
    ['163', t('网易 163 邮箱', '163 Mail')],
    ['feishu', t('飞书邮箱', 'Feishu Mail')],
    ['exmail_qq', t('腾讯企业邮', 'Tencent Exmail')],
    ['custom', t('自定义 IMAP / SMTP', 'Custom IMAP / SMTP')],
  ]);
  const username = d.field(t('登录用户名（默认同邮箱地址）', 'Login username (optional)'), initialMail.username ?? '');
  const imapHost = d.field(t('IMAP 主机', 'IMAP host'), initialMail.imapHost ?? 'imap.gmail.com');
  const imapPort = d.field(t('IMAP 端口', 'IMAP port'), initialMail.imapPort ?? 993, 'number');
  const imapTls = d.field(t('IMAP 启用隐式 TLS', 'IMAP implicit TLS'), initialMail.imapTls !== false, 'checkbox');
  const smtpHost = d.field(t('SMTP 主机', 'SMTP host'), initialMail.smtpHost ?? 'smtp.gmail.com');
  const smtpPort = d.field(t('SMTP 端口', 'SMTP port'), initialMail.smtpPort ?? 465, 'number');
  const smtpTls = d.field(t('SMTP 启用隐式 TLS（587 STARTTLS 请取消勾选）', 'SMTP implicit TLS (uncheck for 587 STARTTLS)'), initialMail.smtpTls !== false, 'checkbox');
  const pollIntervalSec = d.field(t('兜底同步间隔（秒）', 'Fallback poll interval (seconds)'), initialMail.pollIntervalSec ?? 60, 'number');
  for (const ctrl of [preset, username, imapHost, imapPort, imapTls, smtpHost, smtpPort, smtpTls, pollIntervalSec]) {
    advanced.append(ctrl.parentElement);
  }
  const snapshotDraft = () => ({
    label: label.value,
    emailAddress: emailAddress.value,
    decisionMode: decisionMode.value,
    allowDirectSend: allowDirectSend.checked,
    enabled: enabled.checked,
    displayName: displayName.value,
    instructions: instructions.value,
    preset: preset.value,
    username: username.value,
    imapHost: imapHost.value,
    imapPort: Number(imapPort.value),
    imapTls: imapTls.checked,
    smtpHost: smtpHost.value,
    smtpPort: Number(smtpPort.value),
    smtpTls: smtpTls.checked,
    pollIntervalSec: Number(pollIntervalSec.value),
  });
  const syncAutonomousHint = () => {
    autonomousHint.hidden = !(decisionMode.value === 'autonomous' && enabled.checked && !instructions.value.trim());
  };
  syncAutonomousHint();
  const persistDraft = () => {
    syncAutonomousHint();
    emailFormDrafts.set(accountId, snapshotDraft());
  };
  for (const ctrl of [label, emailAddress, displayName, instructions, username, imapHost, imapPort, smtpHost, smtpPort, pollIntervalSec]) {
    ctrl.addEventListener('input', persistDraft);
  }
  for (const ctrl of [decisionMode, allowDirectSend, enabled, preset, imapTls, smtpTls]) {
    ctrl.addEventListener('change', persistDraft);
  }
  preset.onchange = () => {
    const p = emailPresets[preset.value];
    if (p) {
      imapHost.value = p.imapHost;
      imapPort.value = p.imapPort;
      imapTls.checked = p.imapTls;
      smtpHost.value = p.smtpHost;
      smtpPort.value = p.smtpPort;
      smtpTls.checked = p.smtpTls;
    } else {
      advanced.open = true;
    }
    persistDraft();
  };

  const oauthSection = el('details', null, 'account-details email-oauth-section');
  oauthSection.dataset.emailOauthSection = '';
  oauthSection.open = Boolean(
    initialMail.authType === 'oauth2'
    || oauthClients.google?.configured
    || oauthClients.microsoft?.configured
  );
  oauthSection.append(el('summary', t('高级选填：联动 Google / Microsoft 日历与云盘（OAuth / CLI）', 'Optional: Link Google / Microsoft calendar & drive (OAuth / CLI)')));
  editor.append(oauthSection);

  const onboarding = el('div', null, 'onboarding-card');
  onboarding.dataset.emailOnboarding = '';
  const grantedList = Array.isArray(mail.capabilities) ? mail.capabilities : [];
  const headLabel = mail.authType === 'oauth2' && mail.emailAddress
    ? t('已通过 OAuth 2.0 连接：', 'Connected via OAuth 2.0: ') + mail.emailAddress
    : t('Gmail / Outlook 网页授权与日历云盘联动（选填）', 'Gmail / Outlook OAuth & calendar/drive link (optional)');
  const subParts = [];
  if (grantedList.length) subParts.push(t('已授权：', 'Granted: ') + grantedList.map(capabilityShortLabel).join(' · '));
  if (mail.idleConnected) subParts.push(t('IMAP IDLE 实时推送已连接', 'IMAP IDLE connected'));
  if (mail.lastError) subParts.push(mail.lastError);
  if (!subParts.length) subParts.push(t('仅收发邮件直接用上方 16 位授权码即可，无需配置 OAuth；仅在需要联动 Google/Microsoft 日历或云盘时使用下方授权。', 'Use an app password above for IMAP mail; only use OAuth or local CLI below if you also need calendar or drive access.'));

  const capGroup = el('div', null, 'oauth-cap-row');
  capGroup.dataset.oauthCapabilities = '';
  const selectedCaps = new Set(grantedList.length ? grantedList : ['mail.read', 'calendar.read', 'drive.read']);
  const capInputs = new Map();
  for (const [capId, capLabel] of [
    ['mail.read', t('读邮件', 'Read mail')],
    ['calendar.read', t('查日历日程', 'Calendar')],
    ['drive.read', t('看云盘文档', 'Drive docs')],
    ['contacts.read', t('读联系人', 'Contacts')],
    ['mail.send', t('代发邮件（选填）', 'Send mail (optional)')],
  ]) {
    const chip = el('label', null, 'oauth-cap-chip');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = capId;
    cb.checked = selectedCaps.has(capId);
    cb.onchange = () => {
      if (cb.checked) selectedCaps.add(capId);
      else selectedCaps.delete(capId);
    };
    capInputs.set(capId, cb);
    chip.append(cb, el('span', capLabel));
    capGroup.append(chip);
  }

  const syncDecisionModeFields = () => {
    const readOnlyMode = decisionMode.value === 'read_only';
    displayName.parentElement.hidden = readOnlyMode;
    allowDirectSend.parentElement.hidden = readOnlyMode;
    syncAutonomousHint();
    if (readOnlyMode) {
      const sendCb = capInputs.get('mail.send');
      if (sendCb) {
        sendCb.checked = false;
        selectedCaps.delete('mail.send');
      }
    }
  };
  decisionMode.addEventListener('change', syncDecisionModeFields);
  syncDecisionModeFields();

  const actions = el('div', null, 'onboarding-actions');
  const cancelOAuthBtn = button(t('取消等待授权', 'Cancel sign-in'), async () => {
    await hub('workAccount', { action: 'cancel_email_oauth', ...targetAccountParam });
    cancelOAuthBtn.hidden = true;
    statusLine.textContent = t('已取消等待浏览器授权。', 'OAuth sign-in cancelled.');
  });
  cancelOAuthBtn.hidden = true;

  const oauthConfigDetails = el('details', null, 'account-details');
  oauthConfigDetails.dataset.emailOauthConfig = '';
  oauthConfigDetails.append(el('summary', t('Google / Microsoft OAuth 客户端配置', 'Google / Microsoft OAuth client setup')));

  const chosenCapabilitiesFor = provider => {
    const allowed = provider === 'microsoft'
      ? new Set(['mail.read', 'mail.send', 'calendar.read', 'calendar.write', 'drive.read'])
      : new Set(['mail.read', 'mail.send', 'calendar.read', 'calendar.write', 'drive.read', 'contacts.read']);
    const list = [...selectedCaps].filter(cap => allowed.has(cap));
    return list.length ? list : ['mail.read'];
  };

  const startProviderOAuth = async provider => {
    if (!oauthClients[provider]?.configured) {
      oauthSection.open = true;
      oauthConfigDetails.open = true;
      oauthProviderSel.value = provider;
      oauthProviderSel.dispatchEvent(new Event('change'));
      statusLine.textContent = t(
        '未配置自定义 OAuth Client ID：可直接在上方填写邮箱地址与应用专用密码直连，或接入本机 Google CLI；仅需联动日历或云盘时在底部填入自有 Client ID。',
        'No custom OAuth Client ID configured: use an app password above or local Google CLI directly, or enter your own Client ID below for calendar/drive scopes.'
      );
      return;
    }
    await hub('workAccount', {
      action: 'start_email_oauth',
      provider,
      capabilities: chosenCapabilitiesFor(provider),
      openIn: 'external',
      ...targetAccountParam,
    });
    cancelOAuthBtn.hidden = false;
    statusLine.textContent = t('已在系统默认浏览器打开授权页，请完成确认后返回此页。', 'Opened your default browser for sign-in; return here once approved.');
  };

  const googleBtn = button('', () => startProviderOAuth('google'), oauthClients.google?.configured ? 'primary' : '');
  googleBtn.dataset.oauthGoogle = '';
  googleBtn.append(icon('mail', 14), el('span', t('使用 Google 账号连接 Gmail', 'Connect Gmail with Google')));
  const msBtn = button('', () => startProviderOAuth('microsoft'), oauthClients.microsoft?.configured ? 'primary' : '');
  msBtn.dataset.oauthMicrosoft = '';
  msBtn.append(icon('mail', 14), el('span', t('使用 Microsoft 账号连接 Outlook', 'Connect Outlook with Microsoft')));
  actions.append(googleBtn, msBtn);
  if (mail.authType === 'oauth2' && mail.emailAddress && mail.decisionMode !== 'read_only' && !grantedList.includes('mail.send')) {
    const upgradeProvider = mail.preset === 'outlook' ? 'microsoft' : 'google';
    const upgradeBtn = button('', async () => {
      await hub('workAccount', { action: 'upgrade_scopes', provider: upgradeProvider, capabilities: ['mail.send'], openIn: 'external', ...targetAccountParam });
      cancelOAuthBtn.hidden = false;
      statusLine.textContent = t('已在系统默认浏览器打开发信权限增量授权页。', 'Opened browser for incremental send-mail authorization.');
    });
    upgradeBtn.dataset.upgradeMailSend = '';
    upgradeBtn.append(icon('key', 14), el('span', t('追加发信授权', 'Upgrade send scope')));
    actions.append(upgradeBtn);
  }
  actions.append(cancelOAuthBtn);
  onboarding.append(el('strong', headLabel), el('small', subParts.join(' · ')), capGroup, actions);
  oauthSection.append(onboarding, oauthConfigDetails);

  void hub('workAccount', { action: 'probe_cli', provider: 'google' }).then(probe => {
    if (!actions.isConnected || !probe?.loggedIn) return;
    oauthSection.open = true;
    const cliLabel = probe.login
      ? t('一键接入本机 Google CLI：', 'Connect local Google CLI: ') + probe.login
      : t('一键接入本机 Google CLI 账号', 'Connect local Google CLI');
    const cliBtn = button('', async () => {
      cliBtn.disabled = true;
      try {
        const res = await hub('workAccount', { action: 'connect_cli', provider: 'google', confirmed: true, ...targetAccountParam });
        statusLine.textContent = t('已接入本机 Google CLI 账号：', 'Connected local Google CLI: ') + (res?.login || probe.login || 'Google');
        await refresh();
      } finally {
        cliBtn.disabled = false;
      }
    }, 'primary');
    cliBtn.dataset.connectGoogleCli = '';
    cliBtn.append(icon('check', 14), el('span', cliLabel));
    actions.prepend(cliBtn);
  }).catch(() => {});

  const oauthProviderSel = d.field(t('OAuth 服务商', 'OAuth provider'), 'google', 'text', [
    ['google', 'Google (Gmail)'],
    ['microsoft', 'Microsoft (Outlook)'],
  ]);
  const oauthClientId = d.field(t('OAuth Client ID', 'OAuth Client ID'), '');
  const oauthClientSecret = d.field(t('OAuth Client Secret（选填）', 'OAuth Client Secret (optional)'), '', 'password');
  const oauthTenant = d.field(t('Microsoft 账号范围', 'Microsoft tenant'), 'consumers', 'text', [
    ['consumers', t('个人 Microsoft 账号（outlook.com / hotmail.com）', 'Personal Microsoft accounts')],
    ['common', t('个人与组织工作账号（common）', 'Personal & work accounts (common)')],
  ]);
  const oauthStatusHint = el('small', '', 'notice');
  const syncOAuthConfigHint = () => {
    const p = oauthProviderSel.value;
    const st = oauthClients[p];
    oauthTenant.parentElement.hidden = p !== 'microsoft';
    oauthStatusHint.textContent = st?.configured
      ? t('当前状态：已配置', 'Configured') + ' (' + (st.source === 'builtin' ? t('内置预置', 'Built-in') : t('自定义', 'Custom')) + (st.clientIdHint ? ' · ' + st.clientIdHint : '') + ')'
      : t('当前状态：未配置 Client ID', 'Not configured');
  };
  oauthProviderSel.onchange = syncOAuthConfigHint;
  syncOAuthConfigHint();
  const saveMailOAuthBtn = button(t('保存 OAuth 配置', 'Save OAuth client'), async () => {
    const provider = oauthProviderSel.value;
    const res = await hub('workAccount', {
      action: 'save_email_oauth_client',
      provider,
      clientId: oauthClientId.value.trim(),
      ...(oauthClientSecret.value.trim() ? { clientSecret: oauthClientSecret.value.trim() } : {}),
      ...(provider === 'microsoft' ? { tenant: oauthTenant.value } : {}),
    });
    if (res?.oauthClients) oauthClients = res.oauthClients;
    oauthClientId.value = '';
    oauthClientSecret.value = '';
    syncOAuthConfigHint();
    statusLine.textContent = t('已保存 OAuth 客户端配置，可直接点击上方按钮一键授权。', 'OAuth client saved.');
  }, 'inline-link-btn');
  for (const node of [oauthProviderSel.parentElement, oauthStatusHint, oauthClientId.parentElement, oauthClientSecret.parentElement, oauthTenant.parentElement, saveMailOAuthBtn]) {
    oauthConfigDetails.append(node);
  }

  let resolveTimer;
  let resolveSeq = 0;
  d.registerCleanup(() => clearTimeout(resolveTimer));
  async function detectEmailProvider({ autoOpen = false } = {}) {
    const addr = emailAddress.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(addr)) {
      renderTipTriggerIdle();
      setPopoverOpen(false);
      return;
    }
    const seq = ++resolveSeq;
    try {
      const resolved = await hub('workAccount', { action: 'resolve_email_provider', emailAddress: addr });
      if (seq !== resolveSeq || !providerTip.isConnected) return;
      if (!resolved) {
        tipTrigger.className = 'email-tip-trigger is-custom';
        const customLabel = t('自定义域名 · 请核对下方端口', 'Custom domain · Check ports below');
        tipTrigger.setAttribute('aria-label', customLabel);
        tipTrigger.title = customLabel;
        tipTrigger.replaceChildren(icon('info', 12), el('span', customLabel));
        providerTip.replaceChildren(el('span', t('未自动识别该企业/自建域名，请在下方展开「自定义服务器与端口」填写参数。', 'Custom domain detected; expand server settings below.')));
        advanced.open = true;
        if (autoOpen) setPopoverOpen(true, { pin: true });
        return;
      }
      imapHost.value = resolved.imapHost;
      imapPort.value = resolved.imapPort;
      imapTls.checked = resolved.imapTls;
      smtpHost.value = resolved.smtpHost;
      smtpPort.value = resolved.smtpPort;
      smtpTls.checked = resolved.smtpTls;
      preset.value = inferPresetFromDomain(resolved.domain);
      preset.dispatchEvent(new Event('change'));
      advanced.open = false;

      tipTrigger.className = 'email-tip-trigger is-matched';
      const matchedLabel = t('已匹配 ', 'Matched ') + resolved.domain + ' · ' + t('获取授权码', 'Get code');
      tipTrigger.setAttribute('aria-label', matchedLabel);
      tipTrigger.title = matchedLabel;
      tipTrigger.replaceChildren(icon('check', 12), el('span', matchedLabel));

      const head = el('div', null, 'provider-tip-head');
      head.append(el('strong', t('已自动匹配邮件服务参数：', 'Auto-configured mail server: ') + resolved.domain));
      if (resolved.settingsUrl) {
        const tipActions = el('div', null, 'provider-tip-actions');
        if (openBrowserUrl) {
          const goBtn = button('', () => {
            setPopoverOpen(false);
            persistDraft();
            showMailCodeAssist?.({
              accountId,
              isNew,
              draft: snapshotDraft(),
              domain: resolved.domain,
              instructions: resolved.instructions || '',
              settingsUrl: resolved.settingsUrl,
            });
            openBrowserUrl(resolved.settingsUrl);
          }, 'inline-link-btn');
          goBtn.dataset.openMailSettings = '';
          goBtn.append(icon('external', 12), el('span', t('去官方页面获取授权码', 'Get app password')));
          tipActions.append(goBtn);
        }
        if (openExternalUrl) {
          const extBtn = button('', () => {
            setPopoverOpen(false);
            persistDraft();
            openExternalUrl(resolved.settingsUrl);
          }, 'inline-link-btn');
          extBtn.dataset.openMailSettingsExternal = '';
          extBtn.append(el('span', t('默认浏览器打开', 'Open externally')));
          tipActions.append(extBtn);
        }
        if (tipActions.childElementCount) head.append(tipActions);
      }
      providerTip.replaceChildren(head);
      if (resolved.instructions) providerTip.append(el('span', resolved.instructions));
      if (autoOpen && !password.value.trim() && !mail.hasPassword && mail.authType !== 'oauth2') {
        setPopoverOpen(true, { pin: true });
      }
    } catch {
      /* ignore transient resolve errors */
    }
  }
  emailAddress.addEventListener('input', () => {
    clearTimeout(resolveTimer);
    resolveTimer = setTimeout(() => { void detectEmailProvider({ autoOpen: true }); }, 350);
  });
  emailAddress.addEventListener('blur', () => { void detectEmailProvider({ autoOpen: true }); });
  if (initialMail.emailAddress) void detectEmailProvider({ autoOpen: false });
  if (target?.focusPassword) queueMicrotask(() => password.focus());

  editor.append(statusLine);
  d.finish(
    d.save(async () => {
      await hub('workAccount', {
        action: 'save_email',
        accountId,
        label: label.value,
        enabled: enabled.checked,
        preset: preset.value,
        emailAddress: emailAddress.value,
        displayName: displayName.value,
        username: username.value,
        ...(password.value.trim() ? { password: password.value.trim() } : {}),
        decisionMode: decisionMode.value,
        allowDirectSend: allowDirectSend.checked,
        instructions: instructions.value,
        imapHost: imapHost.value,
        imapPort: Number(imapPort.value),
        imapTls: imapTls.checked,
        smtpHost: smtpHost.value,
        smtpPort: Number(smtpPort.value),
        smtpTls: smtpTls.checked,
        pollIntervalSec: Number(pollIntervalSec.value),
      });
      emailFormDrafts.delete(accountId);
      showMailCodeAssist?.(null);
    }, () => openHubSettings('accounts')),
    button(t('测试收发连接', 'Test IMAP & SMTP'), async () => {
      statusLine.textContent = t('正在测试邮箱连接…', 'Testing mailbox connection…');
      const res = await hub('workAccount', {
        action: 'test_email',
        accountId,
        decisionMode: decisionMode.value,
        emailAddress: emailAddress.value,
        username: username.value,
        ...(password.value.trim() ? { password: password.value.trim() } : {}),
        imapHost: imapHost.value,
        imapPort: Number(imapPort.value),
        imapTls: imapTls.checked,
        smtpHost: smtpHost.value,
        smtpPort: Number(smtpPort.value),
        smtpTls: smtpTls.checked,
      });
      const countText = typeof res.exists === 'number' ? ' (' + res.exists + ')' : '';
      statusLine.textContent = res.smtpOk === false
        ? t('IMAP 只读连接正常', 'IMAP read-only connection verified') + countText
        : t('IMAP 与 SMTP 均连接正常', 'IMAP & SMTP verified') + countText;
    }, 'footer-action'),
    ...(isConfiguredExisting ? [button(t('移除此邮箱', 'Remove mailbox'), () => confirmAction(
      t('移除此工作邮箱及其已加密保存的凭据？', 'Remove this work mailbox and its encrypted credentials?'),
      async () => {
        await hub('workAccount', { action: 'delete_email', accountId });
        emailFormDrafts.delete(accountId);
        showMailCodeAssist?.(null);
      },
      () => openHubSettings('accounts'),
    ), 'danger-btn')] : mail.hasPassword ? [button(t('清除已存授权码', 'Clear saved password'), () => confirmAction(
      t('清除已加密保存的邮箱授权码？', 'Clear the saved email app password?'),
      () => hub('workAccount', { action: 'save_email', accountId, enabled: false, clearPassword: true }),
    ), 'danger-btn')] : [])
  );
}

export function editProposalModal(proposal, onDone, initialSelectedIds) {
  const isGithub = proposal.channel === 'github';
  const isCompose = proposal.kind === 'email_compose';
  const isExtension = proposal.kind === 'extension_action' || String(proposal.channel ?? '').startsWith('extension:');
  const titleText = isGithub
    ? t('审查处理 PR', 'Handle PR')
    : isCompose
      ? t('编辑并发送新邮件', 'Edit & send email')
      : isExtension
        ? t('编辑提案草稿并确认', 'Edit proposal draft')
        : t('编辑并发送回信', 'Edit & send reply');
  const d = dialog(titleText);
  editor.append(el('p', proposal.title, 'routine-meta'));
  if (isGithub) {
    const action = d.field(t('执行操作', 'Action'), proposal.recommendedAction ?? 'comment', 'text', [
      ['merge', t('同意并合并 PR', 'Merge pull request')],
      ['approve', t('Approve 通过', 'Approve')],
      ['comment', t('仅发表评论', 'Comment only')],
      ['close', t('关闭 PR', 'Close pull request')],
    ]);
    const method = d.field(t('合并方式', 'Merge method'), proposal.github?.mergeMethod ?? 'squash', 'text', [
      ['squash', 'Squash and merge'],
      ['merge', 'Create a merge commit'],
      ['rebase', 'Rebase and merge'],
    ]);
    const comment = d.field(t('审查附言（选填）', 'Review comment'), proposal.github?.commentBody ?? '', 'textarea');
    action.onchange = () => { method.parentElement.hidden = action.value !== 'merge'; };
    action.onchange();
    d.finish(button(t('确认执行', 'Execute'), async () => {
      await hub('resolveWorkProposal', {
        id: proposal.id,
        action: action.value,
        mergeMethod: method.value,
        commentBody: comment.value,
      });
      editor.close();
      await onDone?.();
    }, 'primary'));
    return;
  }

  const orig = proposal.editableDraft;
  const draftControls = {};
  const customFieldControls = [];
  if (orig && typeof orig === 'object') {
    if (Object.hasOwn(orig, 'to')) {
      draftControls.to = d.field(t('收件人', 'To'), orig.to ?? '', 'email');
      draftControls.to.dataset.proposalField = 'to';
    }
    if (Object.hasOwn(orig, 'cc')) {
      draftControls.cc = d.field(t('抄送（选填）', 'CC (optional)'), orig.cc ?? '', 'text');
      draftControls.cc.dataset.proposalField = 'cc';
    }
    if (Object.hasOwn(orig, 'subject')) {
      draftControls.subject = d.field(t('邮件主题', 'Subject'), orig.subject ?? '', 'text');
      draftControls.subject.dataset.proposalField = 'subject';
    }
    if (Object.hasOwn(orig, 'body')) {
      draftControls.body = d.field(isCompose ? t('邮件正文', 'Email body') : t('正文内容', 'Body'), orig.body ?? '', 'textarea');
      draftControls.body.dataset.proposalField = 'body';
      attachRichExpandButton(draftControls.body, proposal.title, async nextVal => {
        draftControls.body.value = nextVal;
      });
    }
    if (Array.isArray(orig.fields)) {
      for (const f of orig.fields) {
        const ctrl = d.field(f.label, f.value ?? '', f.multiline ? 'textarea' : 'text');
        ctrl.dataset.proposalCustomField = f.key;
        customFieldControls.push({ meta: f, ctrl });
      }
    }
  } else {
    editor.append(el('small', t('收件人：', 'To: ') + (proposal.email?.replyTo || proposal.email?.from || ''), 'notice'));
    draftControls.body = d.field(t('回复正文', 'Reply body'), proposal.email?.draftBody ?? '', 'textarea');
    draftControls.body.dataset.proposalField = 'body';
  }

  let selectedBatchIds = Array.isArray(initialSelectedIds) ? new Set(initialSelectedIds) : null;
  if (Array.isArray(proposal.batchItems) && proposal.batchItems.length) {
    if (!selectedBatchIds) {
      selectedBatchIds = new Set(
        Array.isArray(proposal.selectedItemIds)
          ? proposal.selectedItemIds
          : proposal.batchItems.filter(it => it.defaultSelected !== false).map(it => it.id)
      );
    }
    const batchWrap = el('div', null, 'proposal-batch-list');
    batchWrap.append(el('small', t('选择要放行执行的条目：', 'Select items to execute:'), 'notice'));
    for (const item of proposal.batchItems) {
      const row = el('label', null, 'proposal-batch-row');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = selectedBatchIds.has(item.id);
      cb.dataset.batchItem = item.id;
      cb.onchange = () => {
        if (cb.checked) selectedBatchIds.add(item.id);
        else selectedBatchIds.delete(item.id);
      };
      const textWrap = el('span', null, 'proposal-batch-meta');
      textWrap.append(el('strong', item.label));
      if (item.detail) textWrap.append(el('small', item.detail));
      row.append(cb, textWrap);
      batchWrap.append(row);
    }
    editor.append(batchWrap);
  }

  const submitLabel = isCompose
    ? t('确认发送', 'Send email')
    : isExtension
      ? (proposal.actionLabel || t('确认执行', 'Confirm'))
      : t('发送回复', 'Send reply');
  d.finish(button(submitLabel, async () => {
    const resolveAction = isCompose || isExtension ? 'confirm' : 'reply';
    const payload = { id: proposal.id, action: resolveAction };
    if (orig && typeof orig === 'object') {
      const draftPatch = {};
      for (const key of ['to', 'cc', 'subject', 'body']) {
        if (Object.hasOwn(orig, key) && draftControls[key]) draftPatch[key] = draftControls[key].value;
      }
      if (customFieldControls.length) {
        draftPatch.fields = customFieldControls.map(({ meta, ctrl }) => ({
          key: meta.key,
          label: meta.label,
          value: ctrl.value,
          ...(meta.multiline !== undefined ? { multiline: meta.multiline } : {}),
        }));
      }
      payload.draftPatch = draftPatch;
    }
    if (resolveAction === 'reply' && draftControls.body) {
      payload.draftBody = draftControls.body.value;
    }
    if (selectedBatchIds) {
      payload.selectedItemIds = [...selectedBatchIds];
    }
    await hub('resolveWorkProposal', payload);
    editor.close();
    await onDone?.();
  }, 'primary'));
}

export function openChaptersModal(contact) {
  const targetSessionId = contact?.historyOf || contact?.sessionId;
  const d = dialog((contact?.name ?? snapshot.profile.nickname) + t(' · 历史篇章', ' · Chapters'));
  const slot = el('div', null, 'archive-list');
  slot.append(el('p', t('正在读取历史篇章…', 'Loading chapters…'), 'empty-note'));
  editor.append(slot);
  d.finish(button(t('管理归档与回收站', 'Open Archive & Trash'), () => openHubSettings('archive'), 'footer-action'));
  void hub('chapters', targetSessionId ? { sessionId: targetSessionId } : {}).then(list => {
    if (!slot.isConnected) return;
    slot.replaceChildren();
    const items = Array.isArray(list) ? list : [];
    if (!items.length) {
      slot.append(el('p', t('暂无历史归档篇章', 'No archived chapters yet'), 'empty-note'));
      return;
    }
    for (const ch of items) {
      const row = button('', async () => {
        const opened = await hub('openChapter', { id: ch.id });
        await openThread(opened.sessionId, {
          ...ch,
          avatar: contact?.avatar ?? snapshot.profile.avatar,
          historyOf: targetSessionId,
        });
      }, 'settings-row');
      row.append(
        el('strong', ch.title || t('未命名篇章', 'Untitled chapter')),
        el('small', new Date(ch.updatedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
        icon('chevron', 16)
      );
      slot.append(row);
    }
  }).catch(showError);
}

function mountBrowserSitesSection(container, d, initialSitesPromise) {
  container.append(el('h3', t('内置浏览器网页登录态（扫码即用 · 支持社交平台与网页邮箱）', 'Built-in browser sessions (QR sign-in for social & webmail)'), 'hub-section-heading'));

  const listWrap = el('div', null, 'browser-site-list');
  listWrap.dataset.browserSites = '';
  listWrap.append(el('p', t('正在检测内置浏览器站点登录态…', 'Checking browser site sessions…'), 'empty-note'));
  container.append(listWrap);

  const addToggle = button(t('+ 添加自定义巡检站点', '+ Add custom site'), () => {
    addForm.hidden = !addForm.hidden;
    if (!addForm.hidden) urlInput.focus();
  }, 'inline-link-btn');
  const addForm = el('div', null, 'inline-add-row');
  addForm.hidden = true;
  const nameInput = el('input');
  nameInput.placeholder = t('站点名称（选填，如：B站创作者后台）', 'Site name (optional)');
  const urlInput = el('input');
  urlInput.type = 'url';
  urlInput.placeholder = 'https://...';
  const addSubmit = button(t('添加站点', 'Add site'), async () => {
    await hub('browserSites', { action: 'add_custom', url: urlInput.value.trim(), name: nameInput.value.trim() || undefined });
    nameInput.value = '';
    urlInput.value = '';
    addForm.hidden = true;
    await loadSites();
  }, 'primary');
  addForm.append(nameInput, urlInput, addSubmit);
  container.append(addToggle, addForm);

  async function loadSites(pendingPromise) {
    try {
      const res = await (pendingPromise ?? hub('browserSites', { action: 'list' }));
      if (!listWrap.isConnected) return;
      const items = res?.items ?? [];
      listWrap.replaceChildren();
      if (!items.length) {
        listWrap.append(el('p', t('暂无站点', 'No sites configured'), 'empty-note'));
        return;
      }
      for (const site of items) {
        const row = el('div', null, 'browser-site-row');
        row.dataset.siteId = site.id;
        const meta = el('div', null, 'browser-site-meta');
        meta.append(el('strong', site.name), el('small', site.domain));
        const companionReady = Boolean(site.companionTabAvailable);
        const pillText = companionReady
          ? (site.hasSessionCookies
            ? t('主力浏览器已就绪 · 内置已登录', 'Companion ready · Built-in signed in')
            : t('主力浏览器已就绪', 'Companion tab ready'))
          : (site.hasSessionCookies ? t('已存登录态', 'Signed in') : t('未登录', 'Not signed in'));
        const pill = el('span', pillText, 'site-status-pill' + (companionReady ? ' is-companion' : ''));
        pill.dataset.connected = String(Boolean(site.hasSessionCookies || companionReady));
        if (companionReady) pill.dataset.companionReady = 'true';
        const acts = el('div', null, 'site-actions');
        acts.append(button(
          site.hasSessionCookies ? t('打开', 'Open') : companionReady ? t('内置登录', 'Built-in sign in') : t('去登录', 'Sign in'),
          async () => {
          await hub('browserSites', { action: 'open_login', id: site.id });
          editor.close();
          openBrowserPane?.();
        }));
        if (site.hasSessionCookies) {
          acts.append(button(t('清除', 'Clear'), async () => {
            await hub('browserSites', { action: 'clear_site', id: site.id });
            await loadSites();
          }));
        }
        if (site.custom) {
          acts.append(button(t('移除', 'Remove'), async () => {
            await hub('browserSites', { action: 'remove_custom', id: site.id });
            await loadSites();
          }));
        }
        row.append(meta, pill, acts);
        listWrap.append(row);
      }
    } catch {
      if (listWrap.isConnected) {
        listWrap.replaceChildren(el('p', t('内置浏览器未就绪，暂无法读取站点登录态。', 'Browser session status unavailable.'), 'empty-note'));
      }
    }
  }
  void loadSites(initialSitesPromise);

  let lastCompanionSig = null;
  const onHostEvent = ({ detail: data }) => {
    if (!listWrap.isConnected) return;
    if (data?.channel !== 'hbs:workbench-changed') return;
    if (data.capability === 'browserV1' && data.value?.type === 'state') {
      const sig = JSON.stringify(data.value.value?.companion ?? null);
      if (sig !== lastCompanionSig) {
        lastCompanionSig = sig;
        void loadSites();
      }
    } else if (data.capability === 'assistantHubV1' && data.value?.changed) {
      void loadSites();
    }
  };
  window.addEventListener('secretary-host', onHostEvent);
  d?.registerCleanup(() => window.removeEventListener('secretary-host', onHostEvent));
}

function mountArchiveTab(container) {
  let filter = 'all';
  let query = '';
  let loadSeq = 0;

  container.append(el('h3', t('归档篇章与回收站', 'Archived chapters & recycle bin'), 'hub-section-heading'));

  // Hidden plugin-contributed specialists recovery
  const activeSpecIds = new Set((snapshot.specialists ?? []).map(s => s.id));
  const hiddenContributed = [];
  for (const owner of snapshot.contributions ?? []) {
    for (const member of owner.specialists ?? []) {
      const fullId = owner.packageId + '/' + member.id;
      if (!activeSpecIds.has(fullId)) hiddenContributed.push({ id: fullId, name: member.name, packageId: owner.packageId });
    }
  }
  if (hiddenContributed.length) {
    const restoreWrap = el('div', null, 'onboarding-card');
    restoreWrap.append(el('strong', t('已停用的插件分身', 'Hidden plugin specialists')));
    for (const item of hiddenContributed) {
      const line = el('div', null, 'archive-row-head');
      line.append(
        el('span', item.name + ' · ' + item.packageId),
        button(t('重新启用', 'Restore'), async () => {
          await hub('restoreContributedSpecialist', { id: item.id });
          await refresh();
          openHubSettings('archive');
        }, 'inline-link-btn')
      );
      restoreWrap.append(line);
    }
    container.append(restoreWrap);
  }

  const toolbar = el('div', null, 'archive-toolbar');
  const filters = el('div', null, 'archive-filters');
  const search = el('input');
  search.type = 'search';
  search.placeholder = t('搜索联系人或篇章标题…', 'Search contacts or chapters…');
  search.setAttribute('aria-label', search.placeholder);
  const emptyTrashBtn = button(t('清空回收站', 'Empty trash'), () => confirmAction(
    t('清空回收站？消息和附件将永久删除。独立委托仍会保留，原文引用将失效。要同时取消委托，请逐条删除会话。', 'Empty trash? Messages and attachments will be permanently deleted. Follow-ups remain, with source links unavailable. Delete sessions individually to cancel follow-ups too.'),
    () => hub('emptyLifecycleTrash'),
    () => openHubSettings('archive')
  ), 'danger-btn');
  emptyTrashBtn.hidden = true;

  const filterButtons = [];
  for (const [key, label] of [
    ['all', t('全部', 'All')],
    ['archived', t('已归档', 'Archived')],
    ['trashed', t('回收站', 'Trash')],
  ]) {
    const btn = button(label, () => {
      filter = key;
      for (const [k, node] of filterButtons) node.setAttribute('aria-pressed', String(k === filter));
      void loadList();
    });
    btn.setAttribute('aria-pressed', String(key === filter));
    filterButtons.push([key, btn]);
    filters.append(btn);
  }
  filters.append(emptyTrashBtn);
  toolbar.append(filters, search);
  container.append(toolbar);

  const listWrap = el('div', null, 'archive-list');
  listWrap.dataset.archiveList = '';
  container.append(listWrap);

  const kindLabel = kind => ({ chief: t('主秘书', 'Chief'), specialist: t('分身', 'Specialist'), topic: t('事项', 'Topic') })[kind] ?? kind;

  async function loadList() {
    const seq = ++loadSeq;
    listWrap.replaceChildren(el('p', t('正在读取归档与回收站…', 'Loading sessions…'), 'empty-note'));
    try {
      const res = await hub('listLifecycleSessions', { filter, ...(query.trim() ? { query: query.trim() } : {}) });
      if (seq !== loadSeq || !listWrap.isConnected) return;
      const items = res?.items ?? [];
      emptyTrashBtn.hidden = !items.some(item => item.state === 'trashed');
      listWrap.replaceChildren();
      if (!items.length) {
        listWrap.append(el('p', t('暂无符合条件的归档或回收站会话', 'No archived or trashed sessions found'), 'empty-note'));
        return;
      }
      for (const item of items) {
        const card = el('div', null, 'archive-row');
        card.dataset.lifecycleSession = item.sessionId;
        const head = el('div', null, 'archive-row-head');
        const stateBadge = el('span', item.state === 'trashed' ? t('回收站', 'Trash') : t('已归档', 'Archived'), 'doc-badge');
        head.append(el('strong', item.contactName + (item.title && item.title !== item.contactName ? ' · ' + item.title : '')), stateBadge);
        const meta = el('div', null, 'archive-row-meta');
        meta.append(
          el('span', kindLabel(item.contactKind)),
          el('span', t(item.messageCount + ' 条消息', item.messageCount + ' msgs')),
          el('time', new Date(item.updatedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
        );
        card.append(head, meta);
        if (item.lastPreview) card.append(el('p', item.lastPreview, 'archive-row-preview'));
        const rowActions = el('div', null, 'archive-row-actions');
        if (item.state === 'archived') {
          rowActions.append(button(t('回看', 'View'), async () => {
            const opened = await hub('openChapter', { id: item.sessionId });
            await openThread(opened.sessionId, {
              id: item.sessionId,
              title: item.title || item.contactName,
              avatar: snapshot.profile.avatar,
            });
          }));
        }
        rowActions.append(button(item.canRestoreContact ? t('恢复对话', 'Restore chat') : t('恢复到归档', 'Restore'), async () => {
          await hub('restoreLifecycleSession', { sessionId: item.sessionId });
          await refresh();
          await loadList();
        }));
        rowActions.append(button(t('彻底删除', 'Delete permanently'), () => followUp.deleteSource(item), 'danger-btn'));
        card.append(rowActions);
        listWrap.append(card);
      }
    } catch (error) {
      if (seq === loadSeq && listWrap.isConnected) showError(error);
    }
  }

  let searchTimer;
  search.oninput = () => {
    query = search.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void loadList(); }, 220);
  };
  void loadList();
}

function defaultProactiveConfig() {
  const existing = snapshot?.proactiveResearch ?? snapshot?.profile?.proactiveResearch;
  return {
    enabled: Boolean(existing?.enabled),
    pollIntervalSec: Number.isSafeInteger(existing?.pollIntervalSec) && existing.pollIntervalSec >= 1 ? existing.pollIntervalSec : 300,
    sources: {
      email: { enabled: existing?.sources?.email?.enabled !== false },
      github: { enabled: existing?.sources?.github?.enabled !== false },
      calendar: { enabled: existing?.sources?.calendar?.enabled !== false },
    },
    ...(existing?.quietHours ? { quietHours: { ...existing.quietHours } } : {}),
  };
}

export function mountSleepNoticeBanner(container) {
  if (!snapshot?.sleepNoticePending) return;
  const card = el('div', null, 'sleep-notice-card');
  card.dataset.sleepNotice = '';
  const body = el('div', null, 'sleep-notice-body');
  body.append(
    el('strong', t('本地后台巡检说明', 'Local background checks')),
    el('p', t('鸿宝书在电脑开机联网时替你后台巡检；休眠或关机期间错过的检查会在唤醒且网络稳定后自动合并补查一次。', 'Checks run while this computer is awake and online. Missed runs coalesce into one catch-up check after wake once the network settles.'))
  );
  const actions = el('div', null, 'onboarding-actions');
  if (!snapshot.autostart) {
    actions.append(button(t('开启开机自启', 'Launch at login'), async () => {
      await hub('setDevice', { device: 'autostart', enabled: true });
      await hub('acknowledgeSleepNotice');
      snapshot.sleepNoticePending = false;
      card.remove();
      await refresh();
      showNotice(t('已开启开机自动启动', 'Launch at login enabled'));
    }, 'primary'));
  }
  const ackBtn = button(t('知道了', 'Got it'), async () => {
    await hub('acknowledgeSleepNotice');
    snapshot.sleepNoticePending = false;
    card.remove();
    await refresh();
  });
  ackBtn.dataset.ackSleepNotice = '';
  actions.append(ackBtn);
  card.append(icon('info', 16), body, actions);
  container.append(card);
}

function mountIntentSuggestionsSection(container) {
  const host = el('section', null, 'intent-suggestions-section');
  host.dataset.intentSuggestions = '';
  container.append(host);
  void hub('intentSuggestions').then(res => {
    if (!host.isConnected) return;
    const items = res?.items ?? [];
    if (!items.length) return;
    host.append(el('h3', t('想让我替你留意什么', 'Suggested things to watch'), 'hub-section-heading'));
    for (const item of items) {
      const card = el('div', null, 'intent-card');
      card.dataset.intentId = item.intentId;
      const head = el('div', null, 'intent-card-head');
      head.append(el('strong', item.title), el('span', item.checkedScope, 'doc-badge'));
      const boundary = el('small', item.boundary, 'intent-card-boundary');
      const previewHost = el('div', null, 'intent-dryrun-preview');
      previewHost.hidden = true;
      const actions = el('div', null, 'onboarding-actions');

      const tryBtn = button(t('先试查一次', 'Try once (dry-run)'), async () => {
        tryBtn.disabled = true;
        previewHost.hidden = false;
        previewHost.replaceChildren(el('p', t('正在只读试查（不会创建后台任务）…', 'Running bounded read-only preview…'), 'empty-note'));
        try {
          const preview = await hub('dryRunIntent', {
            intentId: item.intentId,
            source: item.source,
            ...(item.siteId ? { siteId: item.siteId } : {}),
          });
          if (!previewHost.isConnected) return;
          previewHost.dataset.dryRunResult = preview?.status ?? 'unavailable';
          previewHost.replaceChildren();
          if (preview?.status !== 'verified') {
            const headRow = el('div', null, 'dryrun-head');
            const badge = el('span', t('未检查', 'Unavailable'), 'doc-run-badge');
            badge.dataset.outcome = 'unavailable';
            headRow.append(badge, el('strong', preview?.checkedScope || item.checkedScope));
            previewHost.append(headRow, el('p', preview?.unavailableReason || t('当前来源暂不可用，未执行检查。', 'Source unavailable; not checked.'), 'dryrun-note'));
            return;
          }
          const notifyList = preview.wouldNotify ?? [];
          const skippedCount = preview.skipped?.count ?? 0;
          const headRow = el('div', null, 'dryrun-head');
          const badge = el('span', t('试查完成', 'Preview ready'), 'doc-run-badge');
          badge.dataset.outcome = notifyList.length ? 'reported' : 'unchanged';
          headRow.append(badge, el('strong', t(
            '抽检 ' + (preview.totalSampled ?? 0) + ' 条 · 将提醒 ' + notifyList.length + ' 条 · 略过噪音 ' + skippedCount + ' 条',
            'Sampled ' + (preview.totalSampled ?? 0) + ' · ' + notifyList.length + ' would notify · ' + skippedCount + ' skipped'
          )));
          previewHost.append(headRow);
          if (notifyList.length) {
            const ul = el('ul', null, 'dryrun-list');
            for (const hit of notifyList.slice(0, 5)) {
              const li = el('li');
              li.append(el('strong', hit.title), el('span', ' — ' + (hit.why || hit.summary)));
              ul.append(li);
            }
            previewHost.append(ul);
          } else {
            previewHost.append(el('p', t('当前没有需要打扰你的紧急或相关条目。', 'No urgent or relevant items need attention right now.'), 'dryrun-note'));
          }
          if (preview.skipped?.categories?.length) {
            previewHost.append(el('small', t('已略过类别：', 'Skipped: ') + preview.skipped.categories.join('、'), 'dryrun-skipped'));
          }
        } catch (error) {
          if (previewHost.isConnected) {
            previewHost.replaceChildren(el('p', error?.message || t('试查失败', 'Preview failed'), 'notice'));
          }
        } finally {
          tryBtn.disabled = false;
        }
      });
      tryBtn.dataset.dryRunBtn = '';

      const enableBtn = button(t('直接启用', 'Enable'), async () => {
        if (item.source === 'email' || item.source === 'github' || item.source === 'calendar') {
          const next = defaultProactiveConfig();
          next.enabled = true;
          next.sources[item.source] = { enabled: true };
          await hub('updateProfile', { proactiveResearch: next });
          await refresh();
          showNotice(t('已启用后台只读留意：', 'Background watch enabled: ') + item.title);
          openHubSettings(drawerTab);
          return;
        }
        routineForm({
          title: item.title,
          prompt: t('只读核查「' + item.title + '」并仅在发现实质变化时汇报。', 'Inspect "' + item.title + '" read-only and report substantive changes only.'),
          watchMode: true,
          authority: { readOnly: true },
          suggestedTiming: { kind: 'interval', everyMs: 3600000 },
        });
      }, 'primary');
      enableBtn.dataset.enableIntentBtn = '';

      actions.append(tryBtn, enableBtn);
      card.append(head, boundary, actions, previewHost);
      host.append(card);
    }
  }).catch(() => {});
}

function mountProactiveSettingsSection(container, registerCleanup) {
  const state = snapshot?.proactiveResearch ?? defaultProactiveConfig();
  const card = el('section', null, 'proactive-settings-card');
  card.dataset.proactiveCard = '';
  const saveProactive = async mutate => {
    const next = defaultProactiveConfig();
    mutate(next);
    await hub('updateProfile', { proactiveResearch: next });
    snapshot.proactiveResearch = {
      ...state,
      ...next,
      sources: {
        email: { ...(state.sources?.email ?? {}), ...next.sources.email },
        github: { ...(state.sources?.github ?? {}), ...next.sources.github },
        calendar: { ...(state.sources?.calendar ?? {}), ...next.sources.calendar },
      },
    };
    await refresh();
  };

  const headRow = el('label', null, 'proactive-master-row');
  const headText = el('span', null, 'proactive-master-text');
  headText.append(
    el('strong', t('主动研究（后台只读留意）', 'Proactive research (read-only)')),
    el('small', t('仅按游标读取增量，同时满足「可信变化 + 关联记忆 + 需决策」才提醒，绝不自动外发。', 'Cursor-gated read-only checks. Notifies only when credible, relevant to memory, and actionable.'))
  );
  const masterToggle = el('input');
  masterToggle.type = 'checkbox';
  masterToggle.checked = Boolean(state.enabled);
  masterToggle.dataset.proactiveToggle = '';
  masterToggle.onchange = async () => {
    try {
      await saveProactive(cfg => { cfg.enabled = masterToggle.checked; });
      sourceList.dataset.disabled = String(!masterToggle.checked);
    } catch (error) {
      masterToggle.checked = !masterToggle.checked;
      showError(error);
    }
  };
  headRow.append(headText, masterToggle);
  card.append(headRow);

  const sourceList = el('div', null, 'proactive-source-list');
  sourceList.dataset.disabled = String(!state.enabled);
  for (const [id, label] of [
    ['email', t('工作邮箱', 'Work email')],
    ['github', t('托管 GitHub 仓库', 'GitHub repos')],
    ['calendar', t('日程日历', 'Calendar')],
  ]) {
    const meta = state.sources?.[id] ?? { enabled: true };
    const row = el('label', null, 'proactive-source-row');
    const info = el('span', null, 'proactive-source-info');
    const statusText = meta.status === 'unavailable'
      ? t('未检查 · ', 'Unavailable · ') + (meta.lastError || t('来源不可用', 'Source unavailable'))
      : meta.lastCheckedAt
        ? t('最近核查 ', 'Checked ') + new Date(meta.lastCheckedAt).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : t('待命', 'Ready');
    const statusEl = el('small', statusText, meta.status === 'unavailable' ? 'status-warn' : '');
    info.append(el('strong', label), statusEl);
    const toggle = el('input');
    toggle.type = 'checkbox';
    toggle.checked = meta.enabled !== false;
    toggle.dataset.proactiveSource = id;
    toggle.onchange = async () => {
      try {
        await saveProactive(cfg => { cfg.sources[id] = { enabled: toggle.checked }; });
      } catch (error) {
        toggle.checked = !toggle.checked;
        showError(error);
      }
    };
    row.append(info, toggle);
    sourceList.append(row);
  }
  card.append(sourceList);

  const q = state.quietHours ?? { enabled: false, start: '23:00', end: '08:00' };
  const quietZone = timeZoneField(t('免打扰时区', 'Quiet hours time zone'), q, registerCleanup);
  quietZone.wrap.hidden = !q.enabled;
  const quietRow = el('div', null, 'proactive-quiet-row');
  const quietLabel = el('label', null, 'proactive-quiet-toggle');
  const quietCheck = el('input');
  quietCheck.type = 'checkbox';
  quietCheck.checked = Boolean(q.enabled);
  quietLabel.append(quietCheck, el('span', t('免打扰时段', 'Quiet hours')));
  const startIn = el('input');
  startIn.type = 'time';
  startIn.value = q.start || '23:00';
  const endIn = el('input');
  endIn.type = 'time';
  endIn.value = q.end || '08:00';
  const commitQuiet = async () => {
    try {
      await saveProactive(cfg => {
        cfg.quietHours = {
          enabled: quietCheck.checked,
          start: startIn.value || '23:00',
          end: endIn.value || '08:00',
          ...quietZone.read(),
        };
      });
    } catch (error) {
      showError(error);
    }
  };
  quietCheck.onchange = () => {
    quietZone.wrap.hidden = !quietCheck.checked;
    void commitQuiet();
  };
  quietZone.select.onchange = commitQuiet;
  startIn.onchange = commitQuiet;
  endIn.onchange = commitQuiet;
  quietRow.append(quietLabel, startIn, el('span', '–'), endIn);
  startIn.setAttribute('aria-label', t('免打扰开始时间', 'Quiet hours start'));
  endIn.setAttribute('aria-label', t('免打扰结束时间', 'Quiet hours end'));
  for (const input of [startIn, endIn]) attachUi('calendar', registerCleanup, ui => ui.enhanceDateField(input, { timeZone: quietZone.resolve }));
  card.append(quietRow, quietZone.wrap);

  if ((state.mutedMatterCount ?? 0) > 0) {
    const mutedWrap = el('div', null, 'proactive-muted-wrap');
    const mutedList = el('div', null, 'proactive-muted-list');
    mutedList.hidden = true;
    const toggleMuted = button(t('已静音事项（' + state.mutedMatterCount + '）', 'Muted topics (' + state.mutedMatterCount + ')'), async () => {
      mutedList.hidden = !mutedList.hidden;
      if (mutedList.hidden) return;
      mutedList.replaceChildren(el('p', t('正在读取…', 'Loading…'), 'empty-note'));
      const res = await hub('proactiveFeedback', { action: 'list_muted' });
      const items = res?.items ?? [];
      mutedList.replaceChildren();
      if (!items.length) {
        mutedList.append(el('p', t('暂无已静音事项', 'No muted topics'), 'empty-note'));
        return;
      }
      for (const m of items) {
        const row = el('div', null, 'proactive-muted-row');
        row.append(
          el('span', m.label || m.matterKey),
          button(t('恢复提醒', 'Unmute'), async () => {
            await hub('proactiveFeedback', { action: 'unmute_matter', matterKey: m.matterKey });
            await refresh();
            openHubSettings('routine');
          }, 'inline-link-btn')
        );
        mutedList.append(row);
      }
    }, 'inline-link-btn');
    toggleMuted.dataset.manageMuted = '';
    mutedWrap.append(toggleMuted, mutedList);
    card.append(mutedWrap);
  }
  container.append(card);
}

export { routineForm, routineDetails, editMemory, editSpecialist, confirmAction, dialog };

export function openHubSettings(tab = 'accounts') {
  const validTab = ['accounts', 'memory', 'team', 'routine', 'archive', 'models'].includes(tab) ? tab : 'accounts';
  const d = dialog(t('助手中心管理', 'Assistant hub'), true);
  drawerTab = validTab;
  const tabs = el('nav', null, 'tabs');
  for (const [id, label] of [
    ['accounts', t('账号', 'Accounts')],
    ['models', t('模型', 'Models')],
    ['memory', t('记忆', 'Memory')],
    ['team', t('分身', 'Team')],
    ['routine', t('例程', 'Routines')],
    ['archive', t('归档', 'Archive')],
  ]) {
    tabs.append(button(label, async () => {
      if (validTab === 'models') await flushCurrent();
      openHubSettings(id);
    }, id === validTab ? 'selected' : ''));
  }
  editor.append(tabs);
  const row = (title, detail, action) => {
    const b = button('', action, 'settings-row');
    b.append(el('strong', title), el('small', detail), icon('chevron', 14));
    editor.append(b);
    return b;
  };
  const actionRow = (title, detail, action, iconName = 'plus') => {
    const b = button('', action, 'settings-row is-action');
    b.append(icon(iconName, 15), el('strong', title));
    if (detail) b.append(el('small', detail));
    editor.append(b);
    return b;
  };
  if (validTab === 'models') {
    const saver = createAutoSaver(d);
    d.registerFlush(saver.wait);
    const p = snapshot.profile;
    const saveChief = patch => {
      Object.assign(p, patch);
      return saver.enqueue(() => hub('updateProfile', patch));
    };
    const preview = el('section', null, 'conversation-models');
    const header = el('div', null, 'conversation-model-heading');
    const label = t('生效预览', 'Effective models');
    const task = el('select');
    task.setAttribute('aria-label', label);
    task.append(new Option(t('输入预测', 'Input prediction'), 'prediction'), new Option(t('上下文压缩', 'Context compaction'), 'compaction'));
    header.append(el('strong', label), task);
    const list = el('div');
    list.dataset.effectiveModels = '';
    preview.append(header, list);
    const { model: assistantModel } = mountModelAndTierFields(d, {
      forChief: true, savedModel: p.defaultModel, savedTier: p.defaultThinkingTier,
      onChange({ model, tier }) {
        snapshot.defaultModel = model || snapshot.appDefaultModel;
        void saveChief({ defaultModel: model, defaultThinkingTier: tier || 'off' });
        fields.paint();
      },
    });
    let active = [], syncingPreview = false;
    const fields = mountConversationModels(editor, d, saver, {
      data: () => snapshot,
      preview(view, focusTask) {
        if (focusTask) task.value = focusTask;
        syncingPreview = true;
        task.dispatchEvent(new Event('change'));
        syncingPreview = false;
        const byId = new Map((view.previews ?? []).map(item => [item.sessionId, item]));
        list.replaceChildren();
        for (const contact of active) {
          const member = contact.kind === 'specialist' && snapshot.specialists?.find(item => item.id === contact.id);
          const chatModel = member?.model || contact.config?.model || assistantModel.value || snapshot.appDefaultModel;
          const choice = byId.get(contact.sessionId)?.[task.value] ?? view.rows[task.value].effective;
          const id = choice === 'session' ? chatModel : choice;
          const name = snapshot.models?.find(item => item.id === id)?.name;
          const target = button('', async () => {
            await saver.wait();
            if (tabs.isConnected) openRoleSettings(contact, 'persona', { stacked: true });
          }, 'settings-row');
          target.append(el('strong', contact.name), el('small', name || t('待重新选择', 'Reselect')), icon('chevron', 16));
          list.append(target);
        }
      },
    });
    mountActivityFields(d, p, saveChief);
    editor.append(preview);
    if (!attachUi('controls', d.registerCleanup, ui => ui.enhanceSelect(task))) roundedPicker(task, label);
    task.addEventListener('change', () => { if (!syncingPreview) fields.paint(); });
    const refreshContacts = () => hub('listThreads').then(threads => {
      if (!tabs.isConnected || !editor.open) return;
      active = threads.filter(item => !item.archived);
      fields.paint();
    }).catch(error => { if (tabs.isConnected) showError(error); });
    d.heading.addEventListener('resume', refreshContacts);
    void refreshContacts();
  } else if (validTab === 'accounts') {
    editor.append(el('h3', t('后台协议直连（免开网页实时巡检与多邮箱分流）', 'Direct protocol links (background sync & triage)'), 'hub-section-heading'));
    const wa = workAccountsState(), gh = wa.github, mail = wa.email;
    const configuredEmails = (Array.isArray(wa.emails) && wa.emails.length ? wa.emails : [mail])
      .filter(item => item && (item.emailAddress || item.hasPassword || item.authType === 'oauth2'));
    const ghDetail = gh.enabled
      ? [t('已启用', 'Enabled'), gh.accountLogin && '@' + gh.accountLogin, t((gh.repos?.length ?? 0) + ' 个仓库', (gh.repos?.length ?? 0) + ' repos'), gh.decisionMode === 'autonomous' ? t('秘书自主决定', 'Autonomous') : t('需我确认', 'Confirm')].filter(Boolean).join(' · ')
      : gh.hasToken ? t('已存令牌 · 暂停监听', 'Token saved · Paused') : t('未绑定', 'Not configured');
    const ghRow = row(t('专属 GitHub 账号', 'Dedicated GitHub account'), ghDetail, editGithubAccount);
    let primaryMailRow = null;
    if (!configuredEmails.length) {
      primaryMailRow = row(t('专属工作邮箱', 'Dedicated work mailbox'), t('未绑定 · 可托管 QQ、163、Gmail 或企业邮箱', 'Not configured · Connect QQ, 163, Gmail, or custom IMAP'), () => editEmailAccount());
      actionRow(
        t('添加工作邮箱', 'Add work mailbox'),
        t('支持同时挂载多个邮箱，独立设置只读巡检、需确认或自主权限', 'Connect multiple mailboxes with isolated read-only, confirm, or autonomous tiers'),
        () => editEmailAccount({ id: 'primary', isNew: false }),
        'plus',
      );
    } else {
      for (const acc of configuredEmails) {
        const caps = Array.isArray(acc.capabilities) && acc.capabilities.length ? acc.capabilities.map(capabilityShortLabel).join(' / ') : '';
        const hasCred = Boolean(acc.hasPassword || acc.authType === 'oauth2');
        const title = acc.label
          ? t('专属工作邮箱', 'Dedicated work mailbox') + ' · ' + acc.label
          : configuredEmails.length > 1 && acc.emailAddress
            ? t('专属工作邮箱', 'Dedicated work mailbox') + ' · ' + acc.emailAddress
            : t('专属工作邮箱', 'Dedicated work mailbox');
        const detail = !hasCred
          ? [t('待填授权码激活', 'Needs app password'), acc.emailAddress, emailDecisionLabel(acc.decisionMode), acc.lastError ? t('异常：', 'Error: ') + acc.lastError : ''].filter(Boolean).join(' · ')
          : acc.enabled
            ? [t('已启用', 'Enabled'), acc.emailAddress, emailDecisionLabel(acc.decisionMode), caps || (acc.authType === 'oauth2' ? 'OAuth 2.0' : ''), acc.idleConnected ? 'IDLE' : '', acc.lastError ? t('异常：', 'Error: ') + acc.lastError : ''].filter(Boolean).join(' · ')
            : [t('已连接 · 暂停监听', 'Connected · Paused'), acc.emailAddress, emailDecisionLabel(acc.decisionMode), caps, acc.lastError ? t('异常：', 'Error: ') + acc.lastError : ''].filter(Boolean).join(' · ');
        const r = row(title, detail, () => editEmailAccount(acc));
        if (!primaryMailRow) primaryMailRow = r;
      }
      actionRow(
        t('添加工作邮箱', 'Add work mailbox'),
        t('挂载多个工作、机构或个人邮箱，独立设置权限与巡检规则', 'Connect multiple work or personal mailboxes with isolated permissions'),
        () => editEmailAccount({ id: 'mail-' + newId(), isNew: true }),
        'plus',
      );
    }
    const mcpConnectionsSlot = el('div', null, 'mcp-connections-slot');
    editor.append(mcpConnectionsSlot);

    if (connectionsAccess()) {
      void request('connections:list').then(res => {
        if (!mcpConnectionsSlot.isConnected) return;
        const conns = res?.connections ?? [];
        const mcpConns = conns.filter(c => c.provider === 'mcp');
        for (const c of mcpConns) {
          const item = el('div', null, 'browser-site-row mcp-conn-row');
          const meta = el('div', null, 'browser-site-meta');
          meta.append(el('strong', c.label), el('small', t('宿主 OAuth MCP 连接器已就绪', 'Authenticated host OAuth MCP')));
          const pill = el('span', t('已连接', 'Connected'), 'site-status-pill');
          pill.dataset.connected = 'true';
          item.append(meta, pill);
          mcpConnectionsSlot.append(item);
        }
      }).catch(() => {});
    }
    const sitesPromise = hub('browserSites', { action: 'list' });
    void sitesPromise.then(res => {
      if (!primaryMailRow?.isConnected) return;
      const sites = res?.items ?? [];
      if (!gh.hasToken && sites.some(s => s.id === 'github' && s.hasSessionCookies)) {
        const sub = ghRow.querySelector('small');
        if (sub) sub.textContent = t('未绑定应用连接 · 内置浏览器已登录网页态', 'No API link · Signed in via browser');
      }
      if (!configuredEmails.length && sites.some(s => (s.id === 'google' || s.id === 'microsoft' || s.id === 'qq' || s.id === 'netease') && s.hasSessionCookies)) {
        const sub = primaryMailRow.querySelector('small');
        if (sub) sub.textContent = t('未绑协议直连 · 内置浏览器已登录网页态（可直接查信）', 'No IMAP link · Signed in via browser (ready to read)');
      }
    }).catch(() => {});

    if (gh.hasToken || configuredEmails.length > 0) {
      actionRow(t('立即同步 PR 与新邮件', 'Sync PRs & new mail now'), wa.pendingProposalCount ? t(wa.pendingProposalCount + ' 项待你确认', wa.pendingProposalCount + ' pending') : '', async () => {
        await hub('workAccount', { action: 'sync', channel: 'all' });
        await refresh();
        openHubSettings('accounts');
      }, 'refresh');
    }
    mountBrowserSitesSection(editor, d, sitesPromise);
    mountIntentSuggestionsSection(editor);
  } else if (validTab === 'memory') {
    row(t('记忆与共享', 'Memory and sharing'), t('个人集合、角色权限与遗忘', 'Collections, access and forgetting'), () => openMemory(dialog, refresh));
    row(t('Dream 整理模型', 'Memory consolidation model'), t('辅助模型与备用顺序', 'Auxiliary models & fallback order'), () => navigate('auxiliary-routing'));
    editor.append(el('h3', t('主秘书私有记忆', 'Chief’s private memory'), 'hub-section-heading'));
    for (const m of snapshot.memory) row(m.text, memoryTopicLabel(m.topic), () => editMemory(m));
    actionRow(t('添加个人记忆', 'Add personal memory'), '', () => editMemory(), 'plus');
    row(t('Dream 整理与提炼准则', 'Memory consolidation & prompt'), snapshot.profile?.dreamPrompt?.trim() ? t('已自定义提炼准则', 'Custom prompt') : t('内置默认准则', 'Default prompt'), dreamDetails);
    row(t('归档篇章与回收站', 'Archived chapters & trash'), t('统一查看、恢复或彻底删除历史会话', 'Browse, restore, or purge history'), () => openHubSettings('archive'));
  } else if (validTab === 'team') {
    for (const member of snapshot.specialists) row(member.name, member.description, () => editSpecialist(member));
    actionRow(t('新建专职分身', 'New specialist'), '', () => editSpecialist(), 'plus');
    actionRow(t('创建秘书子插件', 'Author an extension'), t('按需求生成可安装的秘书子插件', 'Create an installable assistant extension'), authorExtension, 'spark');
    for (const owner of snapshot.contributions ?? []) {
      editor.append(el('h3', owner.packageId, 'hub-section-heading'));
      for (const card of owner.cards ?? []) row(card.title, owner.packageId, () => navigate('contribution', {
        installationId: owner.installationId,
        cardId: card.id,
      }));
      for (const member of owner.specialists ?? []) editor.append(el('p', t('插件分身 · ', 'Specialist · ') + member.name, 'routine-meta'));
      for (const tpl of owner.routineTemplates ?? []) editor.append(el('p', t('例程模板 · ', 'Template · ') + tpl.title, 'routine-meta'));
      for (const sticker of owner.stickers ?? []) editor.append(el('p', t('表情包 · ', 'Sticker · ') + sticker.name, 'routine-meta'));
      for (const provider of owner.telephonyProviders ?? []) editor.append(el('p', t('通话通道 · ', 'Telephony · ') + provider.name, 'routine-meta'));
    }
  } else if (validTab === 'routine') {
    mountSleepNoticeBanner(editor);
    row(t('协作与需求识别', 'Collaboration and discovery'), t('来源范围与历史分析', 'Sources and history'), followUp.discovery);
    row(t('跟进通知', 'Follow-up notifications'), t('通知方式与免打扰', 'Delivery and quiet hours'), followUp.policy);
    row(t('主动研究评估模型', 'Research evaluation model'), t('辅助模型与备用顺序', 'Auxiliary models & fallback order'), () => navigate('auxiliary-routing'));
    mountProactiveSettingsSection(editor, d.registerCleanup);
    mountIntentSuggestionsSection(editor);
    editor.append(el('h3', t('显式定时例程', 'Scheduled routines'), 'hub-section-heading'));
    const activeCount = snapshot.routines.filter(r => r.status === 'active').length;
    if (activeCount) {
      actionRow(t('复查全部巡检', 'Run all active routines'), t('立即触发 ' + activeCount + ' 条已启用例程', 'Run ' + activeCount + ' active routines now'), async () => {
        await hub('routine', { action: 'run_all' });
        await refresh();
        openHubSettings('routine');
      }, 'refresh');
    }
    for (const task of snapshot.routines) row(task.title, routineSubtitle(task), () => routineDetails(task));
    actionRow(t('新建例程', 'Add routine'), '', () => routineForm(), 'plus');
    const pluginTemplates = (snapshot.contributions ?? []).flatMap(owner => (owner.routineTemplates ?? []).map(tpl => ({ owner, tpl })));
    if (pluginTemplates.length) {
      editor.append(el('h3', t('扩展提供的例程模板', 'Extension templates'), 'hub-section-heading'));
      for (const { owner, tpl } of pluginTemplates) {
        row(tpl.title, tpl.description ?? owner.packageId, () => routineForm(tpl, owner.packageId));
      }
    }
  } else {
    mountArchiveTab(editor);
  }
  d.finish();
}
export { openHubSettings as settings };

function dreamDetails() {
  const d = dialog(t('Dream 整理', 'Memory consolidation'));
  const auto = d.field(t('自动整理记忆', 'Automatic consolidation'), snapshot.profile.autoDreamEnabled, 'checkbox');
  auto.onchange = async () => {
    try {
      await hub('updateProfile', { autoDreamEnabled: auto.checked });
      snapshot.profile.autoDreamEnabled = auto.checked;
      await refresh();
    } catch (error) {
      auto.checked = !auto.checked;
      showError(error);
    }
  };

  const defaultPrompt = snapshot.defaultDreamPrompt ?? '';
  const isCustom = Boolean(snapshot.profile?.dreamPrompt?.trim());
  const effectivePrompt = snapshot.profile?.dreamPrompt?.trim() || snapshot.dreamPrompt || defaultPrompt;
  const promptRow = button('', () => {
    openDocumentModal({
      title: t('记忆提炼准则', 'Memory extraction prompt'),
      badge: isCustom ? t('已自定义', 'Custom') : t('内置默认准则', 'Built-in default'),
      subtitle: t('可自由阅读、编辑或一键复制给社区分享；恢复默认即回到内置准则。', 'Inspect, customize, copy for sharing, or restore default.'),
      value: effectivePrompt,
      defaultValue: defaultPrompt,
      editable: true,
      onSave: async nextText => {
        const stored = nextText.trim() === defaultPrompt.trim() ? '' : nextText;
        await hub('updateProfile', { dreamPrompt: stored });
        snapshot.profile.dreamPrompt = stored;
        snapshot.dreamPrompt = stored.trim() || defaultPrompt;
        void refresh();
      },
      onResetDefault: async () => {
        await hub('updateProfile', { dreamPrompt: '' });
        snapshot.profile.dreamPrompt = '';
        snapshot.dreamPrompt = defaultPrompt;
        void refresh();
      },
    });
  }, 'settings-row');
  promptRow.dataset.dreamPromptRow = '';
  promptRow.append(
    el('strong', t('记忆提炼准则（提示词）', 'Memory extraction prompt')),
    el('small', (isCustom ? t('已自定义', 'Custom') : t('内置默认准则', 'Default')) + (effectivePrompt ? ' · ' + effectivePrompt.split('\n')[0].slice(0, 48) : '')),
    icon('chevron', 16)
  );
  editor.append(promptRow, button(t('角色学习与人格', 'Role learning & persona'), () => openLearning(dialog, refresh, snapshot), 'secondary-action'));

  const body = el('section');
  body.dataset.dream = '';
  editor.append(body);
  const start = button(t('立即整理记忆', 'Consolidate now'), async () => {
    start.disabled = true;
    try {
      await hub('dream');
      await refresh();
    } finally {
      paintDream();
    }
  }, 'primary');
  start.dataset.startDream = '';
  d.finish(start);
  paintDream();
}

function paintDream() {
  const body = editor.querySelector('[data-dream]'),
    start = editor.querySelector('[data-start-dream]');
  if (!body || !start) return;
  const state = snapshot.dream ?? { history: [], rounds: 0 };
  start.disabled = state.running;
  start.textContent = state.running ? t('正在整理…', 'Consolidating…') : t('立即整理记忆', 'Consolidate now');
  body.replaceChildren(
    el('p', t('上次整理 · ', 'Last run · ') + (state.lastAt ? new Date(state.lastAt).toLocaleString(locale()) : t('尚无记录', 'Never'))),
    el('p', t('待整理素材 · ', 'Eligible samples · ') + state.rounds)
  );
  for (const item of state.history) {
    const summary = item.error || (item.added || item.updated || item.removed
      ? t('新增 ' + item.added + ' 条，更新 ' + item.updated + ' 条，清理 ' + item.removed + ' 条', 'Added ' + item.added + ', updated ' + item.updated + ', removed ' + item.removed)
      : t('整理完成，未发现需要新增的内容。', 'Complete. No changes.'));
    body.append(el('time', new Date(item.at).toLocaleString(locale())), el('p', summary));
  }
}
