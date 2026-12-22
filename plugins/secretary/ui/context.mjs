// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, icon, locale, t, tool } from './view.mjs';
import { deliveryStateLabel, sourceLabel } from './follow-up-page.mjs';

const stamp = value => (value ? new Date(value).toLocaleString(locale()) : '—');
const shortTime = value => {
  if (!value) return '—';
  try {
    return new Intl.DateTimeFormat(locale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleString(locale());
  }
};
const count = value => (Number.isFinite(value) ? value.toLocaleString(locale()) : '—');
const shortTokens = value => {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1000) return (value / 1000).toFixed(value >= 100000 ? 0 : 1) + 'k';
  return String(Math.round(value));
};
const join = items => items.filter(x => x !== undefined && x !== null && x !== '' && x !== false).map(String).filter(Boolean).join(' · ');
const cost = value => (Number.isFinite(value) && value > 0 ? '≈ ' + shortTokens(value) + ' tok' : '');
const note = text => el('p', text, 'ledger-note');
const title = text => el('h3', text, 'hub-section-heading');

function setTip(node, ...parts) {
  if (!node) return;
  const tip = join(parts);
  if (tip) node.title = tip;
}

const placementLabel = id => ({
  'static-system': t('核心基线', 'Core baseline'),
  'policy-system': t('系统规则', 'System policy'),
  'policy-turn-overlay': t('本轮规则', 'Turn policy'),
  'persona-system': t('人格设定', 'Persona'),
  'capability-contract': t('能力契约', 'Capabilities'),
  'runtime-context': t('运行上下文', 'Runtime context'),
  'compaction-ledger': t('压缩账本', 'Compaction ledger'),
  'synthetic-protocol': t('协议封装', 'Protocol'),
  'recent-transcript': t('近期对话', 'Recent chat'),
  'user-turn-tail': t('尾部指令', 'Turn tail'),
  'assistant-prefill': t('助手预填', 'Assistant prefill'),
  'meta-only': t('元数据', 'Metadata'),
  'model-step': t('模型步骤', 'Model step'),
})[id] ?? (id || '');

const reason = id => ({
  initial: t('首次装配', 'First assembly'),
  cooldown: t('冷却后重建', 'Restart after cooldown'),
  append: t('延续当前活动', 'Continue activity'),
  visibility: t('可见范围变化，重新装配', 'Rebuild after access change'),
  resume: t('恢复未完成活动', 'Resume pending work'),
  continuation: t('继续本轮', 'Continue turn'),
  background: t('独立后台执行', 'Background run'),
  channel: t('渠道策略', 'Channel policy'),
  user: t('自定义', 'Custom'),
  preset: t('渠道预设', 'Provider default'),
  fallback: t('默认时长', 'Default duration'),
  turn_selection: t('本轮未选用', 'Not selected this turn'),
  not_in_direct_declarations: t('未直接声明', 'Not directly declared'),
  target_scope: t('目标范围受限', 'Target restriction'),
  role_or_device: t('角色或设备限制', 'Role or device policy'),
  capability_or_plugin: t('能力策略或插件不可用', 'Capability or plugin unavailable'),
  read_only: t('任务只读', 'Read-only task'),
  task_selection: t('任务未选择', 'Not selected by task'),
  completed: t('已完成', 'Completed'),
  failed: t('失败', 'Failed'),
  interrupted: t('已中断', 'Interrupted'),
  running: t('进行中', 'Running'),
  cancelled: t('已取消', 'Cancelled'),
  partial: t('部分完成', 'Partial'),
  generated: t('已生成', 'Generated'),
  disabled: t('已禁用', 'Disabled'),
  skipped: t('已跳过', 'Skipped'),
  budget: t('预算不足', 'Over budget'),
  denied: t('未获许可', 'Denied'),
  stale: t('已失效', 'Stale'),
  empty: t('无结果', 'Empty'),
  filtered: t('解析过滤', 'Filtered'),
  zero: t('零输出完成', 'Empty output'),
  unexpected: t('意外输出', 'Unexpected output'),
  rejected: t('服务商拒绝', 'Provider rejected'),
  verified_changed: t('已核查 · 有变化', 'Verified · Changed'),
  verified_unchanged: t('已核查 · 无变化', 'Verified · No change'),
  unavailable: t('未检查', 'Unavailable'),
  verified: t('已核查', 'Verified'),
  reported: t('已汇报', 'Reported'),
  silent: t('静默跳过', 'Silent'),
  sign_in_required: t('需登录核验', 'Sign-in required'),
  missed_call_downgraded: t('未接来电转文字', 'Missed call to text'),
  active: t('进行中', 'Active'),
  paused: t('已暂停', 'Paused'),
  stopped: t('已停止', 'Stopped'),
})[id] ?? id;

const triggerLabel = id => ({
  manual: t('手动', 'Manual'),
  voice: t('语音', 'Voice'),
  routine: t('例程', 'Routine'),
  schedule: t('定时任务', 'Scheduled'),
  plugin_event: t('插件事件', 'Plugin event'),
  research: t('主动研究', 'Proactive research'),
  maintenance: t('系统维护', 'Maintenance'),
  delegation: t('委派', 'Delegation'),
  continuation: t('自动续轮', 'Continuation'),
  idle: t('空闲触发', 'Idle'),
  clock: t('定时触发', 'Scheduled time'),
  threshold: t('素材达标', 'Threshold'),
  daily: t('每日定时', 'Daily'),
})[id] ?? id;

const purposeLabel = id => ({
  answer: t('对话回复', 'Reply'),
  compaction: t('上下文压缩', 'Compaction'),
  approval: t('操作审批', 'Approval'),
  summary: t('摘要', 'Summary'),
  inference: t('独立推理', 'Inference'),
  operation: t('任务执行', 'Operation'),
  modality: t('媒体请求', 'Media'),
  maintenance: t('历史缓存维护', 'Cache maintenance'),
})[id] ?? id;

const roleLabel = id => ({
  user: t('用户', 'User'),
  assistant: t('助手', 'Assistant'),
  tool: t('工具', 'Tool'),
  system: t('系统', 'System'),
})[id] ?? id;

const memoryModeLabel = id => ({
  mixed: t('私有和已共享', 'Private and shared'),
  private: t('仅私有', 'Private only'),
  shared: t('仅共享', 'Shared only'),
  off: t('已关闭', 'Off'),
})[id] ?? id;

const moduleKindLabel = id => ({
  persona: t('手写人格', 'Handwritten persona'),
  module: t('学习模块', 'Learned module'),
  preference: t('服务偏好', 'Service preference'),
  phrasing: t('预测画像', 'Prediction style'),
  skill: t('Skill 候选', 'Skill candidate'),
})[id] ?? id;

const compactionModeLabel = id => ({
  host_summary: t('宿主摘要压缩', 'Host summary'),
  tool_results: t('工具结果裁剪', 'Tool result trim'),
  auto: t('自动压缩', 'Auto'),
})[id] ?? id;

const approvalModeLabel = id => ({
  ask: t('每次询问', 'Ask every time'),
  auto_safe: t('低风险自动放行', 'Auto-approve low risk'),
  approve_for_me: t('替我批准', 'Approve for me'),
})[id] ?? id;

const callStateLabel = id => ({
  completed: t('已通话', 'Call completed'),
  missed: t('未接来电', 'Missed call'),
  declined: t('已拒接', 'Declined'),
  failed: t('呼叫失败', 'Call failed'),
  skipped: t('跳过呼叫', 'Call skipped'),
  ringing: t('振铃中', 'Ringing'),
})[id] ?? id;

const planKindLabel = id => ({
  github: 'GitHub',
  web: t('网页巡检', 'Web watch'),
  email: t('邮件巡检', 'Email watch'),
  custom: t('自定义', 'Custom'),
})[id] ?? id;

