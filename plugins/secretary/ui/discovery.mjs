// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, navigate, showNotice, t } from './view.mjs';
import { editor, fact, isOpen, matterChoices, page, stamp } from './follow-up-page.mjs';

function scopeLabel(item) {
  return [item.title || item.id, item.workspacePath].filter(Boolean).join(' · ');
}

export function candidateDetails(item, discovery, matters) {
  const d = page(t('可能需要帮助', 'Suggestions'));
  const session = discovery.sessions.find(entry => entry.id === item.sessionId);
  editor.append(el('h3', item.title), el('p', item.reason));
  fact(t('来源', 'Source'), session ? scopeLabel(session) : item.workspacePath);
  fact(t('依据', 'Evidence'), t(item.evidenceCount + ' 条消息', item.evidenceCount + ' messages'));
  fact(t('最近更新', 'Updated'), stamp(item.updatedAt));
  editor.append(d.submit(t('查看原消息', 'View original message'), async () => {
    const out = await hub('discovery', { action: 'open', id: item.id, revision: item.revision });
    if (d.current() && out.opened) editor.close();
  }, 'inline-link-btn'));
  const options = matterChoices(matters.filter(x => isOpen(x) && x.status !== 'paused' &&
    (!item.eligibleMatterIds || item.eligibleMatterIds.includes(x.id))));
  const suggested = options.some(([id]) => id === item.matterId) ? item.matterId : '';
  const target = d.field(t('接受后', 'When accepted'), suggested, 'text', [
    ['', t('新建持续事项', 'Create a follow-up')], ...options,
  ]);
  const resolve = async action => {
    const out = await hub('discovery', {
      action, id: item.id, revision: item.revision,
      ...(action === 'accept' && { matterId: target.value }),
    });
    if (!d.current()) return;
    if (out.candidates.some(x => x.id === item.id && x.status === 'pending')) {
      throw new Error(t('建议已更新，请返回后重新查看。', 'This suggestion changed. Go back and review it again.'));
    }
    await d.back();
    showNotice(action === 'ignore' ? t('已忽略建议', 'Suggestion dismissed') : t('已加入跟进', 'Added to follow-ups'));
  };
  d.finish(
    d.submit(t('忽略', 'Dismiss'), () => resolve('ignore'), 'footer-action'),
    d.submit(t('接受', 'Accept'), () => resolve('accept')),
  );
}

function modeOptions() {
  return [
    ['independent', t('独立使用', 'Independent'), t('只接收秘书对话和你明确提供的资料。', 'Use assistant conversations and material you provide.')],
    ['on_demand', t('按需协作', 'On demand'), t('接收明确分享和已授权的工作结果，不分析普通会话正文。', 'Use shared content and authorized updates. Ordinary chats are not scanned.')],
    ['proactive', t('主动发现', 'Proactive discovery'), t('仅分析新增消息，可能产生模型用量。接受建议后才会跟进。', 'Review new messages only. Model usage may apply. Suggestions wait for your acceptance.')],
  ];
}

function sourceList(title, options, saved) {
  const group = el('details', null, 'capability-pack discovery-sources');
  const summary = el('summary');
  const count = el('small', null, 'mini-badge');
  const selected = new Set(saved);
  const update = () => { count.textContent = String(selected.size); };
  summary.append(el('strong', title), count);
  group.append(summary);
  const current = new Map(options);
  for (const id of saved) {
    if (!current.has(id)) current.set(id, t('暂不可用 · ', 'Unavailable · ') + id);
  }
  for (const [value, label] of current) {
    const row = el('label', null, 'proactive-source-row');
    const check = el('input');
    check.type = 'checkbox';
    check.value = value;
    check.checked = selected.has(value);
    check.onchange = () => {
      if (check.checked) selected.add(value);
      else selected.delete(value);
      update();
    };
    row.append(el('span', label), check);
    group.append(row);
  }
  if (!current.size) group.append(el('p', t('暂无可选来源', 'No available sources'), 'empty-note'));
  update();
  return { group, selected };
}

