// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, locale, t } from './view.mjs';
import { deliveryStateLabel, sourceLabel } from './follow-up-page.mjs';

const stamp = value => value ? new Date(value).toLocaleString(locale()) : '—';
const count = value => Number.isFinite(value) ? value.toLocaleString(locale()) : '—';
const join = items => items.filter(x => x !== undefined && x !== null && x !== '' && x !== false).join(' · ');
const cost = value => Number.isFinite(value) ? '≈ ' + count(value) + ' tokens' : '';
const note = text => el('p', text, 'ledger-note');
const title = text => el('h3', text, 'hub-section-heading');
const reason = id => ({
  initial:t('首次装配','First assembly'), cooldown:t('冷却后重建','Restart after cooldown'),
  append:t('延续当前活动','Continue activity'), visibility:t('可见范围变化，重新装配','Rebuild after access change'),
  resume:t('恢复未完成活动','Resume pending work'), continuation:t('继续本轮','Continue turn'),
  background:t('独立后台执行','Background run'), channel:t('渠道策略','Channel policy'),
  user:t('自定义','Custom'), preset:t('渠道预设','Provider default'), fallback:t('默认时长','Default duration'),
  turn_selection:t('本轮未选用','Not selected this turn'), not_in_direct_declarations:t('未直接声明','Not directly declared'),
  target_scope:t('目标范围受限','Target restriction'), role_or_device:t('角色或设备限制','Role or device policy'),
  capability_or_plugin:t('能力策略或插件不可用','Capability or plugin unavailable'),
  read_only:t('任务只读','Read-only task'),task_selection:t('任务未选择','Not selected by task'),
  completed:t('已完成','Completed'),failed:t('失败','Failed'),interrupted:t('已中断','Interrupted'),
  running:t('进行中','Running'),cancelled:t('已取消','Cancelled'),
})[id] ?? id;