function fold(label, meta, body, iconName = null, subfold = false, tip = '') {
  const box = el('details', null, subfold ? 'ledger-fold ledger-subfold' : 'ledger-fold');
  const head = el('summary');
  if (tip) head.title = tip;
  if (subfold) {
    head.append(el('span', null, 'ledger-sub-dot'));
  } else if (iconName) {
    const lead = el('span', null, 'ledger-fold-icon');
    lead.append(icon(iconName, 14));
    head.append(lead);
  }
  head.append(el('span', label, 'ledger-fold-title'));
  if (meta !== undefined && meta !== null && meta !== '') {
    head.append(el('span', String(meta), 'ledger-fold-meta'));
  }
  const arrow = el('span', null, 'ledger-fold-arrow');
  arrow.append(icon('chevron', 12));
  head.append(arrow);
  box.append(head);
  if (typeof body === 'string') {
    const pre = el('pre', body);
    box.append(pre);
  } else if (body) {
    box.append(body);
  }
  return box;
}

function facts(rows) {
  const list = el('dl', null, 'ledger-facts');
  for (const [key, value] of rows) {
    if (value !== undefined && value !== null && value !== '') {
      list.append(el('dt', key), el('dd', String(value)));
    }
  }
  return list;
}

function statGrid(items) {
  const grid = el('div', null, 'ledger-stat-grid');
  for (const [label, value, hint] of items) {
    if (value === undefined || value === null || value === '') continue;
    const cell = el('div', null, 'ledger-stat-cell');
    cell.append(el('span', label, 'ledger-stat-label'), el('strong', String(value), 'ledger-stat-value'));
    if (hint) cell.title = hint;
    grid.append(cell);
  }
  return grid;
}

function row(name, description, action, iconName = null, tooltip = '') {
  const item = button('', action, 'ledger-row');
  if (tooltip) item.title = tooltip;
  if (iconName) {
    const lead = el('span', null, 'ledger-row-icon');
    lead.append(icon(iconName, 14));
    item.append(lead);
  }
  const copy = el('span', null, 'ledger-row-copy');
  copy.append(el('strong', name));
  if (description) copy.append(el('small', description));
  item.append(copy, icon('chevron', 13));
  return item;
}

function renderTokenBreakdown({ heading, subtitle, budget, segments }) {
  const card = el('section', null, 'ledger-overview-card');
  const total = segments.reduce((sum, s) => sum + (Number.isFinite(s.tokens) ? s.tokens : 0), 0);
  const head = el('div', null, 'ledger-overview-head');
  const headLeft = el('div', null, 'ledger-overview-titles');
  if (heading) headLeft.append(el('span', heading, 'ledger-status-pill'));
  if (subtitle) headLeft.append(el('span', subtitle, 'ledger-route-meta'));
  const capLabel = total > 0 && Number.isFinite(budget) && budget > 0
    ? t('约 ', '~') + shortTokens(total) + ' / ' + shortTokens(budget)
    : Number.isFinite(budget) && budget > 0
      ? t('窗口 ', 'Window ') + shortTokens(budget)
      : total > 0
        ? t('约 ', '~') + shortTokens(total) + ' tok'
        : '';
  head.append(headLeft);
  if (capLabel) head.append(el('span', capLabel, 'ledger-cap-readout'));
  card.append(head);

  const bar = el('div', null, 'ledger-bar');
  const denom = Math.max(Number.isFinite(budget) && budget > 0 ? budget : 0, total, 1);
  for (const seg of segments) {
    if (!seg.tokens || seg.tokens <= 0) continue;
    const pct = Math.max(1.2, (seg.tokens / denom) * 100);
    const slice = el('div', null, 'ledger-bar-seg');
    slice.style.width = Math.min(100, pct) + '%';
    slice.style.background = seg.color;
    slice.title = seg.name + ' · ' + count(seg.tokens) + ' tokens';
    bar.append(slice);
  }
  card.append(bar);

  const legend = el('div', null, 'ledger-legend');
  for (const seg of segments) {
    const item = el('div', null, 'ledger-legend-item');
    const dot = el('span', null, 'ledger-legend-dot');
    dot.style.background = seg.color;
    item.append(
      dot,
      el('span', seg.name, 'ledger-legend-name'),
      el('span', seg.tokens > 0 ? shortTokens(seg.tokens) : '0', 'ledger-legend-val'),
    );
    legend.append(item);
  }
  card.append(legend);
  return card;
}

function sections(parent, label, items = [], iconName = 'layers') {
  if (!items.length) return;
  const totalTok = items.reduce((n, item) => n + (item.tokens ?? item.estimatedTokens ?? 0), 0);
  const groupBody = el('div', null, 'ledger-fold-list');
  for (const item of items) {
    const itemTok = item.tokens ?? item.estimatedTokens;
    const itemMeta = join([
      item.placement ? placementLabel(item.placement) : '',
      itemTok > 0 ? shortTokens(itemTok) + ' tok' : '',
      item.enabled === false && t('已关闭', 'Disabled'),
    ]);
    const detailBody = el('div', null, 'ledger-sub-body');
    detailBody.append(el('pre', item.body ?? item.content ?? t('当前未留存该段原文。', 'Original text not retained.')));
    const subFold = fold(item.title ?? item.name, itemMeta, detailBody, null, true);
    setTip(subFold.firstElementChild, item.source, item.cacheAffinity, item.version ? 'SHA-256: ' + item.version : '');
    groupBody.append(subFold);
  }
  const groupMeta = join([items.length + t(' 项', ' items'), totalTok > 0 ? shortTokens(totalTok) + ' tok' : '']);
  parent.append(fold(label, groupMeta, groupBody, iconName));
}

function exclusions(parent, items) {
  if (!items?.length) return;
  const group = fold(t('排除或未直接声明', 'Omitted or indirect'), items.length + t(' 项', ' items'), null, 'info');
  group.append(facts(items.map(item => [item.name, reason(item.reason)])));
  parent.append(group);
}

function historyFacts(history) {
  return facts([
    [t('活动索引', 'Activities'), history.activities.length ? history.activities.length + t(' 次活动', ' activities') : '—'],
    [t('消息范围', 'Messages'), history.messages.length ? history.messages.length + t(' 条正文', ' messages') : '—'],
    [t('仅保留引用', 'References only'), history.references.length ? history.references.length + t(' 条', ' refs') : '—'],
    [t('预算外', 'Excluded by budget'), history.excluded],
    [t('历史预算', 'History budget'), count(history.estimatedTokens) + ' / ' + count(history.historyTokenBudget)],
  ]);
}

function sumTokens(list = []) {
  return list.reduce((acc, item) => acc + (Number(item?.tokens ?? item?.estimatedTokens) || 0), 0);
}

const span = point => join([
  t('第 {{from}}–{{to}} 条', 'Messages {{from}}–{{to}}')
    .replaceAll('{{from}}', () => count(point.from))
    .replaceAll('{{to}}', () => count(point.to)),
  point.projection === 'tool_results' && t('仅工具结果', 'Tool results only'),
]);

function renderChatTranscript(container, messages) {
  if (!messages?.length) {
    container.append(note(t('当前没有可显示的聊天正文。', 'No visible chat text.')));
    return;
  }
  const stream = el('div', null, 'ledger-chat-stream');
  for (const message of messages) {
    const isUser = message.role === 'user';
    const item = el('div', null, 'ledger-chat-item');
    item.dataset.role = isUser ? 'user' : 'assistant';
    const meta = el('div', null, 'ledger-chat-meta');
    meta.append(
      el('span', isUser ? t('你', 'You') : roleLabel(message.role), 'ledger-chat-role'),
      el('span', stamp(message.at), 'ledger-chat-time'),
    );
    const bubble = el('div', message.text || '—', 'ledger-chat-bubble');
    item.append(meta, bubble);
    if (message.attachments?.length) {
      const pills = el('div', null, 'ledger-standby-pills');
      for (const att of message.attachments) pills.append(el('span', att, 'ledger-standby-pill'));
      item.append(pills);
    }
    stream.append(item);
  }
  container.append(stream);
}

