// SPDX-License-Identifier: MPL-2.0
import { button, el, hub, icon, showError, t, tool } from './view.mjs';
import { openContext, mountSleepNoticeBanner, routineDetails, routineForm, routineSubtitle } from './forms.mjs';
import { editor, eventSummary, isOpen, page, sourceLabel, stamp, statusLabel } from './follow-up-page.mjs';
import { candidateDetails } from './discovery.mjs';
import { contactDate } from './messages.mjs';

export function openRecentActivity({ snapshot, refresh, select, activityDetail, follow }) {
  const d = page(t('近期活动与例程', 'Recent activity and routines'));
  editor.classList.add('recent-activity');
  let current = 'all', generation = 0;
  let records = snapshot().activities.slice(), notices, discovery;
  const actions = el('div', null, 'activity-toolbar');
  const filters = el('nav', null, 'activity-filters');
  filters.setAttribute('aria-label', t('活动筛选', 'Filter activity'));
  const list = el('div', null, 'follow-up-list');
  const actionBtn = (iconName, label, fn, cls = 'toolbar-btn') => {
    const node = button('', fn, cls);
    node.append(icon(iconName, 13), el('span', label));
    return node;
  };
  const clear = actionBtn('check', t('清理已读', 'Clear read'), async () => {
    await hub('clearActivities', { mode: 'read' });
    await refresh();
    if (!d.current()) return;
    records = snapshot().activities.slice();
    draw();
  });
  clear.title = t('仅清理已读活动，保留委托和事件', 'Remove read activity only. Follow-ups and events remain.');
  const runAll = actionBtn('refresh', t('复查全部巡检', 'Run all watches'), async () => {
    await hub('routine', { action: 'run_all' });
    if (d.current()) editor.close();
    await refresh();
  });
  actions.append(
    actionBtn('plus', t('新建事项', 'New follow-up'), () => follow.create(), 'toolbar-btn is-accent'),
    actionBtn('plus', t('新建例程', 'New routine'), () => routineForm()),
    runAll, clear,
    actionBtn('layers', t('后台与任务', 'Background runs'), () => openContext(null, { action: 'background' })),
    tool('bell', t('跟进通知', 'Follow-up notifications'), follow.policy),
    tool('sliders', t('协作与需求识别', 'Collaboration and discovery'), follow.discovery),
  );
  editor.append(actions, filters);
  mountSleepNoticeBanner(editor);
  editor.append(list);
  const groups = [
    ['all', t('全部', 'All')], ['decide', t('等我决定', 'Decisions')],
    ['active', t('持续事项', 'Follow-ups')], ['suggest', t('可能需要帮助', 'Suggestions')],
    ['routine', t('例程与订阅', 'Routines')], ['history', t('历史', 'History')],
  ];
  for (const [id, label] of groups) {
    const filter = button(label, () => {
      current = id;
      draw();
      list.scrollTop = 0;
    });
    filter.dataset.group = id;
    filters.append(filter);
  }

  function draw() {
    const data = snapshot();
    const total = data.activitiesTotal ?? records.length;
    clear.hidden = total === 0;
    runAll.hidden = !data.routines.some(x => x.status === 'active');
    for (const btn of filters.children) btn.setAttribute('aria-pressed', String(btn.dataset.group === current));
    const fragment = document.createDocumentFragment();
    const visible = document.activeElement?.dataset.entry;
    const group = (id, rows) => {
      if (!rows.length || current !== 'all' && current !== id) return;
      if (current === 'all') fragment.append(el('h3', groups.find(x => x[0] === id)[1], 'hub-section-heading'));
      for (const item of rows) {
        const row = button('', item.action, item.warn ? 'activity warn' : 'activity');
        row.dataset.entry = item.key;
        const badge = el('span', null, 'activity-icon');
        if (item.warn) badge.dataset.tone = 'warn';
        badge.append(icon(item.icon, 15));
        const text = el('span', null, 'activity-copy');
        text.append(el('strong', item.title), el('small', item.detail));
        row.append(badge, text);
        fragment.append(row);
      }
    };
    const matters = notices?.matters ?? [];
    const matterRow = x => ({
      key: 'matter:' + x.id, icon: x.muted ? 'muted' : 'bookmark', title: x.title,
      detail: [statusLabel(x.status), x.dueAt && stamp(x.dueAt), x.next].filter(Boolean).join(' · '),
      action: () => follow.matter(x.id),
    });
    group('decide', [
      ...(data.pendingDecisions ?? []).map(x => ({
        key: 'decision:' + x.id, icon: 'chat', title: x.contactName,
        detail: (x.kind === 'approval' ? t('待审批', 'Approval') : t('待回答', 'Question')) + ' · ' + contactDate(x.at),
        action: () => { editor.close(); return select(x.contactSessionId); },
      })),
      ...matters.filter(x => x.status === 'waiting_user').map(matterRow),
    ]);
    group('active', matters.filter(x => isOpen(x) && x.status !== 'waiting_user').map(matterRow));
    group('suggest', (discovery?.candidates ?? []).filter(x => x.status === 'pending').map(x => ({
      key: 'suggestion:' + x.id, icon: 'spark', title: x.title, detail: x.reason,
      action: () => candidateDetails(x, discovery, matters),
    })));
    group('routine', data.routines.map(x => ({
      key: 'routine:' + x.id, icon: x.signInRequired ? 'lock' : 'clock', warn: Boolean(x.signInRequired),
      title: x.title, detail: routineSubtitle(x), action: () => routineDetails(x),
    })));
    group('history', [
      ...matters.filter(x => !isOpen(x)).map(x => ({ ...matterRow(x), at: x.updatedAt })),
      ...(notices?.events ?? []).map(x => ({
        key: 'event:' + x.id, at: x.at, title: eventSummary(x), icon: 'history',
        detail: [sourceLabel(x.source), x.title, stamp(x.at)].join(' · '), action: () => follow.event(x.id),
      })),
      ...records.filter(x => !x.id.startsWith('follow:')).map(x => ({
        key: 'activity:' + x.id, at: x.at, icon: x.verificationStatus === 'unavailable' ? 'info' : 'circle',
        warn: x.verificationStatus === 'unavailable', title: x.title,
        detail: (x.verificationStatus === 'unavailable' ? t('未检查 · ', 'Unavailable · ') : '') + contactDate(x.at),
        action: () => activityDetail(x),
      })),
    ].sort((a, b) => b.at - a.at));
    if (records.length < total && (current === 'all' || current === 'history')) {
      const tail = records.at(-1);
      const more = button(t('加载更多活动', 'Load more activity') + ' (' + records.length + ' / ' + total + ')', async () => {
        more.disabled = true;
        try {
          const result = await hub('listActivities', { limit: 50, ...(tail ? { beforeAt: tail.at, beforeId: tail.id } : {}) });
          if (!d.current() || !more.isConnected) return;
          const seen = new Set(records.map(x => x.id));
          const fresh = (result?.items ?? []).filter(x => !seen.has(x.id));
          if (!fresh.length) return more.remove();
          records.push(...fresh);
          draw();
        } finally { more.disabled = false; }
      }, 'secondary-action');
      fragment.append(more);
    }
    if (!fragment.childElementCount) fragment.append(el('p', t('暂无近期活动', 'No recent activity'), 'empty-note'));
    list.replaceChildren(fragment);
    if (visible) [...list.children].find(x => x.dataset.entry === visible)?.focus({ preventScroll: true });
  }

  async function load() {
    const key = ++generation;
    list.setAttribute('aria-busy', 'true');
    const [a, b] = await Promise.allSettled([hub('followUp', { action: 'list' }), hub('discovery', { action: 'read' })]);
    if (!d.current() || key !== generation) return;
    notices = a.value;
    discovery = b.value;
    draw();
    list.setAttribute('aria-busy', 'false');
    for (const result of [a, b]) if (result.status === 'rejected') showError(result.reason);
  }
  draw();
  void load();
  d.onResume(load);
}