function fold(label, meta, body) {
  const box = el('details', null, 'ledger-fold');
  const head = el('summary', label);
  if (meta) head.append(el('small', meta));
  box.append(head);
  if (typeof body === 'string') box.append(el('pre', body));
  else if (body) box.append(body);
  return box;
}
function facts(rows) {
  const list = el('dl', null, 'ledger-facts');
  for (const [key, value] of rows) if (value !== undefined && value !== null && value !== '') {
    list.append(el('dt', key), el('dd', String(value)));
  }
  return list;
}
const row = (name, description, action) => {
  const item = button('', action, 'ledger-row');
  item.append(el('strong', name), el('small', description));
  return item;
};
function sections(parent, label, items = []) {
  if (!items.length) return;
  const group = fold(label, join([items.length, cost(items.reduce((n,item) => n + (item.tokens ?? item.estimatedTokens ?? 0),0))]));
  for (const item of items) {
    const detail = fold(item.title ?? item.name, join([cost(item.tokens ?? item.estimatedTokens),item.placement,item.enabled === false && t('已关闭','Disabled')]),
      item.body ?? item.content ?? t('仅留索引，当前无法核验原文。','Index only. Original unavailable.'));
    detail.append(note(join([item.source, item.cacheAffinity, item.version])));
    group.append(detail);
  }
  parent.append(group);
}
function exclusions(parent, items) {
  if (!items?.length) return;
  const group = fold(t('排除或未直接声明','Omitted or indirect'),items.length);
  group.append(facts(items.map(item => [item.name, reason(item.reason)])));
  parent.append(group);
}
function historyFacts(history) {
  return facts([
    [t('活动索引','Activities'),history.activities.join(', ') || '—'],
    [t('消息范围','Messages'),history.messages.join(', ') || '—'],
    [t('仅保留引用','References only'),history.references.join(', ') || '—'],
    [t('预算外','Excluded by budget'),history.excluded],
    [t('历史预算','History budget'),count(history.estimatedTokens) + ' / ' + count(history.historyTokenBudget)],
  ]);
}
function preview(parent, data, links) {
  const a = data.activity, p = data.historyPolicy, m = data.memory;
  const model = key => key === 'session' ? t('跟随会话模型','Use chat model') : key === 'unavailable' ? t('不可用','Unavailable') : key;
  const expiry = data.lastActivityAt && data.lastActivityAt + data.duration.minutes * 60000;
  parent.append(note(t('按当前配置估算，发送时再确定工具、权限和动态内容。','Estimated from current settings. Tools, permissions and dynamic content are resolved at dispatch.')),
    el('h3',reason(data.reason),'ledger-emphasis'),
    note(join([links.thread.name,data.provider,data.model,data.tier])),
    facts([
      [t('活动时间','Activity'), a && stamp(a.startedAt) + ' – ' + stamp(data.lastActivityAt)],
      [t('最后请求','Last request'), data.timing?.lastModelRequestAt && stamp(data.timing.lastModelRequestAt)],
      [t('冷却时间','Cooldown'),join([data.duration.minutes + ' min',reason(data.duration.source),data.duration.ttl,expiry ? stamp(expiry) : ''])],
      [t('待处理','Pending'), data.pending ? t('等待用户决定，保持活动','Awaiting your decision') : undefined],
      [t('模型窗口','Model window'),count(data.contextWindow)],
      [t('上次有效输入预算','Last input budget'),data.latest?.capacity && count(data.latest.capacity)],
      [t('输入预测','Prediction'),model(data.predictionModel)],
      [t('消息与压缩','Messages and summaries'),join([count(data.sourceMessages),t('本次活动压缩','Compactions') + ' × ' + (a?.checkpoints.length ?? 0)])],
      [t('历史上限','History limits'),p.activities + t(' 次活动',' activities') + ' / ' + p.messages + t(' 条消息',' messages') + ' / ' + count(p.budget) + ' tokens'],
    ]));
  if (data.rebuild && data.sourceMessages) parent.append(note(t('原始工具交换保留在篇章中。下次按历史预算重新选择正文与引用。','Tool exchanges stay in the chapter. The history budget selects messages and references on restart.')));
  if (data.latest?.request) parent.append(row(t('最近一次实际请求','Last actual request'),stamp(data.latest.at),()=>links.detail(data.latest.request)));
  if (a) parent.append(row(t('活动与压缩记录','Activity and compactions'),a.activityId,() => links.show({ action:'activity',activityId:a.activityId })));
  if (data.checkpoint) parent.append(fold(data.checkpoint.summary ? t('最近压缩','Latest compaction') : t('上次重建边界','Last restart'),
    join([t('覆盖消息','Covered messages') + ' × ' + data.checkpoint.covered, data.checkpoint.summary && count(data.checkpoint.before)+' → '+count(data.checkpoint.after)]),data.checkpoint.id));
  if (data.inherited?.length) {
    const carried = fold(t('沿用的历史消息','Retained messages'),count(data.inherited.length));
    for (const msg of data.inherited) carried.append(row(join([stamp(msg.at),msg.role,msg.tool]),
      join([msg.id,...msg.media]),()=>links.show({action:'requests',messageId:msg.id})));
    parent.append(carried);
  }
  if (data.history) parent.append(fold(t('本次带入的历史','Selected history'),cost(data.history.estimatedTokens),historyFacts(data.history)));
  parent.append(title(t('装配预览','Assembly preview')));
  sections(parent,t('运行时准则与人格','Runtime instructions and persona'),data.segments);
  if (data.disabled?.length) parent.append(fold(t('已关闭的指令','Disabled instructions'),data.disabled.length,data.disabled.join('\n')));
  if (m) {
    const detail = fold(t('记忆与偏好','Memory and preferences'),data.refresh ? t('刷新基线','Refresh baseline') : t('沿用原基线','Reuse baseline'));
    detail.append(note(join([t('下次刷新预算','Next refresh budget'),count(m.tokens)+' / '+count(m.budget),m.mode])),
      facts(m.fields.map(f => [{name:t('称呼','Name'),replyLanguage:t('回复语言','Language'),occupation:t('职业','Occupation'),instructions:t('通用说明','Instructions')}[f.field],
        join([f.value,{role:t('角色设置','Role'),chief:t('主秘书设置','Chief'),assistant:t('秘书称呼','Assistant'),profile:t('个人资料','Profile')}[f.source]])])));
    for (const module of m.modules) detail.append(fold(module.kind,'V'+module.version,module.body));
    detail.append(row(t('查看选入与排除项','Review memory selection'),m.selected.length+' / '+(m.selected.length+m.excluded.length),links.memory));
    parent.append(detail);
  }
  parent.append(fold(t('动态追加','Dynamic additions'),cost(data.estimatedAdditions),
    data.additions || t('暂无新增内容。沿用已有历史。','No new content. Reusing history.')));
  sections(parent,t('直接工具声明','Direct declarations'),data.declarations);
  sections(parent,t('按需工具','Deferred tools'),data.deferred);
  parent.append(fold(t('技能与 MCP','Skills and MCP'),join([data.skills + t(' 项技能',' skills'),(data.mcp?.length ?? 0)+' MCP']),
    [data.segments.find(s => s.id === 'skills-catalog')?.body, ...data.mcp ?? []].filter(Boolean).join('\n') || '—'));
  exclusions(parent,data.excluded);
  const c=data.compaction, review=data.approval;
  parent.append(title(t('独立辅助指令','Auxiliary instructions')),
    fold(t('压缩','Compaction'),join([c.enabled ? c.mode : t('已停用','Disabled'),model(c.modelLabel),c.sourceLabel]), c.instruction));
  const approval = fold(t('审批','Approval'),join([data.approvalMode,review.reviewerModelLabel]));
  approval.append(fold(t('审批准则','Reviewer instructions'),'',review.systemPrompt),
    fold(t('宿主授权规则','Host authorization'),'',review.hostOverlayPrompt));
  sections(approval,t('审核工具','Review tools'),review.tools);
  parent.append(approval);
  if (data.permissionPending) parent.append(note(t('运行权限将在实际请求时确定。','Runtime permissions are pending.')));
  parent.append(note(join([stamp(data.generatedAt),data.sessionId])));
}

