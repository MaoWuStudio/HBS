// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, newId, showError, showNotice, t } from './view.mjs';
import { localDateTimeValue, openHubSettings, renderRunReceipt, routineDetails } from './forms.mjs';
import { deliveryStateLabel, editor, eventSummary, fact, isOpen, matterChoices, page, sourceLabel, stamp, statusLabel } from './follow-up-page.mjs';
import { openDiscovery } from './discovery.mjs';
import { timeZoneField } from './time-zone.mjs';

const list = () => hub('followUp', { action: 'list' });
const write = (action, input) => hub('followUp', { action, requestId: newId(), ...input });
const target = item => ({ id: item.id, version: item.version });
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const missing = () => new Error(t('原记录已失效或无权查看。', 'The original record is unavailable or access has changed.'));
const deliveryOptions = () => [
  ['record', t('仅记录', 'Record only')], ['digest', t('汇总告知', 'Daily digest')],
  ['message', t('即时消息', 'Message')], ['call', t('即时消息并允许来电', 'Message and allow calls')],
];
const deliveryLabel = mode => deliveryOptions().find(([key]) => key === mode)?.[1];

function quietLabel(q) {
  if (!q?.enabled || q.start === q.end) return t('未启用', 'Off');
  return [q.start + ' – ' + q.end, q.timeZoneMode === 'system' ? localZone() : q.timeZone || localZone()].join(' · ');
}

function eventFeedback(item, d, onChange) {
  const options = el('div', null, 'activity-toolbar');
  const send = async action => {
    const result = await write(action, { eventId: item.id });
    if (d.current()) onChange(result);
  };
  if (item.state === 'pending' || item.state === 'sent') {
    options.append(d.submit(t('忽略这次', 'Dismiss this update'), () => send('ignore'), 'secondary-action'));
    options.append(button(t('稍后提醒', 'Remind me later'), () => snooze({ eventId: item.id }), 'secondary-action'));
  }
  if (item.matterId || item.muted !== undefined || item.source === 'usage') {
    options.append(d.submit(item.muted ? t('恢复主题提醒', 'Unmute topic') : t('静音此主题', 'Mute topic'),
      () => send(item.muted ? 'unmute' : 'mute'), 'secondary-action'));
  }
  if (options.childElementCount) editor.append(options);
}

function snooze(input) {
  const d = page(t('稍后提醒', 'Remind me later'));
  const until = d.field(t('提醒时间', 'Remind at') + ' · ' + localZone(), '', 'datetime-local');
  d.hint(t('仅延后通知，已授权的工作继续执行。', 'Only notifications are deferred. Authorized work continues.'));
  d.watch(() => until.value);
  d.finish(d.submit(t('确定', 'Apply'), async () => {
    const at = Date.parse(until.value);
    if (!(at > Date.now())) throw new Error(t('请选择未来时间。', 'Choose a future time.'));
    await write('snooze', { ...input, until: at });
    if (d.current()) await d.back();
  }));
}

async function openPolicy(snapshot) {
  const d = page(t('跟进通知', 'Follow-up notifications'));
  const { policy } = await list();
  if (!d.current()) return;
  const delivery = d.field(t('默认通知方式', 'Default delivery'), policy.delivery, 'text', deliveryOptions());
  const timeZone = timeZoneField(t('汇总时区', 'Digest time zone'), policy, d.registerCleanup);
  const digestTime = d.field(t('每日汇总时间', 'Daily digest time'), policy.digestTime, 'time', undefined, { timeZone: timeZone.resolve });
  digestTime.required = true;
  editor.append(timeZone.wrap);
  d.hint(t('单独设置的事项使用自己的通知方式。来电需明确开启，桌面关闭时无法实时送达。', 'Individual follow-ups can override this setting. Calls are opt-in. Delivery requires the desktop app to be running.'));
  fact(t('工作台免打扰', 'Workbench quiet hours'), quietLabel(policy.quietHours));
  fact(t('主动研究免打扰', 'Research quiet hours'), quietLabel(snapshot().proactiveResearch?.quietHours));
  d.hint(t('跟进通知遵守工作台免打扰。主动研究有独立时段，临近截止时可能提前提醒。', 'Follow-ups observe workbench quiet hours. Research has its own schedule and may notify near a deadline.'));
  const read = () => ({ delivery: delivery.value, digestTime: digestTime.value, ...timeZone.read() });
  d.watch(read);
  d.finish(d.submit(t('保存', 'Save'), async () => {
    await write('policy', read());
    if (d.current()) await d.back();
  }));
}