function renderBoundaryTurnFold(label, messageId, sessionId) {
  const body = el('div', null, 'ledger-sub-body');
  body.append(note(t('展开后读取本条对话正文。', 'Expand to load chat text.')));
  const box = fold(label, t('查看对话', 'View chat'), body, null, true, messageId);
  box.firstElementChild.dataset.boundaryTurn = messageId;
  let loaded = false;
  box.addEventListener('toggle', () => {
    if (!box.open || loaded) return;
    loaded = true;
    body.replaceChildren(note(t('读取中…', 'Loading…')));
    void hub('context', { action: 'turn', messageId, sessionId }).then(data => {
      if (!box.isConnected) return;
      body.replaceChildren();
      renderChatTranscript(body, data.messages);
    }).catch(error => {
      loaded = false;
      if (box.isConnected) body.replaceChildren(note(error.message));
    });
  });
  return box;
}

function renderCheckpointFold(point, titleText, sessionId) {
  const body = el('div', null, 'ledger-fold-list');
  body.append(note(t('展开后读取压缩摘要。', 'Expand to load summary.')));
  const meta = point.from != null
    ? join([span(point), shortTokens(point.before) + ' → ' + shortTokens(point.after) + ' tok'])
    : t('展开查看', 'Expand');
  const box = fold(titleText, meta, body, 'archive', false, point.checkpointId || '');
  box.firstElementChild.dataset.checkpointId = point.checkpointId;
  let loaded = false;
  box.addEventListener('toggle', () => {
    if (!box.open || loaded) return;
    loaded = true;
    body.replaceChildren(note(t('读取中…', 'Loading…')));
    void hub('context', { action: 'checkpoint', checkpointId: point.checkpointId, sessionId }).then(data => {
      if (!box.isConnected) return;
      body.replaceChildren();
      body.append(facts([
        [t('覆盖范围', 'Coverage'), span(data)],
        [t('压缩前后估算', 'Estimated size'), count(data.estimatedTokensBefore) + ' → ' + count(data.estimatedTokensAfter) + ' tokens'],
      ]));
      for (const part of data.summary ?? []) body.append(el('pre', part, 'ledger-json'));
      for (const [label, id] of [
        [t('覆盖起点', 'First covered message'), data.firstMessageId],
        [t('覆盖终点', 'Last covered message'), data.lastMessageId],
        [t('边界后首条', 'First after boundary'), data.nextMessageId],
      ]) {
        if (id) body.append(renderBoundaryTurnFold(label, id, sessionId));
      }
    }).catch(error => {
      loaded = false;
      if (box.isConnected) body.replaceChildren(note(error.message));
    });
  });
  return box;
}

function renderToolFold(item, sessionId) {
  const body = el('div', null, 'ledger-sub-body');
  body.append(note(t('展开后读取工具记录。', 'Expand to load tool record.')));
  const box = fold(
    join([item.result.toolName, Boolean(item.result.isError) && t('出错', 'Error')]),
    shortTime(item.at),
    body,
    'terminal',
    true,
    item.result.callId || '',
  );
  box.firstElementChild.dataset.toolMessage = item.messageId;
  let loaded = false;
  box.addEventListener('toggle', () => {
    if (!box.open || loaded) return;
    loaded = true;
    body.replaceChildren(note(t('读取中…', 'Loading…')));
    void hub('context', { action: 'tool', messageId: item.messageId, sessionId }).then(data => {
      if (!box.isConnected) return;
      body.replaceChildren();
      body.append(facts([
        [t('时间', 'Time'), stamp(data.at)],
        [t('结果', 'Result'), data.isError ? t('出错', 'Error') : t('已返回', 'Returned')],
      ]));
      if (data.argumentsText) body.append(fold(t('调用参数', 'Arguments'), '', data.argumentsText, 'code', true));
      if (data.truncated) body.append(note(t('原记录已截断。', 'The source record was truncated.')));
      for (const part of data.content ?? []) {
        body.append(part.text != null ? el('pre', part.text, 'ledger-json') : note(join([part.type, part.mediaType, t('附件索引', 'Attachment reference')])));
      }
    }).catch(error => {
      loaded = false;
      if (box.isConnected) body.replaceChildren(note(error.message));
    });
  });
  return box;
}