const span = point => join([
  t('第 {{from}}–{{to}} 条','Messages {{from}}–{{to}}')
    .replaceAll('{{from}}', () => count(point.from))
    .replaceAll('{{to}}', () => count(point.to)),
  point.projection === 'tool_results' && t('仅工具结果','Tool results only'),
]);
function activities(parent,data,links) {
  if (!data.activities.length) parent.append(note(t('本篇章还没有对话活动。','No activity in this chapter.')));
  for (const item of data.activities.toReversed()) {
    const open = row(stamp(item.startedAt)+' – '+stamp(item.lastActivityAt),
      join([count(item.turns)+t(' 轮对话',' turns'),count(item.checkpoints.length)+t(' 次压缩',' compactions'),item.activityId]),
      ()=>links.show({action:'activity',activityId:item.activityId}));
    open.dataset.activityId=item.activityId;
    parent.append(open);
  }
}
function activity(parent,data,links) {
  parent.append(row(t('本篇章全部活动','All activities in this chapter'),data.activityId,()=>links.show({action:'activities'})),
    facts([[t('活动时间','Activity'),stamp(data.startedAt)+' – '+stamp(data.lastActivityAt)],
      [t('最后请求','Last request'),stamp(data.lastModelRequestAt)]]),
    row(t('查看这次活动的请求','View activity requests'),t('用量与缓存','Usage and cache'),
      ()=>links.show({action:'requests',activityId:data.activityId})));
  if (data.checkpointIndex.length) parent.append(title(t('压缩记录','Compactions')));
  for (const [i,point] of data.checkpointIndex.entries()) {
    const open = row(join([t('压缩','Compaction')+' '+(i+1),stamp(point.at)]),
      join([span(point),cost(point.before)+' → '+cost(point.after)]),
      ()=>links.inspect({action:'checkpoint',checkpointId:point.checkpointId}));
    open.dataset.checkpointId=point.checkpointId;
    parent.append(open);
  }
  parent.append(title(t('对话与工具','Turns and tools')));
  if (data.turns.length < data.totalTurns) parent.append(note(t('部分轮次已隐藏或受限。','Some turns are hidden or restricted.')));
  for (const turn of data.turns) {
    const box=fold(join([stamp(turn.startedAt),reason(turn.status)]),turn.turnId);
    box.dataset.turnId=turn.turnId;
    box.append(row(t('查看聊天原文','View chat text'),turn.inputId,()=>links.inspect({action:'turn',messageId:turn.inputId})),
      row(t('查看本轮请求','View turn requests'),turn.turnId,()=>links.show({action:'requests',messageId:turn.inputId})));
    for (const item of turn.outputs) if (item.result) {
      const tool = row(join([item.result.toolName,item.result.isError && t('出错','Error')]),
        join([stamp(item.at),item.result.callId]),()=>links.inspect({action:'tool',messageId:item.messageId}));
      tool.dataset.toolMessage=item.messageId;
      box.append(tool);
    }
    parent.append(box);
  }
}
function evidence(parent,data,links) {
  const text = value => el('pre',value,'ledger-json');
  parent.append(facts([[t('篇章','Chapter'),data.chapterSessionId],[t('活动','Activity'),data.activityId],
    [t('轮次','Turn'),data.turnId],[t('时间','Time'),data.at && stamp(data.at)]]));
  if (data.kind==='checkpoint') {
    parent.append(facts([[t('覆盖范围','Coverage'),span(data)],[t('压缩前后估算','Estimated size'),cost(data.estimatedTokensBefore)+' → '+cost(data.estimatedTokensAfter)],
      [t('压缩记录','Checkpoint'),data.checkpointId]]));
    for (const part of data.summary) parent.append(text(part));
    for (const [label,id] of [[t('覆盖起点','First covered message'),data.firstMessageId],
      [t('覆盖终点','Last covered message'),data.lastMessageId],[t('边界后首条','First after boundary'),data.nextMessageId]]) {
      if (id) parent.append(row(label,id,()=>links.inspect({action:'turn',messageId:id})));
    }
  } else if (data.kind==='turn') {
    if (!data.messages.length) parent.append(note(t('当前没有可显示的聊天正文。','No visible chat text.')));
    for (const message of data.messages) {
      parent.append(note(join([stamp(message.at),message.role,message.id])),text(message.text));
      if (message.attachments?.length) parent.append(note(message.attachments.join(' · ')));
    }
  } else {
    parent.append(facts([[t('工具','Tool'),data.toolName],[t('调用','Call'),data.callId],
      [t('消息','Message'),data.messageId],[t('结果','Result'),data.isError ? t('出错','Error') : t('已返回','Returned')]]));
    if (data.argumentsText) parent.append(fold(t('调用参数','Arguments'),'',data.argumentsText));
    if (data.truncated) parent.append(note(t('原记录已截断。','The source record was truncated.')));
    for (const part of data.content) parent.append(part.text != null ? text(part.text) : note(join([part.type,part.mediaType,t('附件索引','Attachment reference')])));
  }
}