function editMatter(item, sessionId) {
  const d = page(item ? t('编辑事项', 'Edit follow-up') : t('新建持续事项', 'New follow-up'));
  const title = d.field(t('事项名称', 'Title'), item?.title);
  const goal = d.field(t('目标', 'Goal'), item?.goal, 'textarea');
  const next = d.field(t('下一步', 'Next step'), item?.next);
  const due = d.field(t('独立提醒', 'Independent reminder') + ' · ' + localZone(), item?.dueAt != null ? localDateTimeValue(item.dueAt) : '', 'datetime-local');
  const originalDue = due.value;
  const before = item?.calendar && d.field(t('会前提醒（分钟）', 'Minutes before meeting'), item.calendar.minutesBefore ?? '', 'number');
  if (before) before.min = '0';
  const delivery = d.field(t('通知方式', 'Delivery'), item?.delivery ?? '', 'text', [
    ['', t('跟随默认设置', 'Use default')], ...deliveryOptions(),
  ]);
  const progress = d.field(t('当前进度', 'Progress'), item?.progress, 'textarea');
  const finishWhen = d.field(t('完成条件', 'Finish when'), item?.finishWhen);
  const status = item && item.status !== 'paused' && d.field(t('当前状态', 'Current status'), item.status, 'text',
    ['active', 'waiting_user', 'waiting_external'].map(key => [key, statusLabel(key)]));
  const read = () => ({
    title: title.value.trim(), goal: goal.value.trim(), next: next.value.trim(),
    progress: progress.value.trim(), finishWhen: finishWhen.value.trim(),
    delivery: delivery.value || null, ...(status && { status: status.value }),
    ...(due.value !== originalDue && { dueAt: due.value ? Date.parse(due.value) : null }),
    ...(before && { minutesBefore: before.value ? before.valueAsNumber : null }),
  });
  d.watch(read);
  const requestId = newId();
  d.finish(d.submit(t('保存', 'Save'), async () => {
    if (item && !d.heading.hasEdits()) return d.back();
    const input = read();
    if (!input.title) throw new Error(t('请填写事项名称。', 'Enter a title.'));
    if (!item && !input.goal) delete input.goal;
    if (!due.checkValidity()) throw new Error(t('请检查独立提醒时间。', 'Check the reminder time.'));
    if (before && !before.checkValidity()) throw new Error(t('请检查会前提醒时间。', 'Check the meeting reminder time.'));
    await write(item ? 'update' : 'create', { requestId, ...(item ? target(item) : { sessionId }), ...input });
    if (d.current()) await d.back();
  }));
}

function confirmEnd(matter, action) {
  const forget = action === 'forget';
  const label = forget ? t('忘记事项', 'Forget follow-up')
    : action === 'stop' ? t('停止跟进', 'Stop following') : t('取消事项', 'Cancel follow-up');
  const d = page(label);
  editor.append(el('h3', matter.title));
  d.hint(forget
    ? t('将永久删除此事项专属的内容、建议和关联，停止专属工作。原会话、文档、独立任务和用量统计仍会保留。', 'Permanently remove the follow-up, its suggestions and links, and stop its own work. Original chats, documents, independent tasks and usage records remain.')
    : t('停止此事项的后续跟进并保留历史。共享任务继续运行，已发出的操作无法撤回。', 'Stop future follow-ups and retain the history. Shared tasks continue. Actions already sent cannot be recalled.'));
  d.finish(d.submit(label, async () => {
    await write(action, target(matter));
    if (d.current()) await d.back();
  }, 'danger-btn'));
}

function associate(item, options, kind) {
  const d = page(t('关联事项', 'Link follow-up'));
  const field = d.field(kind === 'event' ? t('事项', 'Follow-up') : t('例程', 'Routine'), '', 'text',
    [['', t('请选择', 'Choose one')], ...matterChoices(options)]);
  if (kind === 'routine') d.hint(t('关联现有例程，不改变其执行计划。', 'Link this routine without changing its schedule.'));
  d.finish(d.submit(t('关联', 'Link'), async () => {
    const selected = options.find(x => x.id === field.value);
    if (!selected) throw new Error(t('请先选择关联对象。', 'Choose an item to link.'));
    await write('associate', kind === 'event'
      ? { ...target(selected), eventId: item.id }
      : { ...target(item), routineId: selected.id });
    if (d.current()) await d.back();
  }));
}