function historyForm(snapshot) {
  const d = page(t('一次性分析历史', 'Review past messages once'));
  const { settings, sessions } = snapshot;
  const scope = [
    ...settings.workspacePaths,
    ...settings.sessionIds.map(id => {
      const session = sessions.find(x => x.id === id);
      return session ? scopeLabel(session) : id;
    }),
  ];
  fact(t('来源', 'Sources'), scope.join('\n'));
  fact(t('消息', 'Messages'), settings.userOnly ? t('仅我的消息', 'My messages') : t('我和助手的消息', 'My messages and assistant replies'));
  d.hint(t('仅分析所选时间范围，按本机时区计算，包含开始时间，不含结束时间。可能产生模型用量。', 'Use local time. The start is inclusive and the end is exclusive. Model usage may apply.'));
  const from = d.field(t('从', 'From'), '', 'datetime-local');
  const until = d.field(t('至', 'Until'), '', 'datetime-local');
  d.watch(() => [from.value, until.value]);
  d.finish(d.submit(t('开始分析', 'Start analysis'), async () => {
    const start = Date.parse(from.value), end = Date.parse(until.value);
    if (!(start < end)) throw new Error(t('请选择有效的起止时间。', 'Choose a valid time range.'));
    const current = await hub('discovery', { action: 'read' });
    if (!d.current()) return;
    if (JSON.stringify(current.settings) !== JSON.stringify(settings)) {
      throw new Error(t('来源设置已变更，请返回后重新选择。', 'Sources changed. Go back and select the range again.'));
    }
    await hub('discovery', { action: 'history', from: start, until: end });
    if (d.current()) await d.back();
  }));
}

function reasonText(reason) {
  return ({
    missing_model: t('请先为需求识别配置可用的辅助模型。', 'Set up an auxiliary model for discovery.'),
    disabled: t('未启用主动发现', 'Discovery is off'),
    completed: t('已完成', 'Completed'),
    outside_window: t('不在分析时段内', 'Outside analysis hours'),
    source_unavailable: t('来源不可用', 'Source unavailable'),
    usage_budget: t('已达后台预算', 'Background budget reached'),
    local_only: t('已限定本机，无法使用远端模型', 'Local only. Remote models excluded.'),
    unsupported_tier: t('不支持此推理强度', 'Unsupported reasoning level'),
    no_credentials: t('没有可用凭据', 'No usable credentials'),
    credentials_unavailable: t('没有可用凭据', 'No usable credentials'),
    no_endpoint: t('未配置可用端点', 'No usable endpoint'),
    quota_wait: t('额度尚未恢复', 'Waiting for quota'),
    authentication: t('身份验证失败', 'Authentication failed'),
    billing: t('账务受限', 'Billing restricted'),
    rate_limit: t('请求受限', 'Rate limited'),
    local_unavailable: t('本机服务不可用', 'Local service unavailable'),
    transient: t('服务暂时异常', 'Temporary service error'),
    offline: t('设备离线', 'Offline'),
    denied: t('请求被拒绝', 'Request denied'),
    invalid_output: t('结果格式无效', 'Invalid result format'),
    context_overflow: t('超出上下文容量', 'Context window exceeded'),
    cancelled: t('已取消', 'Cancelled'),
    failed: t('分析未完成', 'Analysis failed'),
  })[reason] ?? reason;
}