function usageText(usage) {
  if (!usage) return t('未上报用量','Usage unknown');
  const measured = usage.cacheMeasuredInputTokens ?? usage.inputTokens;
  const rate = measured > 0 && usage.cachedInputTokens != null ? (usage.cachedInputTokens * 100 / measured).toFixed(1) + '%' : '—';
  return join([t('输入 ','In ')+count(usage.inputTokens),t('输出 ','Out ')+count(usage.outputTokens),
    (usage.cacheMeasuredInputTokens != null ? t('部分缓存命中 ','Partial cache hit ') : t('缓存命中 ','Cache hit '))+rate,
    !usage.final && t('阶段采样','Partial sample')]);
}
function requests(parent,data,links,scope) {
  const rows = data.rows;
  if (scope.messageId || scope.activityId || scope.runId) {
    parent.append(row(scope.messageId ? t('这条消息','This message') : scope.runId ? t('这次执行','This run') : t('这次活动','This activity'),
      join([scope.messageId ?? scope.runId ?? scope.activityId,t('查看整篇账本','All requests')]), () => links.show({action:'requests'})));
  }
  if (data.run) links.run(parent,data.run,true);
  if (!rows.length) {
    if (data.run) return;
    parent.append(note(t('没有关联的模型请求。直接交付、语音或已清理记录可能没有请求可查。','No associated requests. Direct deliveries, voice or cleared history may have no records.')));
    return;
  }
  const models = new Map();
  for (const r of rows) {
    const key = join([r.provider,r.model]) || t('未知模型','Unknown model');
    if (!models.has(key)) models.set(key,[]);
    models.get(key).push(r);
  }
  const totals = (label, items) => {
    const final = items.filter(r => r.usage?.final);
    const sum = key => {
      const known = final.filter(r => r.usage[key] != null);
      return known.length ? count(known.reduce((n,r) => n+r.usage[key],0)) + (known.length < final.length ? ' ('+known.length+'/'+final.length+')' : '') : '—';
    };
    const group = fold(label,items.length + t(' 次请求',' requests'));
    group.append(facts([[t('终值采样','Final usage'),final.length+' / '+items.length],
      [t('输入','Input'),sum('inputTokens')],[t('输出','Output'),sum('outputTokens')],
      [t('缓存读取','Cache read'),sum('cachedInputTokens')],[t('缓存写入','Cache write'),sum('cacheWriteInputTokens')]]));
    return group;
  };
  const overall = totals(t('实测用量','Measured usage'),rows);
  overall.open = true;
  for (const [name,items] of models) overall.append(totals(name,items));
  parent.append(overall);
  for (const r of rows) {
    const control = row(join([stamp(r.at),r.purpose === 'compaction' ? t('压缩','Compaction') : reason(r.reason),
      r.routeChanged && t('路由或预算变化','Route or budget changed'),reason(r.status) ?? t('未结算','Unsettled')]),
      join([r.model,usageText(r.usage)]),() => links.detail(r.id,scope.runId));
    control.dataset.requestId = r.id;
    parent.append(control);
  }
}