function calendarFacts(item) {
  const meeting = item.calendar;
  if (!meeting) return;
  const status = {
    verified: t('已核查', 'Verified'), unavailable: t('无法核查', 'Unable to verify'),
    cancelled: t('会议已取消', 'Meeting cancelled'), removed: t('已移除', 'Removed'),
  }[meeting.state];
  let range = [meeting.start, meeting.end].filter(Boolean).join(' – ');
  if (meeting.start.includes('T') && meeting.end?.includes('T')) {
    try {
      range = new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', {
        timeZone: meeting.timeZone, dateStyle: 'medium', timeStyle: 'short',
      }).formatRange(new Date(meeting.start), new Date(meeting.end));
    } catch { /* Keep original timestamps when the time zone cannot be resolved. */ }
  }
  editor.append(el('h3', meeting.title));
  fact(t('日历', 'Calendar'), [status, meeting.reason].filter(Boolean).join(' · '));
  fact(t('时间', 'Time'), [range, meeting.timeZone].filter(Boolean).join(' · '));
  if (meeting.minutesBefore != null) fact(t('会前提醒', 'Reminder'), t(meeting.minutesBefore + ' 分钟', meeting.minutesBefore + ' min'));
  if (meeting.checkedAt) fact(t('最近核查', 'Last checked'), stamp(meeting.checkedAt));
}

function sectionRow(title, detail, action) {
  const node = button('', action, 'settings-row');
  node.append(el('strong', title), el('small', detail));
  editor.append(node);
}

