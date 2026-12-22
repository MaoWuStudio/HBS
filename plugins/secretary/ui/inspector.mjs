// SPDX-License-Identifier: MPL-2.0
import { renderRichMarkdown } from './secretary-markdown.mjs';
import { routineSubtitle, verificationBadgeLabel } from './forms.mjs';
import { contactDate } from './messages.mjs';

function stripInlineMarkdown(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*_~`#>]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function dayBucket(at, loc, t) {
  if (!Number.isFinite(at) || at <= 0) return t('今天', 'Today');
  const now = new Date();
  const date = new Date(at);
  const startOf = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(date)) / 86400000);
  if (diffDays <= 0) return t('今天', 'Today');
  if (diffDays === 1) return t('昨天', 'Yesterday');
  if (diffDays < 7) {
    try {
      return new Intl.DateTimeFormat(loc, { weekday: 'long' }).format(date);
    } catch { /* fallback below */ }
  }
  try {
    return new Intl.DateTimeFormat(loc, { month: 'short', day: 'numeric' }).format(date);
  } catch {
    return date.toLocaleDateString(loc);
  }
}

function shortStamp(at, loc) {
  if (!Number.isFinite(at) || at <= 0) return '';
  try {
    return new Intl.DateTimeFormat(loc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(at));
  } catch {
    return new Date(at).toLocaleString(loc);
  }
}

function routineIcon(task) {
  if (task.signInRequired) return { name: 'lock', tone: 'warn' };
  const kind = task.plan?.kind;
  if (kind === 'github') return { name: 'branch', tone: 'ink' };
  const text = (task.title ?? '') + ' ' + (task.prompt ?? '');
  if (/github|pr\b|issue|仓库/iu.test(text)) return { name: 'branch', tone: 'ink' };
  if (/mail|gmail|outlook|邮件|邮箱/iu.test(text)) return { name: 'mail', tone: 'accent' };
  if (/search|巡检|研究|追踪|监控/iu.test(text)) return { name: 'search', tone: 'accent' };
  return { name: 'clock', tone: task.status === 'active' ? 'accent' : 'muted' };
}

function activityIcon(item) {
  if (item.verificationStatus === 'unavailable') return { name: 'info', tone: 'warn' };
  const text = (item.title ?? '') + ' ' + (item.text ?? '');
  if (/github|pr\b|issue|仓库/iu.test(text)) return { name: 'branch', tone: 'ink' };
  if (/mail|gmail|outlook|邮件|邮箱/iu.test(text)) return { name: 'mail', tone: 'accent' };
  if (/提醒|reminder/iu.test(text)) return { name: 'bell', tone: 'ok' };
  return { name: 'check', tone: 'ok' };
}

export function createInspector(deps) {
  const {
    avatar, button, el, hub, icon, locale, navigate, presentMenu,
    request, showError, showNotice, t, tool,
  } = deps;

  let activeTab = 'activity';
  let selectedItem = null;
  let lastSessionId = '';
  let summaryExpanded = false;
  let lastRenderKey = '';
  let runsLoadSeq = 0;
  const runsState = new Map();
  let lastPane = null;
  let lastContext = null;

  function clearSelection() {
    selectedItem = null;
    summaryExpanded = false;
  }

  function rerender(force = false) {
    if (!lastPane || !lastContext) return;
    if (force) lastRenderKey = '';
    render(lastPane, lastContext);
  }

  function ensureRoutineRuns(task) {
    const cacheKey = `${task.id}:${task.revision ?? 0}:${task.checkedAt ?? 0}`;
    const existing = runsState.get(task.id);
    if (existing && existing.cacheKey === cacheKey && (existing.loading || existing.loaded)) return existing;
    const entry = { cacheKey, loading: true, loaded: false, items: existing?.items ?? [], error: null };
    runsState.set(task.id, entry);
    const seq = ++runsLoadSeq;
    void hub('routine', { action: 'runs', id: task.id, limit: 15 }).then(res => {
      if (runsState.get(task.id)?.cacheKey !== cacheKey) return;
      runsState.set(task.id, { cacheKey, loading: false, loaded: true, items: res?.items ?? [], error: null });
      if (seq === runsLoadSeq && selectedItem?.kind === 'routine' && selectedItem.id === task.id) {
        rerender(true);
      }
    }).catch(err => {
      if (runsState.get(task.id)?.cacheKey !== cacheKey) return;
      runsState.set(task.id, { cacheKey, loading: false, loaded: true, items: [], error: err?.message || String(err) });
      if (seq === runsLoadSeq && selectedItem?.kind === 'routine' && selectedItem.id === task.id) {
        rerender(true);
      }
    });
    return entry;
  }

  function buildFeedItems(ctx) {
    const { snapshot, select } = ctx;
    const loc = locale();
    const items = [];

    for (const dec of snapshot.pendingDecisions ?? []) {
      items.push({
        key: 'decision:' + dec.id,
        at: Number(dec.at) || Date.now(),
        icon: 'chat',
        tone: 'warn',
        recurring: false,
        title: dec.contactName,
        summary: (dec.kind === 'approval' ? t('等待审批', 'Pending approval') : t('等待回答', 'Question')) + ' · ' + contactDate(dec.at),
        action: () => select(dec.contactSessionId),
      });
    }

    for (const task of snapshot.routines ?? []) {
      const visual = routineIcon(task);
      const statusText = task.signInRequired
        ? t('需登录核验', 'Sign-in needed')
        : task.status === 'active'
          ? t('进行中', 'Active')
          : task.status === 'paused'
            ? t('已暂停', 'Paused')
            : t('已停止', 'Stopped');
      const snippet = stripInlineMarkdown(task.baselineObservation || task.prompt || '');
      const sub = routineSubtitle(task);
      const summary = [statusText, sub, snippet].filter(Boolean).join(' · ');
      items.push({
        key: 'routine:' + task.id,
        at: Number(task.checkedAt) || Number(task.updatedAt) || Date.now(),
        icon: visual.name,
        tone: visual.tone,
        recurring: Boolean(task.timing && task.timing.kind !== 'once'),
        title: task.title,
        summary,
        action: () => {
          selectedItem = { kind: 'routine', id: task.id };
          summaryExpanded = false;
          ensureRoutineRuns(task);
          rerender(true);
        },
      });
    }

    for (const act of (snapshot.activities ?? []).filter(x => !x.id.startsWith('follow:'))) {
      const visual = activityIcon(act);
      const statusText = act.verificationStatus
        ? verificationBadgeLabel(act.verificationStatus)
        : t('已记录', 'Recorded');
      const timeText = shortStamp(act.at, loc) || contactDate(act.at);
      const snippet = stripInlineMarkdown(act.text);
      const summary = [statusText, timeText, snippet].filter(Boolean).join(' · ');
      items.push({
        key: 'activity:' + act.id,
        at: Number(act.at) || 0,
        icon: visual.name,
        tone: visual.tone,
        recurring: false,
        title: act.title,
        summary,
        action: () => {
          selectedItem = { kind: 'activity', id: act.id };
          summaryExpanded = false;
          rerender(true);
        },
      });
    }

    items.sort((a, b) => b.at - a.at);
    return items;
  }

  function renderTimelineStep({ tone = 'ok', iconName = 'check', headline, detail, timeText }) {
    const li = el('li', null, 'timeline-step');
    li.dataset.tone = tone;
    const dot = el('span', null, 'timeline-dot');
    dot.append(icon(iconName, 11));
    const body = el('div', null, 'timeline-body');
    body.append(el('strong', headline));
    if (detail) body.append(el('p', detail));
    if (timeText) body.append(el('time', timeText));
    li.append(dot, body);
    return li;
  }

  function renderRichSummary(container, text, ctx) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) return;
    const wrap = el('div', null, 'inspector-detail-summary');
    const body = el('div', null, 'inspector-summary-body markdown-body');
    const isLong = clean.length > 150 || clean.split('\n').length > 4;
    if (isLong && !summaryExpanded) body.dataset.clamped = 'true';
    body.append(renderRichMarkdown(clean, {
      t,
      onCopy: val => request('assistant-hub:copy', { text: val }),
      onNotice: msg => showNotice(msg),
      onOpenLink: (url, meta) => (meta?.preferBuiltin ? ctx.openBrowserUrl(url) : ctx.openExternalLink(url)),
    }));
    wrap.append(body);
    if (isLong) {
      wrap.append(button(
        summaryExpanded ? t('收起', 'Show less') : t('显示更多', 'Show more'),
        () => {
          summaryExpanded = !summaryExpanded;
          rerender(true);
        },
        'inspector-more-btn',
      ));
    }
    container.append(wrap);
  }

  function renderDetailView(pane, ctx) {
    const { snapshot, onClose, routineDetails, routineForm, activityDetail, refresh, openBrowserUrl } = ctx;
    const loc = locale();
    const isRoutine = selectedItem.kind === 'routine';
    const task = isRoutine ? (snapshot.routines ?? []).find(x => x.id === selectedItem.id) : null;
    const act = !isRoutine ? (snapshot.activities ?? []).find(x => x.id === selectedItem.id) : null;
    if (!task && !act) {
      clearSelection();
      return renderMainView(pane, ctx);
    }

    const panel = el('div', null, 'profile inspector-panel is-detail');
    const top = el('div', null, 'inspector-top');
    const backBtn = tool('back', t('返回活动列表', 'Back to activity'), () => {
      clearSelection();
      rerender(true);
    });
    const topRight = el('div', null, 'inspector-top-actions');

    if (task && !task.stopped) {
      topRight.append(tool('refresh', t('立即复查', 'Run now'), async () => {
        await hub('routine', { action: 'run', id: task.id, expected_revision: task.revision });
        showNotice(t('已触发复查', 'Check triggered'));
        await refresh();
      }));
    }

    const moreBtn = tool('more', t('更多操作', 'More actions'), () => {
      const entries = [];
      if (task) {
        entries.push([t('在弹窗查看完整详情', 'Open full details'), () => routineDetails(task)]);
        if (!task.stopped) {
          entries.push([t('编辑例程', 'Edit routine'), () => routineForm({}, undefined, task)]);
          entries.push([
            task.status === 'paused' ? t('恢复例程', 'Resume routine') : t('暂停例程', 'Pause routine'),
            async () => {
              await hub('routine', { action: task.status === 'paused' ? 'resume' : 'pause', id: task.id, expected_revision: task.revision });
              await refresh();
            },
          ]);
        }
      } else if (act) {
        entries.push([t('在弹窗查看完整详情', 'Open full details'), () => activityDetail(act)]);
        entries.push([t('删除活动记录', 'Remove activity'), async () => {
          await hub('removeActivity', { id: act.id });
          clearSelection();
          await refresh();
        }]);
      }
      presentMenu(moreBtn, entries);
    });
    topRight.append(moreBtn, tool('close', t('关闭资料卡', 'Close profile'), onClose, 'icon-btn profile-close'));
    top.append(backBtn, topRight);
    panel.append(top);

    const scroll = el('div', null, 'inspector-scroll');
    const hero = el('div', null, 'inspector-detail-hero');
    const visual = task ? routineIcon(task) : activityIcon(act);
    const badge = el('span', null, 'feed-icon hero-icon');
    badge.dataset.tone = visual.tone;
    badge.append(icon(visual.name, 20));
    const subLine = task
      ? [
          task.status === 'active' ? t('进行中', 'Active') : task.status === 'paused' ? t('已暂停', 'Paused') : t('已停止', 'Stopped'),
          routineSubtitle(task),
        ].filter(Boolean).join(' · ')
      : [
          act.verificationStatus ? verificationBadgeLabel(act.verificationStatus) : t('已记录', 'Recorded'),
          shortStamp(act.at, loc) || contactDate(act.at),
        ].filter(Boolean).join(' · ');
    hero.append(badge, el('h2', task ? task.title : act.title), el('small', subLine));
    scroll.append(hero);

    if (task?.signInRequired) {
      const box = el('div', null, 'routine-signin');
      box.append(el('strong', t('需要浏览器登录核验', 'Browser sign-in required')), el('p', task.signInRequired.reason));
      const actions = el('div', null, 'routine-signin-actions');
      actions.append(
        button(t('去秘书浏览器登录', 'Sign in in assistant browser'), () => openBrowserUrl(task.signInRequired.url || 'https://github.com/login'), 'primary'),
        button(t('已登录，立即复查', 'Signed in · Retry now'), async () => {
          await hub('routine', { action: 'clear_sign_in', id: task.id, runNow: true });
          await refresh();
        }),
      );
      box.append(actions);
      scroll.append(box);
    }

    renderRichSummary(scroll, task ? (task.baselineObservation || task.prompt) : act.text, ctx);

    const progress = el('section', null, 'inspector-progress');
    progress.append(el('h3', t('进度', 'Progress')));
    const timeline = el('ol', null, 'inspector-timeline');

    if (task) {
      const runInfo = ensureRoutineRuns(task);
      if (runInfo.loading && !runInfo.items.length) {
        timeline.append(renderTimelineStep({
          tone: 'muted',
          iconName: 'clock',
          headline: t('正在读取巡检记录…', 'Loading run history…'),
        }));
      } else if (runInfo.error) {
        timeline.append(renderTimelineStep({
          tone: 'warn',
          iconName: 'info',
          headline: t('读取记录失败', 'Failed to load runs'),
          detail: runInfo.error,
        }));
      } else if (runInfo.items.length) {
        for (const run of runInfo.items) {
          const outcomeKey = run.verificationStatus ?? run.outcome;
          const isWarn = ['unavailable', 'sign_in_required', 'failed', 'partial'].includes(outcomeKey);
          const headline = verificationBadgeLabel(run.verificationStatus, run.outcome, run.receipt?.delivery);
          const detail = stripInlineMarkdown(run.summary || run.receipt?.evidenceSummary || '');
          timeline.append(renderTimelineStep({
            tone: isWarn ? 'warn' : 'ok',
            iconName: isWarn ? 'info' : 'check',
            headline,
            detail: detail && detail !== headline ? detail : '',
            timeText: shortStamp(run.finishedAt || run.scheduledAt, loc),
          }));
        }
      } else {
        timeline.append(renderTimelineStep({
          tone: 'ok',
          iconName: 'check',
          headline: t('定时任务已创建', 'Routine scheduled'),
          detail: task.nextRunAt ? t('下次执行：', 'Next run: ') + shortStamp(task.nextRunAt, loc) : '',
          timeText: shortStamp(task.createdAt || task.checkedAt, loc),
        }));
      }
    } else if (act) {
      const r = act.receipt;
      if (r?.triggerReason) {
        timeline.append(renderTimelineStep({
          tone: 'ok',
          iconName: 'clock',
          headline: r.triggerReason,
          timeText: shortStamp(act.at, loc),
        }));
      }
      const deliveryMap = {
        sent: t('已发到秘书会话', 'Sent to assistant chat'),
        pending: t('等待发送', 'Pending delivery'),
        failed: t('文字未送达', 'Message not delivered'),
      };
      if (r?.delivery?.text?.state) {
        const failed = r.delivery.text.state === 'failed';
        timeline.append(renderTimelineStep({
          tone: failed ? 'warn' : 'ok',
          iconName: failed ? 'info' : 'check',
          headline: t('文字汇报', 'Message delivery'),
          detail: deliveryMap[r.delivery.text.state] ?? r.delivery.text.state,
        }));
      }
      const effectMap = {
        none: t('无外部写操作', 'No external write'),
        draft_created: t('仅生成待确认草稿（未外发）', 'Draft proposal only (not sent)'),
        executed: t('已执行外部操作', 'Executed external action'),
      };
      if (r?.externalEffect) {
        timeline.append(renderTimelineStep({
          tone: 'ok',
          iconName: 'shield',
          headline: t('对外执行', 'External effect'),
          detail: [effectMap[r.externalEffect] ?? r.externalEffect, r.externalEffectDetail].filter(Boolean).join(' · '),
        }));
      }
      if (!timeline.childElementCount) {
        const isWarn = act.verificationStatus === 'unavailable';
        timeline.append(renderTimelineStep({
          tone: isWarn ? 'warn' : 'ok',
          iconName: isWarn ? 'info' : 'check',
          headline: act.verificationStatus ? verificationBadgeLabel(act.verificationStatus) : t('活动已完成', 'Activity recorded'),
          timeText: shortStamp(act.at, loc) || contactDate(act.at),
        }));
      }
    }

    progress.append(timeline);
    scroll.append(progress);
    panel.append(scroll);
    pane.replaceChildren(panel);
  }

  function renderMainView(pane, ctx) {
    const {
      snapshot, thread, relative, deviceSettings, openActivity, openHubSettings,
      openRoleSettings, openContext, routineDetails, routineForm, follow, customize, onClose,
    } = ctx;
    const loc = locale();
    const lastActiveText = relative(thread.kind === 'chief' ? snapshot.lastActive : thread.updatedAt);
    const channel = snapshot.contributions.find(group => group.cards?.length);
    const first = channel?.cards[0];
    const ok = Boolean(snapshot.browser && snapshot.desktop);
    const count = snapshot.activities.filter(item => item.unread).length + snapshot.routines.filter(r => r.status === 'active').length;
    const wa = snapshot.workAccounts;
    const enabledEmailCount = Array.isArray(wa?.emails) ? wa.emails.filter(item => item.enabled).length : Number(Boolean(wa?.email?.enabled));
    const activeAccounts = Number(Boolean(wa?.github?.enabled)) + enabledEmailCount;
    const accountBadge = wa?.pendingProposalCount ? t('待决 ', 'Pending ') + wa.pendingProposalCount : activeAccounts ? String(activeAccounts) : '';
    const pendingSignIn = snapshot.routines.find(r => r.status === 'active' && r.signInRequired);

    const card = el('div', null, 'profile inspector-panel');

    const top = el('div', null, 'inspector-top');
    const topLabel = el('span', thread.kind === 'chief' ? t('个人助理', 'Assistant') : t('专职分身', 'Specialist'), 'inspector-role-tag');
    const topRight = el('div', null, 'inspector-top-actions');
    topRight.append(
      tool('sliders', t('打开助手中心', 'Open assistant hub'), () => openHubSettings('accounts')),
      tool('close', t('关闭资料卡', 'Close profile'), onClose, 'icon-btn profile-close'),
    );
    top.append(topLabel, topRight);
    card.append(top);

    const scroll = el('div', null, 'inspector-scroll');

    const headerBox = el('div', null, 'inspector-header-box');
    const identity = button('', () => customize(thread, ctx.refresh), 'identity');
    const text = el('span');
    text.append(el('h1', thread.name), el('small', t('上次活跃 · ', 'Last active · ') + lastActiveText));
    identity.append(avatar(thread.avatar, 52), text);
    if (first) {
      const heading = el('div', null, 'section-title');
      heading.append(identity, tool('sliders', t('角色设定', 'Role settings'), () => openRoleSettings(thread)));
      headerBox.append(heading);
    } else {
      headerBox.append(identity);
    }
    if (thread.statusLabel || thread.signature) {
      headerBox.append(el('small', [thread.statusLabel, thread.signature].filter(Boolean).join(' · '), 'profile-status'));
    }

    const pills = el('div', null, 'pills');
    const call = button('', () => navigate('call'), 'call');
    call.append(icon('phone', 15), t('呼叫', 'Call'));
    const config = button('', () => (first
      ? navigate('contribution', { installationId: channel.installationId, cardId: first.id })
      : openRoleSettings(thread)));
    config.append(icon('sliders', 15), first?.pillLabel ?? first?.title ?? t('角色设定', 'Role settings'));
    pills.append(call, config);
    headerBox.append(pills);

    if (pendingSignIn) {
      const verifyRow = button('', () => routineDetails(pendingSignIn), 'browse profile-link signin-alert');
      verifyRow.append(icon('lock', 15), el('span', t('巡检需登录核验', 'Sign-in required')));
      headerBox.append(verifyRow);
    }

    const tabBar = el('div', null, 'inspector-tabs');
    tabBar.setAttribute('role', 'tablist');
    const actTab = button('', () => {
      if (activeTab === 'activity') return;
      activeTab = 'activity';
      rerender(true);
    }, 'inspector-tab');
    actTab.setAttribute('role', 'tab');
    actTab.dataset.inspectorTab = 'activity';
    actTab.setAttribute('aria-selected', String(activeTab === 'activity'));
    actTab.append(el('span', t('活动', 'Activity')));
    if (count > 0) actTab.append(el('small', String(count), 'inspector-tab-count'));

    const manageTab = button('', () => {
      if (activeTab === 'manage') return;
      activeTab = 'manage';
      rerender(true);
    }, 'inspector-tab');
    manageTab.setAttribute('role', 'tab');
    manageTab.dataset.inspectorTab = 'manage';
    manageTab.setAttribute('aria-selected', String(activeTab === 'manage'));
    manageTab.append(el('span', t('连接与管理', 'Manage')));
    if (wa?.pendingProposalCount > 0) manageTab.append(el('small', String(wa.pendingProposalCount), 'inspector-tab-count warn'));
    tabBar.append(actTab, manageTab);
    headerBox.append(tabBar);
    scroll.append(headerBox);

    // Tab Panel 1: Activity Timeline Feed
    const actPane = el('div', null, 'inspector-pane');
    actPane.dataset.pane = 'activity';
    actPane.hidden = activeTab !== 'activity';

    const subbar = el('div', null, 'inspector-subbar');
    const allActivityBtn = button('', openActivity, 'profile-link inspector-all-btn');
    allActivityBtn.append(icon('clock', 14), el('span', t('近期活动', 'Recent activity')));
    if (count > 0) allActivityBtn.append(el('small', String(count), 'count'));
    const newBtn = button('', () => presentMenu(newBtn, [
      [t('新建事项', 'New follow-up'), () => follow.create()],
      [t('新建例程', 'New routine'), () => routineForm()],
    ]), 'inspector-new-btn');
    newBtn.append(icon('plus', 13), el('span', t('新建', 'New')));
    subbar.append(allActivityBtn, newBtn);
    actPane.append(subbar);

    const feedItems = buildFeedItems(ctx);
    const feed = el('div', null, 'inspector-feed');
    if (!feedItems.length) {
      const empty = el('div', null, 'inspector-empty');
      empty.append(
        icon('clock', 22),
        el('p', t('暂无近期活动或定时巡检', 'No recent activity or routines')),
        button(t('新建例程', 'New routine'), () => routineForm(), 'inspector-empty-btn'),
      );
      feed.append(empty);
    } else {
      let lastBucket = '';
      for (const item of feedItems.slice(0, 24)) {
        const bucket = dayBucket(item.at, loc, t);
        if (bucket !== lastBucket) {
          lastBucket = bucket;
          feed.append(el('div', bucket, 'inspector-day-label'));
        }
        const row = button('', item.action, 'inspector-feed-item');
        row.dataset.feedKey = item.key;
        const badge = el('span', null, 'feed-icon');
        badge.dataset.tone = item.tone;
        badge.append(icon(item.icon, 16));
        const body = el('span', null, 'feed-copy');
        const headline = el('span', null, 'feed-headline');
        headline.append(el('strong', item.title));
        if (item.recurring) headline.append(icon('clock', 12));
        body.append(headline, el('small', item.summary));
        row.append(badge, body);
        feed.append(row);
      }
    }
    actPane.append(feed);
    scroll.append(actPane);

    // Tab Panel 2: Device, Context, Accounts, Memory, Team (kept in DOM with [hidden])
    const managePane = el('div', null, 'inspector-pane');
    managePane.dataset.pane = 'manage';
    managePane.hidden = activeTab !== 'manage';

    const dev = el('section', null, 'inspector-card');
    const device = button('', deviceSettings, 'device-row');
    const details = el('span');
    details.append(
      el('strong', snapshot.device),
      el('small', (ok ? t('此电脑 · 已允许访问', 'Access enabled') : t('部分权限未开启', 'Partial access'))
        + (snapshot.tray ? t(' · 托盘常驻', ' · In tray') : '')
        + (snapshot.autostart ? t(' · 开机自启', ' · Launch at login') : '')),
    );
    device.append(icon('desktop', 16), details, el('i', null, ok ? 'dot' : 'dot partial'));
    dev.append(el('h2', t('设备', 'Device')), device, el('small', t('云端托管环境 · 即将推出', 'Cloud hosting · Coming soon'), 'cloud'));

    const linksCard = el('section', null, 'inspector-card inspector-links');
    const makeLink = (iconName, label, action, badgeText, extraCls = '') => {
      const link = button('', action, ('browse profile-link ' + extraCls).trim());
      link.append(icon(iconName, 16), el('span', label));
      if (badgeText !== undefined && badgeText !== '') link.append(el('small', String(badgeText), 'count'));
      link.append(icon('chevron', 14));
      return link;
    };
    linksCard.append(
      makeLink('history', t('上下文与运行详情', 'Context and runs'), () => openContext(thread)),
      makeLink('mail', t('工作账号', 'Work accounts'), () => openHubSettings('accounts'), accountBadge, 'work-accounts-link'),
      makeLink('book', t('个人记忆', 'Personal memory'), () => openHubSettings('memory'), snapshot.memory?.length ?? 0),
      makeLink('people', t('分身与扩展', 'Specialists & extensions'), () => openHubSettings('team'), snapshot.specialists?.length ?? 0),
    );
    managePane.append(dev, linksCard);
    scroll.append(managePane);

    card.append(scroll);
    pane.replaceChildren(card);
  }

  function render(pane, ctx) {
    lastPane = pane;
    lastContext = ctx;
    const { snapshot, thread, relative } = ctx;
    if (thread.sessionId !== lastSessionId) {
      lastSessionId = thread.sessionId;
      clearSelection();
    }
    const lastActiveText = relative(thread.kind === 'chief' ? snapshot.lastActive : thread.updatedAt);
    const channel = snapshot.contributions.find(group => group.cards?.length);
    const first = channel?.cards[0];
    const ok = Boolean(snapshot.browser && snapshot.desktop);
    const wa = snapshot.workAccounts;
    const enabledEmailCount = Array.isArray(wa?.emails) ? wa.emails.filter(item => item.enabled).length : Number(Boolean(wa?.email?.enabled));
    const activeAccounts = Number(Boolean(wa?.github?.enabled)) + enabledEmailCount;
    const accountBadge = wa?.pendingProposalCount ? String(wa.pendingProposalCount) : activeAccounts ? String(activeAccounts) : '';
    const pendingSignIn = snapshot.routines.find(r => r.status === 'active' && r.signInRequired);
    const routineSig = (snapshot.routines ?? []).map(r => `${r.id}:${r.revision}:${r.status}:${r.checkedAt ?? 0}:${Boolean(r.signInRequired)}`).join('|');
    const actSig = (snapshot.activities ?? []).slice(0, 24).map(a => `${a.id}:${a.at}:${a.unread ? 1 : 0}:${a.verificationStatus ?? ''}`).join('|');
    const decSig = (snapshot.pendingDecisions ?? []).map(d => `${d.id}:${d.at}`).join('|');
    const selectedRuns = selectedItem?.kind === 'routine' ? runsState.get(selectedItem.id) : null;
    const key = JSON.stringify([
      locale(), thread.sessionId, thread.name, thread.avatar, thread.statusLabel ?? '', thread.signature ?? '',
      lastActiveText, snapshot.device, ok, Boolean(snapshot.tray), Boolean(snapshot.autostart),
      channel?.installationId ?? '', first?.id ?? '', first?.pillLabel ?? '', first?.title ?? '',
      accountBadge, snapshot.memory?.length ?? 0, snapshot.specialists?.length ?? 0,
      pendingSignIn?.id ?? '', pendingSignIn?.signInRequired?.url ?? '',
      activeTab, selectedItem, summaryExpanded, routineSig, actSig, decSig,
      selectedRuns?.cacheKey ?? '', selectedRuns?.loading ?? false, selectedRuns?.items?.length ?? 0, selectedRuns?.error ?? '',
    ]);
    if (lastRenderKey === key && pane.firstElementChild?.classList.contains('profile')) return;
    lastRenderKey = key;
    try {
      if (selectedItem) renderDetailView(pane, ctx);
      else renderMainView(pane, ctx);
    } catch (error) {
      showError(error);
    }
  }

  return { render, clearSelection };
}