function requestDetails(parent,data,links) {
  const f=data.facts, u=data.usage, i=data.index, parts=data.parts;
  parent.append(el('h3',join([stamp(data.at),f.model]),'ledger-emphasis'),note(usageText(u)),
    note(t('记录于宿主发起采样时。渠道转换和内部处理不可见。','Observed at the host sampling boundary. Provider transformations and internals are unavailable.')),
    facts([
      [t('状态','Status'),join([reason(f.status) ?? t('未结算','Unsettled'),data.purpose,reason(f.start)])],
      [t('路由','Route'),join([f.route.provider,f.route.protocol,f.routeChanged && t('路由或预算变化','Route or budget changed')])],
      [t('有效输入预算','Input budget'),count(f.route.capacity)],
      [t('请求','Request'),data.request],[t('会话','Session'),data.sessionId],[t('轮次','Turn'),data.turn],
      [t('最近交互','Last activity'),f.previousActivityAt && stamp(f.previousActivityAt)],
      [t('上次请求','Prior request'),f.previousModelRequestAt && stamp(f.previousModelRequestAt)],
      [t('交付','Delivered'),data.deliveredAt && stamp(data.deliveredAt)],
      [t('源消息 → 装配','Source → projected'),count(f.sourceMessages)+' → '+count(f.projectedMessages)],
      [t('历史边界','Boundary'),f.boundary && join([f.boundary.checkpointId,f.boundary.covered])],
      [t('稳定前缀消息','Stable messages'),f.stablePrefixMessages],
      [t('缓存读取 / 写入','Cache read / write'),count(u?.cachedInputTokens)+' / '+count(u?.cacheWriteInputTokens)],
    ]));
  if (f.start !== 'background') {
    parent.append(row(t('同一活动','Same activity'),data.activity,() => links.show({action:'requests',activityId:data.activity})));
    if (!links.thread.archived && !data.restricted) {
      parent.append(row(t('活动与压缩记录','Activity and compactions'),data.activity,()=>links.show({action:'activity',activityId:data.activity})));
      if (f.boundary?.hasSummary) parent.append(row(t('查看当时的摘要','View summary used'),f.boundary.checkpointId,
        ()=>links.inspect({action:'checkpoint',checkpointId:f.boundary.checkpointId})));
    }
  }
  if (data.restricted) parent.append(note(t('部分原文不可核验或已限制访问，仅展示可用记录。','Some sources cannot be verified or are restricted. Showing available records.')));
  if (i) parent.append(note(join([t('指令','Instructions')+' '+cost(i.systemTokens),t('工具','Tools')+' '+cost(i.toolTokens),t('消息文本','Message text')+' '+cost(i.messageTokens)])));
  sections(parent,t('当次指令','Sampled instructions'),parts?.segments);
  parent.append(fold(t('系统提示词','System prompt'),f.systemVersion,parts?.system || t('原文未留存或版本已变化。','Original unavailable or version changed.')));
  if (parts?.declarations.length) sections(parent,t('当次工具声明','Sampled tools'),parts.declarations);
  else parent.append(fold(t('当次工具','Sampled tools'),f.toolVersion,(f.tools ?? []).join('\n') || '—'));
  if (f.hosted?.length) parent.append(note(t('渠道内置工具','Hosted tools')+' · '+f.hosted.join(', ')));
  exclusions(parent,f.excluded);
  if (f.selectedHistory) parent.append(fold(t('历史选择','History selection'),cost(f.selectedHistory.estimatedTokens),historyFacts(f.selectedHistory)));
  if (f.memoryVersion) {
    const modules = new Map((f.learningModules ?? []).map(item => [item.key,item]));
    const selection = (f.memorySelection ?? []).filter(item => !modules.has(item.key));
    const reason = f.memoryRestored ? t('压缩后恢复','Restored after compaction')
      : f.memoryInjected ? t('新增注入','New injection') : t('沿用基线或未启用','Reused or disabled');
    const budget = f.memoryTokens != null && f.memoryBudget != null ? count(f.memoryTokens)+' / '+count(f.memoryBudget)+' tokens' : '';
    parent.append(fold(t('记忆与学习模块','Memory and learning'),join([reason,budget]),
      [f.memoryVersion, ...[...selection,...modules.values()].map(x => join([x.kind,x.key,'V'+x.version])),
        ...(f.memoryExcluded ?? []).map(x => x.key+' · '+x.reason)].join('\n')));
  }
  const messages = parts?.messages ?? [];
  const results = messages.filter(msg => msg.result).map(msg => ({
    name: msg.result, id: msg.callId, tokens: msg.parts.reduce((sum,item) => sum + (item.tokens ?? 0),0),
  })).sort((a,b) => b.tokens-a.tokens);
  if (results.length) parent.append(fold(t('工具结果占用','Tool result sizes'), t('仅估算文本','Text estimates'),
    facts(results.map(x => [x.name,join([cost(x.tokens),x.id])]))));
  if (messages.length) parent.append(title(t('消息与工具结果','Messages and tool results')));
  for (const [index,msg] of messages.entries()) {
    const meta = join([index === i.turnStart && t('本轮起点','Turn start'),msg.callId,cost(msg.parts.reduce((sum,x) => sum+(x.tokens ?? 0),0))]);
    const item = fold(join([index+1,msg.role,msg.result,...msg.calls?.map(c => c.name) ?? []]),meta);
    for (const part of msg.parts) {
      if (part.media || part.type !== 'text') item.append(note(join([part.type,part.media,t('附件索引','Attachment reference')])));
      else item.append(part.body == null ? note(join([t('仅索引','Index only'),part.version])) : el('pre',part.body));
    }
    for (const call of msg.calls ?? []) item.append(fold(call.name,call.id,call.body ?? call.version));
    parent.append(item);
  }
  if (i?.context?.length || i?.trailing) parent.append(fold(t('动态附件索引','Dynamic context index'),'',JSON.stringify({context:i.context,trailing:i.trailing},null,2)));
}
function background(parent,data,links) {
  const {snapshot}=links;
  parent.append(title(t('例程与汇报','Routines and reports')));
  for (const task of snapshot.routines) parent.append(row(task.title,join([task.plan?.kind,task.status,task.nextRunAt && stamp(task.nextRunAt),task.lastOutcome]),() => links.task(task)));
  const history = fold(t('执行记录','Run log'),count(data.tasks.length));
  for (const run of data.tasks) links.run(history,{...run,runId:run.id});
  parent.append(history,title(t('后台活动','Background activity')));
  const follow = fold(t('事项跟进','Follow-ups'),count(data.followUps.length));
  for (const event of data.followUps) {
    const open = row(join([sourceLabel(event.source),deliveryStateLabel(event.state),event.callState]),
      join([stamp(event.at),event.matters > 0 && count(event.matters)+t(' 个事项',' matters'),
        event.dueAt && t('预计送达 ','Due ')+stamp(event.dueAt)]),()=>links.followEvent(event.id));
    open.dataset.followEvent=event.id;
    follow.append(open);
  }
  if (!data.followUps.length) follow.append(note(t('没有可用记录','No available records')));
  parent.append(follow);
  for (const [label,items] of [
    [t('账号轮询','Account polling'),data.accounts],[t('主动研究','Proactive research'),data.research],
    [t('分身委托','Delegations'),data.delegations],
    [t('输入预测','Prediction'),data.operations.filter(x=>x.operation !== 'dream')],
    ['Dream',data.operations.filter(x=>x.operation === 'dream')],
  ]) {
    const group = fold(label,count(items.length));
    for (const x of items) {
      group.append(note(join([stamp(x.at),x.source,x.specialistId,x.trigger,x.status,x.provider,x.model,
        x.failures != null && t('失败次数 ','Failures ')+x.failures,
        x.requests != null && (x.kind === 'operation' ? t('操作记录','Operation') : t('模型请求 ','Model requests ')+x.requests),
        x.inputTokens != null ? t('输入 ','In ')+count(x.inputTokens) : cost(x.estimatedInputTokens),
        x.outputTokens != null && t('输出 ','Out ')+count(x.outputTokens),x.request ?? x.id])));
    }
    if (!items.length) group.append(note(t('没有可用记录','No available records')));
    parent.append(group);
  }
  parent.append(note(t('账号和研究显示最近检查点。未采样的调用不计作零用量。','Account and research rows show latest checkpoints. Missing measurements are unknown.')),
    row(t('持续事项与近期活动','Follow-ups and recent activity'),t('查看触发事件和交付结果','View trigger and delivery'),links.recent));
}