export function createFollowUp({ snapshot, refresh, currentThread, threads, select }) {
  function detail(kind, id, saved, replace = false) {
    const d = page(kind === 'matter' ? t('事项详情', 'Follow-up details') : t('来源与通知', 'Source and delivery'), replace);
    const reload = async () => {
      const data = await list();
      if (d.current()) detail(kind, id, data, true);
    };
    d.onResume(reload);
    const render = data => {
      if (!d.current()) return;
      const item = (kind === 'matter' ? data.matters : data.events).find(x => x.id === id);
      if (!item) {
        if (replace) return d.back();
        throw missing();
      }
      const update = result => detail(kind, id, result, true);
      if (kind === 'matter') showMatter(d, item, data, update);
      else showEvent(d, item, data, update);
    };
    return saved ? render(saved) : list().then(render);
  }

  async function open(eventId, link) {
    const result = await hub('followUp', { action: 'open', eventId });
    if (!link.isConnected) return;
    if (result.opened?.matterId) return detail('matter', result.opened.matterId, result);
    if (result.opened?.sessionId || result.opened?.usageId) {
      if (editor.open) editor.close();
      return;
    }
    return detail('event', eventId, result);
  }

  function showMatter(d, item, data, update) {
    d.heading.dataset.matter = item.id;
    editor.append(el('h3', item.title));
    if (item.goal && item.goal !== item.title) editor.append(el('p', item.goal));
    fact(t('状态', 'Status'), statusLabel(item.status) + ' · ' + stamp(item.updatedAt));
    fact(t('当前进度', 'Progress'), item.progress);
    fact(t('下一步', 'Next step'), item.next);
    fact(t('独立提醒', 'Reminder'), item.dueAt != null ? stamp(item.dueAt, item.timeZone) + ' · ' + item.timeZone : '');
    fact(t('完成条件', 'Finish when'), item.finishWhen);
    const mode = item.delivery ?? data.policy.delivery;
    fact(t('通知', 'Notifications'), item.muted ? t('已静音', 'Muted') : deliveryLabel(mode));
    if (item.snoozeUntil > Date.now()) fact(t('延后至', 'Deferred until'), stamp(item.snoozeUntil));
    calendarFacts(item);
    const act = async action => {
      const result = await write(action, target(item));
      if (d.current()) update(result);
    };
    if (isOpen(item)) {
      const bar = el('div', null, 'activity-toolbar');
      const paused = item.status === 'paused';
      bar.append(button(t('编辑与改期', 'Edit or reschedule'), () => editMatter(item), 'primary'),
        d.submit(paused ? t('恢复', 'Resume') : t('暂停', 'Pause'), () => act(paused ? 'resume' : 'pause'), 'secondary-action'),
        d.submit(item.muted ? t('恢复提醒', 'Unmute') : t('静音', 'Mute'), () => act(item.muted ? 'unmute' : 'mute'), 'secondary-action'),
        button(t('稍后提醒', 'Remind later'), () => snooze(target(item)), 'secondary-action'));
      if (item.calendar && !paused) bar.append(d.submit(t('核查日历', 'Check calendar'), () => act('check'), 'secondary-action'));
      editor.append(bar);
    }
    const routines = snapshot().routines;
    for (const [index, sessionId] of item.sessionIds.entries()) {
      const thread = threads().find(x => x.sessionId === sessionId);
      sectionRow(thread?.name || t('关联会话 ', 'Linked chat ') + (index + 1), t('打开会话', 'Open chat'), async () => {
        if (thread) {
          const latest = await list();
          if (!d.current()) return;
          if (!latest.matters.some(x => x.id === item.id && x.sessionIds.includes(sessionId)) ||
              !threads().some(x => x.sessionId === sessionId)) throw missing();
          return select(sessionId);
        }
        const { opened } = await hub('followUp', { action: 'open', id: item.id, sessionId });
        if (!d.current()) return;
        if (opened?.sessionId !== sessionId) throw missing();
        editor.close();
      });
    }
    for (const id of item.routineIds) {
      const routine = routines.find(x => x.id === id);
      if (routine) sectionRow(routine.title, t('关联例程', 'Linked routine'), () => routineDetails(routine));
      else d.hint(t('关联例程已不可用', 'Linked routine unavailable'));
    }
    const available = routines.filter(x => !item.routineIds.includes(x.id));
    if (isOpen(item) && available.length) editor.append(button(t('关联例程', 'Link routine'), () => associate(item, available, 'routine'), 'inline-link-btn'));
    const related = data.events.filter(e => e.matterIds.includes(item.id));
    if (related.length) editor.append(el('h3', t('进展与来源', 'Updates and sources')));
    for (const event of related) {
      sectionRow(eventSummary(event), sourceLabel(event.source) + ' · ' + stamp(event.at), () => detail('event', event.id));
    }
    d.finish(
      ...(isOpen(item) ? [
        d.submit(t('标记完成', 'Mark complete'), () => act('complete'), 'footer-action'),
        button(t('取消事项', 'Cancel follow-up'), () => confirmEnd(item, 'cancel'), 'footer-action'),
      ] : []),
      button(t('忘记事项', 'Forget follow-up'), () => confirmEnd(item, 'forget'), 'danger-btn'),
    );
  }

  function showEvent(d, item, data, update) {
    d.heading.dataset.event = item.id;
    editor.append(el('h3', item.title));
    if (item.body !== item.title) editor.append(el('p', eventSummary(item)));
    fact(t('来源', 'Source'), sourceLabel(item.source) + ' · ' + stamp(item.at));
    fact(t('通知', 'Delivery'), [deliveryStateLabel(item.state), item.reason].filter(Boolean).join(' · '));
    if (item.dueAt) fact(t('预计送达', 'Expected delivery'), stamp(item.dueAt));
    if (item.callState) {
      const receipt = renderRunReceipt({ delivery: { call: { state: item.callState } } });
      if (receipt?.childElementCount) editor.append(receipt);
      else fact(t('来电', 'Call'), item.callState);
    }
    if (item.source === 'mail') {
      d.hint(t('这里只保留这次来信的摘要。是否仍在使用服务需另行核查。', 'Only the mail summary is shown here. Current service activity requires a separate check.'));
    } else if (item.label || item.sessionId || item.source === 'usage') {
      const link = button(item.label || t('查看来源', 'Open source'), () => open(item.id, link), 'inline-link-btn');
      editor.append(link);
    }
    eventFeedback(item, d, update);
    const related = data.matters.filter(m => item.matterIds.includes(m.id));
    for (const m of related) {
      sectionRow(m.title, statusLabel(m.status), () => detail('matter', m.id));
    }
    const options = data.matters.filter(m => isOpen(m) && !item.matterIds.includes(m.id));
    if (options.length) editor.append(button(t('关联事项', 'Link follow-up'), () => associate(item, options, 'event'), 'inline-link-btn'));
    editor.append(button(t('跟进通知', 'Follow-up notifications'), () => openPolicy(snapshot), 'secondary-action'));
  }

  async function deleteSource(item) {
    const d = page(t('永久删除会话', 'Delete chat permanently'));
    editor.append(el('h3', item.title || item.contactName));
    d.hint(t('消息和附件将永久删除，原文引用失效。独立委托默认保留。', 'Messages and attachments will be permanently deleted. Source links will expire. Independent follow-ups remain by default.'));
    const result = await list().catch(error => { if (d.current()) showError(error); });
    if (!d.current()) return;
    if (!result) d.hint(t('未能读取关联事项。继续删除只会清理会话。', 'Linked follow-ups could not be loaded. Deleting will remove the chat only.'));
    const links = data => data.matters.filter(m => isOpen(m) && m.sessionIds.includes(item.sessionId));
    const linked = result ? links(result) : [];
    if (linked.length) fact(t('关联事项', 'Linked follow-ups'), linked.map(m => m.title).join('\n'));
    const cancel = linked.length && d.field(t('同时取消以上事项的跟进', 'Also cancel these follow-ups'), false, 'checkbox');
    d.finish(d.submit(t('彻底删除', 'Delete permanently'), async () => {
      const cancelMatters = Boolean(cancel && cancel.checked);
      if (cancelMatters) {
        const latest = links(await list());
        if (!d.current()) return;
        if (linked.length !== latest.length || !linked.every(x => latest.some(y => x.id === y.id && x.version === y.version))) {
          throw new Error(t('关联事项已变更，请返回后重新查看。', 'Linked follow-ups have changed. Go back and review them again.'));
        }
      }
      await hub('deleteLifecycleSession', { sessionId: item.sessionId, ...(cancelMatters && { cancelMatters }) });
      await refresh();
      if (d.current()) openHubSettings('archive');
    }, 'danger-btn'));
  }

  function researchMenu(meta) {
    const source = meta.sourceLabel || meta.sourceId;
    const stopped = snapshot().proactiveResearch?.sources?.[meta.sourceId]?.enabled === false;
    const feedback = async action => {
      await hub('proactiveFeedback', action === 'stop_source' ? { action, sourceId: meta.sourceId }
        : { action, matterKey: meta.matterKey, ...(action === 'mute_matter' && { label: meta.whyYouSeeThis || meta.matterKey }) });
      await refresh();
      showNotice(action === 'stop_source' ? t('已停止查看该来源', 'Source stopped')
        : action === 'mute_matter' ? t('已静音此主题', 'Topic muted') : t('已恢复提醒', 'Topic unmuted'));
    };
    const explain = async () => {
      const d = page(t('为什么提醒我', 'Why this update'));
      fact(t('主动研究', 'Proactive research'), source);
      if (meta.whyYouSeeThis) editor.append(el('p', meta.whyYouSeeThis));
      if (Array.isArray(meta.evidence)) {
        const list = el('ul', null, 'proactive-evidence');
        for (const evidence of meta.evidence) list.append(el('li', evidence));
        editor.append(list);
      }
      const result = await hub('proactiveFeedback', { action: 'list_muted' });
      if (!d.current()) return;
      const muted = result.items.some(x => x.matterKey === meta.matterKey);
      d.finish(d.submit(muted ? t('恢复主题提醒', 'Unmute topic') : t('静音此主题', 'Mute topic'), async () => {
        await feedback(muted ? 'unmute_matter' : 'mute_matter');
        if (d.current()) await d.back();
      }, 'footer-action'));
    };
    return [
      [t('为什么提醒我', 'Why this update'), explain],
      [t('静音此主题', 'Mute topic'), () => feedback('mute_matter')],
      [stopped ? t('已停止查看该来源', 'Source stopped') : t('停止后台查看此来源', 'Stop watching source') + ' · ' + source,
        stopped ? null : () => feedback('stop_source')],
      [t('管理主动研究', 'Manage research'), () => openHubSettings('routine')],
    ];
  }

  function notificationActions(message) {
    const id = message.followUp?.eventId;
    if (!id) return message.proactiveMeta ? researchMenu(message.proactiveMeta) : [];
    return list().then(data => {
      const item = data.events.find(x => x.id === id);
      if (!item) return [[t('来源已失效', 'Source unavailable'), null]];
      const matter = data.matters.find(m => m.id === item.matterId);
      const entries = [[t('来源与通知', 'Source and delivery'), () => detail('event', id)]];
      if (!['ignored', 'expired'].includes(item.state)) {
        entries.push([t('忽略这次', 'Dismiss this update'), async () => {
          await write('ignore', { eventId: id });
          showNotice(t('已忽略这次通知', 'Update dismissed'));
        }]);
        entries.push([t('稍后提醒', 'Remind me later'), () => snooze({ eventId: id })]);
      }
      entries.push([item.muted ? t('恢复主题提醒', 'Unmute topic') : t('静音此主题', 'Mute topic'), async () => {
        await write(item.muted ? 'unmute' : 'mute', { eventId: id });
        showNotice(item.muted ? t('已恢复提醒', 'Topic unmuted') : t('已静音此主题', 'Topic muted'));
      }]);
      if (matter && isOpen(matter)) entries.push([t('停止跟进', 'Stop following') + ' · ' + matter.title, () => confirmEnd(matter, 'stop')]);
      entries.push([t('管理跟进通知', 'Manage notifications'), () => openPolicy(snapshot)]);
      return entries;
    });
  }
  return {
    create: () => editMatter(null, currentThread()?.archived ? undefined : currentThread()?.sessionId),
    matter: id => detail('matter', id), event: id => detail('event', id),
    discovery: () => openDiscovery(), policy: () => openPolicy(snapshot),
    open, notificationActions, deleteSource,
  };
}