function preview(parent, data, links) {
  const a = data.activity;
  const p = data.historyPolicy;
  const m = data.memory;
  const model = key => (key === 'session' ? t('跟随会话模型', 'Use chat model') : key === 'unavailable' ? t('不可用', 'Unavailable') : key);
  const expiry = data.lastActivityAt && data.lastActivityAt + data.duration.minutes * 60000;

  const segTokens = sumTokens(data.segments);
  const toolTokens = sumTokens(data.declarations) + sumTokens(data.deferred);
  const memTokens = Number(m?.tokens) || 0;
  const histTokens = Number(data.history?.estimatedTokens) || 0;
  const addTokens = Number(data.estimatedAdditions) || 0;

  const overview = renderTokenBreakdown({
    heading: reason(data.reason),
    subtitle: join([links.thread.name, data.provider, data.model, data.tier]),
    budget: data.latest?.capacity || data.contextWindow,
    segments: [
      { name: t('准则与人格', 'Instructions'), tokens: segTokens, color: 'var(--muted)' },
      { name: t('记忆与偏好', 'Memory'), tokens: memTokens, color: '#7a5cc7' },
      { name: t('工具声明', 'Tools'), tokens: toolTokens, color: '#d17a22' },
      { name: t('带入历史', 'History'), tokens: histTokens, color: 'var(--accent, #608571)' },
      { name: t('动态追加', 'Dynamic'), tokens: addTokens, color: '#2d8a5c' },
    ],
  });
  overview.append(statGrid([
    [t('冷却策略', 'Cooldown'), join([data.duration.minutes + ' min', reason(data.duration.source), data.duration.ttl]), expiry ? t('截止 ', 'Until ') + stamp(expiry) : ''],
    [t('消息与压缩', 'Messages'), join([count(data.sourceMessages) + t(' 条', ' msgs'), t('压缩', 'Compactions') + ' × ' + (a?.checkpoints.length ?? 0)])],
    [t('历史上限', 'History limit'), p.activities + t(' 活动 / ', ' act / ') + p.messages + t(' 条 / ', ' msgs / ') + shortTokens(p.budget)],
    [t('输入预测', 'Prediction'), model(data.predictionModel)],
    [t('活动时间', 'Activity'), a ? shortTime(a.startedAt) + ' – ' + shortTime(data.lastActivityAt) : ''],
    [t('待处理', 'Pending'), data.pending ? t('等待用户决定', 'Awaiting decision') : ''],
  ]));
  parent.append(overview);

  if (data.rebuild && data.sourceMessages) {
    parent.append(note(t('原始工具交换保留在篇章中，下次发送按历史预算重新选取正文与引用。', 'Tool exchanges stay in the chapter. The history budget selects messages and references on restart.')));
  }

  if (data.checkpoint) {
    const cpBody = facts([
      [t('覆盖范围', 'Coverage'), t('覆盖 ', 'Covered ') + count(data.checkpoint.covered) + t(' 条', ' msgs')],
      [t('边界类型', 'Boundary type'), data.checkpoint.summary ? t('带压缩摘要', 'Compaction summary') : t('会话重置边界', 'Session reset boundary')],
      ...(data.checkpoint.summary ? [[t('压缩前后估算', 'Estimated size'), count(data.checkpoint.before) + ' → ' + count(data.checkpoint.after) + ' tokens']] : []),
    ]);
    parent.append(fold(
      data.checkpoint.summary ? t('最近压缩', 'Latest compaction') : t('上次重建边界', 'Last restart boundary'),
      join([
        t('覆盖 ', 'Covered ') + count(data.checkpoint.covered) + t(' 条', ' msgs'),
        data.checkpoint.summary ? shortTokens(data.checkpoint.before) + ' → ' + shortTokens(data.checkpoint.after) + ' tok' : '',
      ]),
      cpBody,
      'archive',
      false,
      data.checkpoint.id || '',
    ));
  }
  if (data.inherited?.length) {
    const carriedBody = el('div', null, 'ledger-fold-list');
    for (const msg of data.inherited) {
      const line = el('div', null, 'ledger-op-row');
      line.append(
        el('strong', join([shortTime(msg.at), roleLabel(msg.role), msg.tool])),
        el('small', join([...(msg.media ?? [])]) || t('保留在当前上下文中', 'Retained in current context')),
      );
      setTip(line, msg.id);
      carriedBody.append(line);
    }
    parent.append(fold(t('沿用的历史消息', 'Retained messages'), count(data.inherited.length) + t(' 条', ' msgs'), carriedBody, 'chat'));
  }
  if (data.history) {
    parent.append(fold(t('本次带入的历史', 'Selected history'), cost(data.history.estimatedTokens), historyFacts(data.history), 'history'));
  }

  parent.append(title(t('装配构成', 'Assembly breakdown')));
  sections(parent, t('运行时准则与人格', 'Runtime instructions and persona'), data.segments, 'file');
  if (data.disabled?.length) {
    parent.append(fold(t('已关闭的指令', 'Disabled instructions'), data.disabled.length + t(' 项', ' items'), data.disabled.join('\n'), 'info'));
  }
  if (m) {
    const memBody = el('div', null, 'ledger-fold-list');
    memBody.append(
      note(join([t('下次刷新预算', 'Next refresh budget'), count(m.tokens) + ' / ' + count(m.budget), memoryModeLabel(m.mode)])),
      facts(m.fields.map(f => [
        { name: t('称呼', 'Name'), replyLanguage: t('回复语言', 'Language'), occupation: t('职业', 'Occupation'), instructions: t('通用说明', 'Instructions') }[f.field],
        join([f.value, { role: t('角色设置', 'Role'), chief: t('主秘书设置', 'Chief'), assistant: t('秘书称呼', 'Assistant'), profile: t('个人资料', 'Profile') }[f.source]]),
      ])),
    );
    for (const mod of m.modules) memBody.append(fold(moduleKindLabel(mod.kind), 'V' + mod.version, mod.body, null, true, mod.key || ''));
    memBody.append(row(t('查看选入与排除项', 'Review memory selection'), m.selected.length + ' / ' + (m.selected.length + m.excluded.length), links.memory, 'book'));
    parent.append(fold(
      t('记忆与偏好', 'Memory and preferences'),
      join([data.refresh ? t('刷新基线', 'Refresh baseline') : t('沿用原基线', 'Reuse baseline'), memTokens > 0 ? shortTokens(memTokens) + ' tok' : '']),
      memBody,
      'book',
    ));
  }
  if (data.additions) {
    parent.append(fold(t('动态追加', 'Dynamic additions'), cost(data.estimatedAdditions), data.additions, 'spark'));
  }
  sections(parent, t('直接工具声明', 'Direct declarations'), data.declarations, 'terminal');
  sections(parent, t('按需工具', 'Deferred tools'), data.deferred, 'cube');
  if (data.skills || data.mcp?.length) {
    parent.append(fold(
      t('技能与 MCP', 'Skills and MCP'),
      join([data.skills ? data.skills + t(' 项技能', ' skills') : '', data.mcp?.length ? data.mcp.length + ' MCP' : '']),
      [data.segments.find(s => s.id === 'skills-catalog')?.body, ...(data.mcp ?? [])].filter(Boolean).join('\n') || '—',
      'spark',
    ));
  }
  exclusions(parent, data.excluded);

  const c = data.compaction;
  const review = data.approval;
  parent.append(title(t('独立辅助指令', 'Auxiliary instructions')));
  parent.append(fold(
    t('压缩策略', 'Compaction'),
    join([c.enabled ? compactionModeLabel(c.mode) : t('已停用', 'Disabled'), model(c.modelLabel)]),
    c.instruction,
    'archive',
  ));
  const approvalBody = el('div', null, 'ledger-fold-list');
  approvalBody.append(
    fold(t('审批准则', 'Reviewer instructions'), '', review.systemPrompt, null, true),
    fold(t('宿主授权规则', 'Host authorization'), '', review.hostOverlayPrompt, null, true),
  );
  sections(approvalBody, t('审核工具', 'Review tools'), review.tools, 'terminal');
  parent.append(fold(t('审批策略', 'Approval'), join([approvalModeLabel(data.approvalMode), review.reviewerModelLabel]), approvalBody, 'shield'));

  if (data.permissionPending) parent.append(note(t('运行权限将在实际请求时确定。', 'Runtime permissions are pending.')));
  parent.append(note(t('估算生成于 ', 'Estimated at ') + stamp(data.generatedAt)));
}

function usageText(usage) {
  if (!usage) return t('未上报用量', 'Usage unknown');
  const measured = usage.cacheMeasuredInputTokens ?? usage.inputTokens;
  const rate = measured > 0 && usage.cachedInputTokens != null ? (usage.cachedInputTokens * 100 / measured).toFixed(1) + '%' : '—';
  return join([
    t('输入 ', 'In ') + count(usage.inputTokens),
    t('输出 ', 'Out ') + count(usage.outputTokens),
    (usage.cacheMeasuredInputTokens != null ? t('部分缓存命中 ', 'Partial cache hit ') : t('缓存命中 ', 'Cache hit ')) + rate,
    !usage.final && t('阶段采样', 'Partial sample'),
  ]);
}

function renderUsageSummary(parent, rows) {
  const final = rows.filter(r => r.usage?.final);
  const sumKey = (items, key) => {
    const known = items.filter(r => r.usage?.[key] != null);
    return known.length ? count(known.reduce((n, r) => n + r.usage[key], 0)) : '—';
  };
  const summaryCard = el('section', null, 'ledger-overview-card');
  summaryCard.append(statGrid([
    [t('实测请求', 'Requests'), final.length + ' / ' + rows.length],
    [t('累计输入', 'Input'), sumKey(final, 'inputTokens')],
    [t('累计输出', 'Output'), sumKey(final, 'outputTokens')],
    [t('缓存读取', 'Cache read'), sumKey(final, 'cachedInputTokens')],
  ]));
  const models = new Map();
  for (const r of rows) {
    const key = join([r.provider, r.model]) || t('未知模型', 'Unknown model');
    if (!models.has(key)) models.set(key, []);
    models.get(key).push(r);
  }
  if (models.size > 1) {
    const breakdown = el('div', null, 'ledger-fold-list');
    for (const [name, items] of models) {
      const fin = items.filter(r => r.usage?.final);
      breakdown.append(facts([[name + ' (' + items.length + ')', join([t('入 ', 'In ') + sumKey(fin, 'inputTokens'), t('出 ', 'Out ') + sumKey(fin, 'outputTokens')])]]));
    }
    summaryCard.append(fold(t('按模型分摊', 'By model'), models.size + t(' 个模型', ' models'), breakdown, 'barChart'));
  }
  parent.append(summaryCard);
}

function renderRequestRow(r, links, scope) {
  const control = row(
    join([
      shortTime(r.at),
      r.purpose === 'compaction' ? t('压缩', 'Compaction') : reason(r.reason),
      Boolean(r.routeChanged) && t('路由变化', 'Route changed'),
      reason(r.status) ?? t('未结算', 'Unsettled'),
    ]),
    join([r.model, usageText(r.usage)]),
    () => links.detail(r.id, scope.runId),
    r.status === 'failed' ? 'info' : 'barChart',
    r.id,
  );
  control.dataset.requestId = r.id;
  return control;
}