export async function openDiscovery(replace = false) {
  const d = page(t('协作与需求识别', 'Collaboration and discovery'), replace);
  const loading = el('p', t('正在读取…', 'Loading…'), 'empty-note');
  editor.append(loading);
  const snapshot = await hub('discovery', { action: 'read', sources: true }).finally(() => loading.remove());
  if (!d.current()) return;
  const { settings, sessions, workspaces, history, lastRun } = snapshot;
  const options = modeOptions();
  const mode = d.field(t('协作方式', 'Mode'), settings.mode, 'text', options);
  const description = el('p', null, 'routine-meta');
  editor.append(description);
  d.hint(t('已授权的例程、主动研究与独立委托仍按原设置运行。', 'Authorized routines, research and follow-ups keep their own settings.'));
  const workspace = sourceList(t('工作区中的普通会话', 'Ordinary chats by workspace'), workspaces.map(path => [path, path]), settings.workspacePaths);
  const session = sourceList(t('单独选择会话', 'Individual chats'), sessions.map(x => [x.id, scopeLabel(x)]), settings.sessionIds);
  const active = el('section', null, 'discovery-options');
  active.append(workspace.group, session.group, el('p',
    t('两种选择的范围合并生效。工作面会话需单独选择。', 'Both selections apply. Select app chats individually.'), 'routine-meta'));
  editor.append(active);
  const userOnly = d.field(t('仅分析我的消息', 'Only my messages'), settings.userOnly, 'checkbox');
  const interval = d.field(t('检查间隔（分钟）', 'Interval in minutes'), settings.intervalMinutes, 'number');
  interval.min = '1';
  interval.step = '1';
  const start = d.field(t('开始时间', 'Starts at'), settings.start, 'time');
  const end = d.field(t('结束时间', 'Ends at'), settings.end, 'time');
  const times = el('div', null, 'discovery-times');
  times.append(start.parentElement, end.parentElement);
  active.append(userOnly.parentElement, interval.parentElement, times,
    el('p', t('按本机时间运行，起止相同表示全天。', 'Local time. Equal times mean all day.'), 'routine-meta'),
    button(t('辅助模型、推理与仅本机设置', 'Auxiliary model, reasoning and local-only settings'), () => navigate('auxiliary-routing'), 'inline-link-btn'));
  const read = () => ({
    mode: mode.value,
    workspacePaths: [...workspace.selected],
    sessionIds: [...session.selected],
    userOnly: userOnly.checked,
    intervalMinutes: interval.valueAsNumber,
    start: start.value,
    end: end.value,
  });
  d.watch(read);
  const applyMode = () => {
    description.textContent = options.find(([value]) => value === mode.value)?.[2];
    active.hidden = mode.value !== 'proactive';
  };
  mode.addEventListener('change', applyMode);
  applyMode();
  const refresh = async () => {
    if (d.current()) await openDiscovery(true);
  };
  d.onResume(refresh);
  const save = d.submit(t('保存', 'Save'), async () => {
    if (!d.heading.hasEdits()) return d.back();
    const next = mode.value === 'proactive' ? read() : { ...settings, mode: mode.value };
    if (next.mode === 'proactive') {
      if (!next.workspacePaths.length && !next.sessionIds.length) throw new Error(t('请至少选择一个来源。', 'Choose at least one source.'));
      if (!start.value || !end.value || !(next.intervalMinutes >= 1 && Number.isInteger(next.intervalMinutes))) {
        throw new Error(t('请补全时段并输入正整数分钟。', 'Choose the hours and enter a positive whole number of minutes.'));
      }
    }
    await hub('discovery', { action: 'configure', settings: next });
    if (d.current()) {
      await refresh();
      showNotice(t('已保存来源设置', 'Sources saved'));
    }
  });
  if (settings.mode !== 'proactive') return d.finish(save);
  editor.append(el('h3', t('运行记录', 'Activity'), 'hub-section-heading'));
  const report = el('div', null, 'discovery-report');
  editor.append(report);
  fact(t('状态', 'Status'), snapshot.running ? t('分析中', 'Running') : reasonText(snapshot.reason) || t('待命', 'Ready'), report);
  fact(t('待分析', 'Queued'), snapshot.pending, report);
  if (lastRun) {
    fact(t('上次分析', 'Last run'), [stamp(lastRun.at), reasonText(lastRun.status),
      t('调用 ' + lastRun.calls + ' 次', lastRun.calls + ' calls'), t(lastRun.suggestions + ' 条建议', lastRun.suggestions + ' suggestions')].join(' · '), report);
  }
  if (history) fact(t('历史分析', 'History'), stamp(history.from) + ' – ' + stamp(history.until) + t('，待处理 ' + history.pending, ' · ' + history.pending + ' pending'), report);
  const controls = el('div', null, 'activity-toolbar');
  const requireSaved = () => {
    if (d.heading.hasEdits()) throw new Error(t('请先保存来源设置。', 'Save your source settings first.'));
  };
  const run = async action => {
    if (action !== 'cancelHistory') requireSaved();
    await hub('discovery', { action });
    if (!d.current()) return;
    if (!d.heading.hasEdits()) await refresh();
    else {
      report.remove();
      controls.remove();
      d.hint(t('已取消历史分析。', 'History review cancelled.'));
    }
  };
  if (snapshot.reason && !snapshot.running) controls.append(d.submit(t('重试', 'Retry'), () => run('retry'), 'secondary-action'));
  controls.append(history
    ? d.submit(t('取消历史分析', 'Cancel history review'), () => run('cancelHistory'), 'secondary-action')
    : button(t('一次性分析历史', 'Review past messages once'), () => { requireSaved(); historyForm(snapshot); }, 'secondary-action'));
  controls.append(button(t('刷新', 'Refresh'), () => { requireSaved(); return refresh(); }, 'secondary-action'));
  editor.append(controls);
  d.finish(save);
}