export function contextPage({dialog,thread,snapshot,task,memory,learning,recent,followEvent}, initial = {}) {
  const editor = document.querySelector('#editor');
  const sessionId = thread.sessionId;
  const d = dialog(t('上下文与运行详情','Context and runs'));
  editor.classList.add('context-panel');
  d.heading.backOnCancel=true;
  const nav=el('nav',null,'activity-filters');
  nav.setAttribute('aria-label',t('上下文视图','Context views'));
  const panel=el('section',null,'ledger-body');
  const controls=el('div',null,'ledger-controls');
  editor.append(nav,panel,controls);
  let generation=0, scope;
  const links = {thread,snapshot,task,memory,recent,followEvent,show,inspect,
    detail:(requestId,runId)=>inspect({action:'request',requestId,runId}),
    run(parent,run,open=false) {
      const routine=snapshot.routines.find(task=>task.id===run.routineId);
      const record = routine ?? {id:run.routineId,title:run.title ?? run.routineId,removed:true,stopped:true};
      const group=fold(record.title,join([run.at && stamp(run.at),run.trigger,run.outcome,run.requests != null && t('模型请求 ','Model requests ')+run.requests]));
      group.open=open;
      group.append(row(routine ? t('任务详情','Task details') : t('已删除计划的记录','Deleted plan history'),
        join([run.textState,run.callState,run.runId]),()=>task(record,run.runId)));
      if (run.requests) group.append(row(t('本次请求','Run requests'),run.runId,()=>show({action:'requests',runId:run.runId})));
      parent.append(group);
    },
  };
  function inspect(query) {
    const labels={request:t('实际请求','Actual request'),checkpoint:t('压缩摘要','Compaction summary'),
      tool:t('工具记录','Tool record'),turn:t('聊天原文','Chat text')};
    const view=dialog(labels[query.action]);
    view.heading.backOnCancel=true;
    editor.classList.add('context-panel');
    const body=el('section',null,'ledger-body');
    editor.append(body);
    let serial=0;
    const load=async()=>{
      const version=++serial;
      body.replaceChildren(note(t('读取中…','Loading…')));
      try {
        const result=await hub('context',{...query,sessionId});
        if (version!==serial || !editor.open || !view.heading.isConnected) return;
        body.replaceChildren();
        if (query.action==='request') requestDetails(body,result,{...links,show:next=>{scope=next;return view.back();}});
        else evidence(body,result,links);
      } catch (error) {if (version===serial) body.replaceChildren(note(error.message));}
    };
    view.heading.addEventListener('resume',load);
    return load();
  }
  async function show(next) {
    const restoring = scope===next && next.action==='activity';
    const expanded = new Set(restoring ? [...panel.querySelectorAll('details[open][data-turn-id]')].map(d=>d.dataset.turnId) : []);
    const scroll = restoring ? panel.scrollTop : 0;
    scope=next;
    const version=++generation;
    const tab=next.action==='activity' ? 'activities' : next.action;
    for (const b of nav.children) b.setAttribute('aria-pressed',String(b.dataset.tab===tab));
    panel.replaceChildren(note(t('读取中…','Loading…')));
    panel.scrollTop=0;
    try {
      const result=await hub('context',{...next,sessionId});
      if (version!==generation || !editor.open || !d.heading.isConnected) return;
      panel.replaceChildren();
      if (next.action==='preview') preview(panel,result,links);
      else if (next.action==='activities') activities(panel,result,links);
      else if (next.action==='activity') {
        activity(panel,result,links);
        for (const box of panel.querySelectorAll('details[data-turn-id]')) box.open=expanded.has(box.dataset.turnId);
        panel.scrollTop=scroll;
      }
      else if (next.action==='background') background(panel,result,links);
      else requests(panel,result,links,next);
    } catch (error) {
      if (version===generation) panel.replaceChildren(note(error.message));
    }
  }
  for (const [id,label] of [['preview',t('下次装配','Next preview')],['activities',t('活动与压缩','Activities')],
    ['requests',t('运行账本','Requests')],['background',t('后台与任务','Background')]]) {
    if (thread.archived && id!=='requests') continue;
    const tab=button(label,()=>show({action:id}));
    tab.dataset.tab=id;
    nav.append(tab);
  }
  controls.append(button(t('刷新','Refresh'),()=>show(scope),'secondary-action'));
  if (!thread.archived) controls.append(button(t('记忆与共享','Memory and sharing'),memory,'secondary-action'),
    button(t('学习与人格','Learning and persona'),learning,'secondary-action'));
  d.heading.addEventListener('resume',()=>show(scope));
  const selected = initial.messageId || initial.runId || thread.archived ? 'requests' : initial.action ?? 'preview';
  return show({action:selected,...initial});
}