function renderTurnFold(turn, index, turnRequests, sessionId, links, scope) {
  const toolOutputs = (turn.outputs ?? []).filter(o => o.result);
  const toolLabel = toolOutputs.length === 1
    ? toolOutputs[0].result.toolName
    : toolOutputs.length > 1
      ? toolOutputs.length + t(' 次工具', ' tools')
      : '';
  const reqLabel = turnRequests.length > 0 ? turnRequests.length + t(' 次请求', ' reqs') : '';
  const turnTitle = t('第 {{n}} 轮', 'Turn {{n}}').replace('{{n}}', String(index + 1)) + ' · ' + shortTime(turn.startedAt);
  const turnMeta = join([reason(turn.status), toolLabel, reqLabel]);

  const turnBody = el('div', null, 'ledger-turn-body');
  const chatHost = el('div', null, 'ledger-turn-chat');
  chatHost.append(note(t('展开后读取本轮对话。', 'Expand to load chat text.')));
  turnBody.append(chatHost);

  if (toolOutputs.length) {
    const toolWrap = el('div', null, 'ledger-turn-section');
    toolWrap.append(el('span', t('工具调用', 'Tool calls'), 'ledger-turn-subhead'));
    for (const item of toolOutputs) toolWrap.append(renderToolFold(item, sessionId));
    turnBody.append(toolWrap);
  }

  if (turnRequests.length) {
    const reqWrap = el('div', null, 'ledger-turn-section');
    reqWrap.append(el('span', t('本轮模型请求', 'Turn requests'), 'ledger-turn-subhead'));
    const reqList = el('div', null, 'ledger-jump-group');
    for (const r of turnRequests) reqList.append(renderRequestRow(r, links, scope));
    reqWrap.append(reqList);
    turnBody.append(reqWrap);
  }

  const box = fold(turnTitle, turnMeta, turnBody, 'chat', false, turn.turnId || '');
  box.classList.add('ledger-turn-fold');
  box.dataset.turnId = turn.turnId;
  let loaded = false;
  box.addEventListener('toggle', () => {
    if (!box.open || loaded) return;
    loaded = true;
    chatHost.replaceChildren(note(t('读取中…', 'Loading…')));
    void hub('context', { action: 'turn', messageId: turn.inputId, sessionId }).then(data => {
      if (!box.isConnected) return;
      chatHost.replaceChildren();
      renderChatTranscript(chatHost, data.messages);
    }).catch(() => {
      if (box.isConnected) chatHost.replaceChildren(note(t('本轮对话正文受限或不可显示。', 'Chat text for this turn is restricted or unavailable.')));
    });
  });
  return box;
}

function renderActivityContent(container, actDetail, actRequests, sessionId, links, scope) {
  if (actDetail.checkpointIndex?.length) {
    container.append(title(t('压缩记录', 'Compactions')));
    for (const [i, point] of actDetail.checkpointIndex.entries()) {
      container.append(renderCheckpointFold(point, join([t('压缩 ', 'Compaction ') + (i + 1), shortTime(point.at)]), sessionId));
    }
  }

  const turns = actDetail.turns ?? [];
  if (turns.length) {
    container.append(title(t('对话轮次', 'Conversation turns')));
    if (turns.length < (actDetail.totalTurns ?? 0)) {
      container.append(note(t('部分轮次已隐藏或受限。', 'Some turns are hidden or restricted.')));
    }
    const turnIds = new Set(turns.map(item => item.turnId));
    const byTurn = new Map();
    const unmatched = [];
    for (const r of actRequests) {
      if (r.turn && turnIds.has(r.turn)) {
        if (!byTurn.has(r.turn)) byTurn.set(r.turn, []);
        byTurn.get(r.turn).push(r);
      } else {
        unmatched.push(r);
      }
    }
    for (const [idx, turn] of turns.entries()) {
      container.append(renderTurnFold(turn, idx, byTurn.get(turn.turnId) ?? [], sessionId, links, scope));
    }
    if (unmatched.length) {
      container.append(title(t('其他关联请求', 'Other requests')));
      const reqList = el('div', null, 'ledger-jump-group');
      for (const r of unmatched) reqList.append(renderRequestRow(r, links, scope));
      container.append(reqList);
    }
  } else if (actRequests.length) {
    container.append(title(t('关联请求', 'Associated requests')));
    const reqList = el('div', null, 'ledger-jump-group');
    for (const r of actRequests) reqList.append(renderRequestRow(r, links, scope));
    container.append(reqList);
  }
}

function ledgerView(parent, state, links, scope) {
  const { reqData, actList, latestDetail } = state;
  const rows = reqData?.rows ?? [];
  const sessionId = links.thread.sessionId;

  if (scope.messageId || scope.runId) {
    const banner = el('div', null, 'ledger-filter-banner');
    banner.append(
      el(
        'span',
        scope.messageId
          ? t('当前仅显示所选消息的关联请求', 'Showing requests for the selected message')
          : t('当前仅显示本次执行的关联请求', 'Showing requests for this run'),
        'ledger-filter-label',
      ),
      button(t('查看全部', 'Show all'), () => links.show({ action: 'ledger' }), 'ledger-filter-btn'),
    );
    parent.append(banner);
    if (reqData?.run) links.run(parent, reqData.run, true);
    if (!rows.length) {
      if (!reqData?.run) {
        parent.append(note(t('没有关联的模型请求。直接交付、语音或已清理记录可能没有请求可查。', 'No associated requests. Direct deliveries, voice or cleared history may have no records.')));
      }
      return;
    }
    renderUsageSummary(parent, rows);
    const reqList = el('div', null, 'ledger-jump-group');
    for (const r of rows) reqList.append(renderRequestRow(r, links, scope));
    parent.append(reqList);
    return;
  }

  const activitiesList = actList?.activities ?? [];
  if (!rows.length && !activitiesList.length) {
    parent.append(note(t('本篇章还没有对话活动或模型请求记录。', 'No activity or request records in this chapter.')));
    return;
  }

  if (rows.length) renderUsageSummary(parent, rows);

  const canShowTurns = activitiesList.length > 0;
  let mode = canShowTurns ? 'turns' : 'requests';
  const modeHost = el('div', null, 'ledger-mode-content');
  let turnsNode = null;
  let requestsNode = null;

  const buildTurnsNode = () => {
    const wrap = el('div', null, 'ledger-turns-wrap');
    const ordered = [...activitiesList].reverse();
    if (ordered.length === 1) {
      const act = ordered[0];
      const banner = el('div', null, 'ledger-activity-banner');
      banner.dataset.activityId = act.activityId;
      setTip(banner, act.activityId);
      const lead = el('span', null, 'ledger-activity-title');
      lead.append(icon('history', 14), el('strong', t('本次活动', 'Current activity') + ' · ' + shortTime(act.startedAt) + ' – ' + shortTime(act.lastActivityAt)));
      banner.append(
        lead,
        el('span', join([count(act.turns) + t(' 轮对话', ' turns'), count(act.checkpoints?.length ?? 0) + t(' 次压缩', ' compactions')]), 'ledger-activity-meta'),
      );
      wrap.append(banner);
      if (latestDetail) renderActivityContent(wrap, latestDetail, rows, sessionId, links, scope);
      else wrap.append(note(t('未能读取本次活动详情。', 'Unable to load activity details.')));
      return wrap;
    }

    const actIds = new Set(ordered.map(item => item.activityId));
    const byActivity = new Map();
    const orphanRows = [];
    for (const r of rows) {
      if (r.activity && actIds.has(r.activity)) {
        if (!byActivity.has(r.activity)) byActivity.set(r.activity, []);
        byActivity.get(r.activity).push(r);
      } else {
        orphanRows.push(r);
      }
    }

    for (const [idx, act] of ordered.entries()) {
      const actBody = el('div', null, 'ledger-activity-body');
      const actFold = fold(
        shortTime(act.startedAt) + ' – ' + shortTime(act.lastActivityAt),
        join([count(act.turns) + t(' 轮对话', ' turns'), count(act.checkpoints?.length ?? 0) + t(' 次压缩', ' compactions')]),
        actBody,
        'history',
        false,
        act.activityId,
      );
      actFold.classList.add('ledger-activity-group');
      actFold.firstElementChild.dataset.activityId = act.activityId;
      const actRows = byActivity.get(act.activityId) ?? [];
      if (idx === 0 && latestDetail) {
        actFold.open = true;
        renderActivityContent(actBody, latestDetail, actRows, sessionId, links, scope);
      } else {
        actBody.append(note(t('展开后读取该次活动详情。', 'Expand to load activity details.')));
        let loaded = false;
        actFold.addEventListener('toggle', () => {
          if (!actFold.open || loaded) return;
          loaded = true;
          actBody.replaceChildren(note(t('读取中…', 'Loading…')));
          void hub('context', { action: 'activity', activityId: act.activityId, sessionId }).then(detail => {
            if (!actFold.isConnected) return;
            actBody.replaceChildren();
            renderActivityContent(actBody, detail, actRows, sessionId, links, scope);
          }).catch(error => {
            loaded = false;
            if (actFold.isConnected) actBody.replaceChildren(note(error.message));
          });
        });
      }
      wrap.append(actFold);
    }

    if (orphanRows.length) {
      wrap.append(title(t('其他请求记录', 'Other requests')));
      const reqList = el('div', null, 'ledger-jump-group');
      for (const r of orphanRows) reqList.append(renderRequestRow(r, links, scope));
      wrap.append(reqList);
    }
    return wrap;
  };

  const buildRequestsNode = () => {
    const reqList = el('div', null, 'ledger-jump-group');
    for (const r of rows) reqList.append(renderRequestRow(r, links, scope));
    return reqList;
  };

  const drawMode = () => {
    if (mode === 'turns') {
      turnsNode ??= buildTurnsNode();
      modeHost.replaceChildren(turnsNode);
    } else {
      requestsNode ??= buildRequestsNode();
      modeHost.replaceChildren(requestsNode);
    }
  };

  if (canShowTurns && rows.length) {
    const bar = el('div', null, 'ledger-mode-bar');
    bar.append(el('h3', t('对话脉络与请求', 'Turns and requests'), 'hub-section-heading'));
    const switcher = el('div', null, 'ledger-mode-switch');
    switcher.setAttribute('role', 'group');
    switcher.setAttribute('aria-label', t('账本视图切换', 'Ledger view mode'));
    const buttons = [];
    for (const [id, label] of [
      ['turns', t('按对话轮次', 'By turns')],
      ['requests', t('按请求流水', 'By requests')],
    ]) {
      const btn = button(label, () => {
        if (mode === id) return;
        mode = id;
        for (const item of buttons) item.setAttribute('aria-pressed', String(item.dataset.ledgerMode === mode));
        drawMode();
      });
      btn.dataset.ledgerMode = id;
      btn.setAttribute('aria-pressed', String(id === mode));
      buttons.push(btn);
      switcher.append(btn);
    }
    bar.append(switcher);
    parent.append(bar);
  }

  drawMode();
  parent.append(modeHost);
}

function renderRequestMessage(msg, index, isTurnStart) {
  const partTok = (msg.parts ?? []).reduce((sum, x) => sum + (x.tokens ?? 0), 0);
  const callTok = (msg.calls ?? []).reduce((sum, c) => sum + (c.tokens ?? 0), 0);
  const msgTok = partTok + callTok;
  const heading = msg.role === 'assistant' && msg.calls?.length
    ? join(['#' + (index + 1), t('助手发起调用', 'Assistant tool call'), ...msg.calls.map(c => c.name)])
    : msg.result
      ? join(['#' + (index + 1), t('工具返回结果', 'Tool result'), msg.result])
      : join(['#' + (index + 1), roleLabel(msg.role)]);
  const meta = join([isTurnStart && t('本轮起点', 'Turn start'), msgTok > 0 ? shortTokens(msgTok) + ' tok' : '']);

  const msgBody = el('div', null, 'ledger-fold-list');
  let unretainedHashes = [];
  let unretainedTokens = 0;
  const flushUnretained = () => {
    if (!unretainedHashes.length) return;
    const label = join([
      t('运行时动态上下文（原文未重复留存）', 'Dynamic context (original text not retained)'),
      unretainedTokens > 0 ? cost(unretainedTokens) : '',
    ]);
    const item = el('p', label, 'ledger-unretained-note');
    setTip(item, 'SHA-256: ' + unretainedHashes.join(', '));
    msgBody.append(item);
    unretainedHashes = [];
    unretainedTokens = 0;
  };

  for (const part of msg.parts ?? []) {
    if (part.media || part.type !== 'text') {
      flushUnretained();
      msgBody.append(note(join([part.type, part.media, t('附件索引', 'Attachment reference')])));
    } else if (part.body == null) {
      unretainedHashes.push(part.version || 'unknown');
      unretainedTokens += Number(part.tokens) || 0;
    } else {
      flushUnretained();
      msgBody.append(el('pre', part.body));
    }
  }
  flushUnretained();

  for (const call of msg.calls ?? []) {
    const callBody = call.body != null
      ? el('pre', call.body)
      : el('p', t('调用参数原文未重复留存。', 'Call arguments not retained.'), 'ledger-unretained-note');
    if (call.body == null && call.version) setTip(callBody, 'SHA-256: ' + call.version);
    const callFold = fold(
      call.name,
      call.tokens > 0 ? shortTokens(call.tokens) + ' tok' : '',
      callBody,
      null,
      true,
      join([call.id, call.version ? 'SHA-256: ' + call.version : '']),
    );
    msgBody.append(callFold);
  }

  return fold(heading, meta, msgBody, msg.result || msg.calls?.length ? 'terminal' : 'chat', false, msg.callId || '');
}

function requestDetails(parent, data, links) {
  const f = data.facts;
  const u = data.usage;
  const i = data.index;
  const parts = data.parts;

  const overview = renderTokenBreakdown({
    heading: f.model || t('实际请求', 'Actual request'),
    subtitle: join([stamp(data.at), f.route?.provider, reason(f.status) ?? t('未结算', 'Unsettled')]),
    budget: f.route?.capacity,
    segments: i
      ? [
          { name: t('指令', 'Instructions'), tokens: Number(i.systemTokens) || 0, color: 'var(--muted)' },
          { name: t('工具', 'Tools'), tokens: Number(i.toolTokens) || 0, color: '#d17a22' },
          { name: t('消息文本', 'Messages'), tokens: Number(i.messageTokens) || 0, color: 'var(--accent, #608571)' },
        ]
      : [],
  });
  overview.append(note(usageText(u)));
  overview.append(statGrid([
    [t('启动方式', 'Start'), join([reason(f.start), purposeLabel(data.purpose)])],
    [t('路由协议', 'Route'), join([f.route?.provider, f.route?.protocol, Boolean(f.routeChanged) && t('路由变化', 'Route changed')])],
    [t('源消息 → 装配', 'Projected'), f.sourceMessages != null ? count(f.sourceMessages) + ' → ' + count(f.projectedMessages) : ''],
    [t('缓存读 / 写', 'Cache R/W'), u ? count(u.cachedInputTokens) + ' / ' + count(u.cacheWriteInputTokens) : ''],
  ]));
  parent.append(overview);

  if (f.boundary?.hasSummary && !links.thread.archived && !data.restricted) {
    parent.append(renderCheckpointFold(
      { checkpointId: f.boundary.checkpointId },
      t('本次采样使用的压缩摘要', 'Compaction summary used'),
      links.thread.sessionId,
    ));
  }

  if (data.restricted) parent.append(note(t('部分原文不可核验或已限制访问，仅展示可用记录。', 'Some sources cannot be verified or are restricted. Showing available records.')));

  sections(parent, t('当次指令', 'Sampled instructions'), parts?.segments, 'file');
  parent.append(fold(
    t('系统提示词', 'System prompt'),
    f.systemVersion ? t('已核验', 'Verified') : '',
    parts?.system || t('原文未留存或版本已变化。', 'Original unavailable or version changed.'),
    'file',
    false,
    f.systemVersion ? 'SHA-256: ' + f.systemVersion : '',
  ));
  if (parts?.declarations.length) sections(parent, t('当次工具声明', 'Sampled tools'), parts.declarations, 'terminal');
  else if (f.tools?.length) parent.append(fold(t('当次工具', 'Sampled tools'), f.tools.length + t(' 项', ' items'), f.tools.join('\n'), 'terminal'));

  if (f.hosted?.length) {
    const hosted = el('section', null, 'ledger-inline-card');
    const head = el('div', null, 'ledger-inline-head');
    head.append(icon('globe', 14), el('span', t('渠道内置工具', 'Hosted tools')));
    const pills = el('div', null, 'ledger-standby-pills');
    for (const name of f.hosted) pills.append(el('span', name, 'ledger-standby-pill'));
    hosted.append(head, pills);
    parent.append(hosted);
  }

  exclusions(parent, f.excluded);
  if (f.selectedHistory) parent.append(fold(t('历史选择', 'History selection'), cost(f.selectedHistory.estimatedTokens), historyFacts(f.selectedHistory), 'history'));
  if (f.memoryVersion) {
    const modules = new Map((f.learningModules ?? []).map(item => [item.key, item]));
    const selection = (f.memorySelection ?? []).filter(item => !modules.has(item.key));
    const memReason = f.memoryRestored
      ? t('压缩后恢复', 'Restored after compaction')
      : f.memoryInjected ? t('新增注入', 'New injection') : t('沿用基线或未启用', 'Reused or disabled');
    const budget = f.memoryTokens != null && f.memoryBudget != null ? shortTokens(f.memoryTokens) + ' / ' + shortTokens(f.memoryBudget) : '';
    const memRows = [
      ...[...selection, ...modules.values()].map(x => [join([moduleKindLabel(x.kind), x.key]), 'V' + x.version]),
      ...(f.memoryExcluded ?? []).map(x => [x.key, t('未选入 · ', 'Excluded · ') + reason(x.reason)]),
    ];
    const memBody = el('div', null, 'ledger-fold-list');
    if (memRows.length) memBody.append(facts(memRows));
    else memBody.append(note(t('本次请求沿用既有人格与记忆基线。', 'Reused existing persona and memory baseline.')));
    parent.append(fold(
      t('记忆与学习模块', 'Memory and learning'),
      join([memReason, budget]),
      memBody,
      'book',
      false,
      'SHA-256: ' + f.memoryVersion,
    ));
  }

  const messages = parts?.messages ?? [];
  const results = messages.filter(msg => msg.result).map(msg => ({
    name: msg.result,
    id: msg.callId,
    tokens: msg.parts.reduce((sum, item) => sum + (item.tokens ?? 0), 0),
  })).sort((a, b) => b.tokens - a.tokens);
  if (results.length) {
    parent.append(fold(t('工具结果占用', 'Tool result sizes'), results.length + t(' 项', ' items'), facts(results.map(x => [x.name, cost(x.tokens)])), 'terminal'));
  }

  if (messages.length) {
    parent.append(title(t('发送给模型的上下文消息', 'Context messages sent to model')));
    const splitAt = Number.isInteger(i?.turnStart) && i.turnStart > 0 && i.turnStart < messages.length ? i.turnStart : 0;
    if (splitAt > 0) {
      const carriedBody = el('div', null, 'ledger-fold-list');
      let carriedTok = 0;
      for (let idx = 0; idx < splitAt; idx++) {
        const msg = messages[idx];
        carriedTok += (msg.parts ?? []).reduce((s, p) => s + (p.tokens ?? 0), 0) + (msg.calls ?? []).reduce((s, c) => s + (c.tokens ?? 0), 0);
        carriedBody.append(renderRequestMessage(msg, idx, false));
      }
      parent.append(fold(
        t('带入的历史前文', 'Carried history'),
        join([count(splitAt) + t(' 条', ' msgs'), carriedTok > 0 ? shortTokens(carriedTok) + ' tok' : '']),
        carriedBody,
        'history',
      ));
    }
    for (let idx = splitAt; idx < messages.length; idx++) {
      parent.append(renderRequestMessage(messages[idx], idx, idx === i?.turnStart));
    }
  }

  if (i?.context?.length || i?.trailing) {
    const ctxTokens = (i.context ?? []).reduce((sum, item) => sum + (item.parts ?? []).reduce((s, p) => s + (p.tokens ?? 0), 0), 0);
    const dynFacts = facts([
      [t('上下文附加块', 'Context blocks'), i.context?.length ? join([count(i.context.length) + t(' 项', ' items'), cost(ctxTokens)]) : ''],
      [t('尾部附加指令', 'Trailing instruction'), i.trailing ? (cost(i.trailing.tokens) || t('已附带', 'Included')) : ''],
    ]);
    parent.append(fold(
      t('动态附加块', 'Dynamic attachments'),
      join([i.context?.length ? count(i.context.length) + t(' 项', ' items') : '', i.trailing && t('含尾部指令', 'With trailing')]),
      dynFacts,
      'code',
      false,
      JSON.stringify({ context: i.context, trailing: i.trailing }),
    ));
  }
}

function background(parent, data, links) {
  const { snapshot } = links;
  const idleLabels = [];

  if (snapshot.routines.length) {
    parent.append(title(t('定时例程', 'Scheduled routines')));
    const routineList = el('div', null, 'ledger-jump-group');
    for (const task of snapshot.routines) {
      routineList.append(row(
        task.title,
        join([planKindLabel(task.plan?.kind), reason(task.status), task.nextRunAt ? shortTime(task.nextRunAt) : '', reason(task.lastOutcome)]),
        () => links.task(task),
        'clock',
      ));
    }
    parent.append(routineList);
  }

  if (data.tasks.length) {
    const historyBody = el('div', null, 'ledger-fold-list');
    for (const run of data.tasks) links.run(historyBody, { ...run, runId: run.id });
    parent.append(fold(t('例程执行记录', 'Routine run log'), count(data.tasks.length) + t(' 条', ' runs'), historyBody, 'history'));
  } else {
    idleLabels.push(t('执行记录', 'Run log'));
  }

  const activeSections = [];
  if (data.followUps.length) {
    const followBody = el('div', null, 'ledger-fold-list');
    for (const event of data.followUps) {
      const open = row(
        join([sourceLabel(event.source), deliveryStateLabel(event.state), callStateLabel(event.callState)]),
        join([
          shortTime(event.at),
          event.matters > 0 ? count(event.matters) + t(' 个事项', ' matters') : '',
          event.dueAt ? t('预计送达 ', 'Due ') + shortTime(event.dueAt) : '',
        ]),
        () => links.followEvent(event.id),
        'bell',
        event.id,
      );
      open.dataset.followEvent = event.id;
      followBody.append(open);
    }
    const followFold = fold(t('事项跟进', 'Follow-ups'), count(data.followUps.length), followBody, 'bell');
    followFold.open = true;
    activeSections.push(followFold);
  } else {
    idleLabels.push(t('事项跟进', 'Follow-ups'));
  }

  for (const [label, items, iconName] of [
    [t('账号轮询', 'Account polling'), data.accounts, 'mail'],
    [t('主动研究', 'Proactive research'), data.research, 'spark'],
    [t('分身委托', 'Delegations'), data.delegations, 'people'],
    [t('输入预测', 'Prediction'), data.operations.filter(x => x.operation !== 'dream'), 'edit'],
    ['Dream', data.operations.filter(x => x.operation === 'dream'), 'book'],
  ]) {
    if (!items.length) {
      idleLabels.push(label);
      continue;
    }
    const body = el('div', null, 'ledger-fold-list');
    for (const x of items) {
      const actor = x.source
        ? sourceLabel(x.source)
        : x.specialistId
          ? (snapshot.specialists?.find(s => s.id === x.specialistId)?.name ?? x.specialistId)
          : x.trigger
            ? triggerLabel(x.trigger)
            : (x.model || label);
      const line = el('div', null, 'ledger-op-row');
      line.append(
        el('strong', join([shortTime(x.at), actor, reason(x.status)])),
        el('small', join([
          x.provider && x.model ? x.provider + ' · ' + x.model : x.model,
          x.failures != null ? t('失败 ', 'Failures ') + x.failures : '',
          x.requests != null ? (x.kind === 'operation' ? t('操作记录', 'Operation') : t('请求 ', 'Requests ') + x.requests) : '',
          x.inputTokens != null ? t('输入 ', 'In ') + count(x.inputTokens) : cost(x.estimatedInputTokens),
          x.outputTokens != null ? t('输出 ', 'Out ') + count(x.outputTokens) : '',
        ])),
      );
      body.append(line);
    }
    activeSections.push(fold(label, count(items.length), body, iconName));
  }

  if (activeSections.length) {
    parent.append(title(t('活跃后台活动', 'Active background activity')), ...activeSections);
  }

  if (idleLabels.length) {
    const standby = el('section', null, 'ledger-standby-card');
    standby.append(el('span', t('静默待命（暂无记录）', 'Idle channels (no records)'), 'ledger-standby-title'));
    const pills = el('div', null, 'ledger-standby-pills');
    for (const name of idleLabels) pills.append(el('span', name, 'ledger-standby-pill'));
    standby.append(pills);
    parent.append(standby);
  }

  parent.append(
    row(t('持续事项与近期活动', 'Follow-ups and recent activity'), t('查看触发事件、通知策略与交付结果', 'View triggers, policy and delivery'), links.recent, 'clock'),
    note(t('账号和研究显示最近检查点，未采样的调用不计作零用量。', 'Account and research rows show latest checkpoints. Missing measurements are unknown.')),
  );
}

const normalizeAction = act => (act === 'requests' || act === 'activities' || act === 'activity' ? 'ledger' : act);

export function contextPage({ dialog, thread, snapshot, task, memory, learning, recent, followEvent }, initial = {}) {
  const editor = document.querySelector('#editor');
  const sessionId = thread.sessionId;
  const d = dialog(t('上下文与运行详情', 'Context and runs'));
  editor.classList.add('context-panel');
  d.heading.backOnCancel = true;

  let generation = 0;
  let scope;
  const refreshBtn = tool('refresh', t('刷新', 'Refresh'), () => show(scope));
  const closeBtn = d.heading.querySelector('[aria-label="' + t('关闭', 'Close') + '"]');
  if (closeBtn) d.heading.insertBefore(refreshBtn, closeBtn);
  else d.heading.append(refreshBtn);

  const nav = el('nav', null, 'activity-filters');
  nav.setAttribute('aria-label', t('上下文视图', 'Context views'));
  const panel = el('section', null, 'ledger-body');
  const controls = el('div', null, 'ledger-controls');
  editor.append(nav, panel, controls);

  const links = {
    thread,
    snapshot,
    task,
    memory,
    recent,
    followEvent,
    show,
    inspect,
    detail: (requestId, runId) => inspect({ action: 'request', requestId, runId }),
    run(parent, run, open = false) {
      const routine = snapshot.routines.find(item => item.id === run.routineId);
      const record = routine ?? { id: run.routineId, title: run.title ?? run.routineId, removed: true, stopped: true };
      const body = el('div', null, 'ledger-fold-list');
      body.append(row(
        routine ? t('任务详情', 'Task details') : t('已删除计划的记录', 'Deleted plan history'),
        join([run.textState ? deliveryStateLabel(run.textState) : '', callStateLabel(run.callState)]),
        () => task(record, run.runId),
        'clock',
        run.runId,
      ));
      if (run.requests) {
        body.append(row(t('本次请求', 'Run requests'), run.requests + t(' 次请求', ' requests'), () => show({ action: 'ledger', runId: run.runId }), 'barChart', run.runId));
      }
      const group = fold(
        record.title,
        join([run.at ? shortTime(run.at) : '', reason(run.outcome), run.requests != null ? run.requests + t(' 次请求', ' reqs') : '']),
        body,
        'clock',
      );
      group.open = open;
      parent.append(group);
    },
  };

  function inspect(query) {
    const labels = {
      request: t('请求详情', 'Request details'),
      checkpoint: t('压缩摘要', 'Compaction summary'),
      tool: t('工具记录', 'Tool record'),
      turn: t('聊天原文', 'Chat text'),
    };
    const view = dialog(labels[query.action] ?? t('请求详情', 'Request details'));
    view.heading.backOnCancel = true;
    editor.classList.add('context-panel');
    const body = el('section', null, 'ledger-body');
    editor.append(body);
    let serial = 0;
    const load = async () => {
      const version = ++serial;
      body.replaceChildren(note(t('读取中…', 'Loading…')));
      try {
        const result = await hub('context', { ...query, sessionId });
        if (version !== serial || !editor.open || !view.heading.isConnected) return;
        body.replaceChildren();
        if (query.action === 'request') requestDetails(body, result, links);
        else if (query.action === 'turn') renderChatTranscript(body, result.messages);
        else body.append(el('pre', JSON.stringify(result, null, 2), 'ledger-json'));
      } catch (error) {
        if (version === serial) body.replaceChildren(note(error.message));
      }
    };
    return load();
  }

  async function show(rawNext) {
    const next = { ...rawNext, action: normalizeAction(rawNext.action) };
    scope = next;
    const version = ++generation;
    const tab = next.action;
    for (const b of nav.children) b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    panel.replaceChildren(note(t('读取中…', 'Loading…')));
    panel.scrollTop = 0;
    try {
      if (next.action === 'ledger') {
        const filtered = Boolean(next.messageId || next.runId);
        const reqQuery = {
          action: 'requests',
          sessionId,
          ...(next.messageId ? { messageId: next.messageId } : {}),
          ...(next.runId ? { runId: next.runId } : {}),
        };
        const [reqData, actList] = await Promise.all([
          hub('context', reqQuery),
          filtered || thread.archived ? Promise.resolve(null) : hub('context', { action: 'activities', sessionId }).catch(() => null),
        ]);
        const latestActId = actList?.activities?.length ? actList.activities.at(-1).activityId : null;
        const latestDetail = latestActId
          ? await hub('context', { action: 'activity', activityId: latestActId, sessionId }).catch(() => null)
          : null;
        if (version !== generation || !editor.open || !d.heading.isConnected) return;
        panel.replaceChildren();
        ledgerView(panel, { reqData, actList, latestDetail }, links, next);
        return;
      }
      const result = await hub('context', { ...next, sessionId });
      if (version !== generation || !editor.open || !d.heading.isConnected) return;
      panel.replaceChildren();
      if (next.action === 'preview') preview(panel, result, links);
      else background(panel, result, links);
    } catch (error) {
      if (version === generation) panel.replaceChildren(note(error.message));
    }
  }

  for (const [id, label] of [
    ['preview', t('当前装配', 'Current assembly')],
    ['ledger', t('对话与账本', 'Turns & ledger')],
    ['background', t('后台与任务', 'Background')],
  ]) {
    if (thread.archived && id !== 'ledger') continue;
    const tab = button(label, () => show({ action: id }));
    tab.dataset.tab = id;
    nav.append(tab);
  }

  if (!thread.archived) {
    const memBtn = button('', memory, 'ledger-footer-chip');
    memBtn.append(icon('book', 13), el('span', t('记忆与共享', 'Memory and sharing')));
    const learnBtn = button('', learning, 'ledger-footer-chip');
    learnBtn.append(icon('spark', 13), el('span', t('学习与人格', 'Learning and persona')));
    controls.append(memBtn, learnBtn);
  } else {
    controls.hidden = true;
  }

  d.heading.addEventListener('resume', () => {
    if (!panel.childElementCount && scope) void show(scope);
  });
  const selected = initial.messageId || initial.runId || thread.archived
    ? 'ledger'
    : normalizeAction(initial.action ?? 'preview');
  return show({ ...initial, action: selected });
}
