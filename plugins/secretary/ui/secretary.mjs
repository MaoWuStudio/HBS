// SPDX-License-Identifier: MPL-2.0
import { transcriptPanel } from './rich-media.mjs';
import { clusterRows, timeBreak } from './speakers.mjs';
import { contactMenu, messageActions, summary as messageSummary } from './social.mjs';
import { openChatHistory } from './history.mjs';
import { stickerPicker } from './rich-media.mjs';
import { newId, avatar, button, clearStatus, el, fileLeasesAccess, hub, icon, locale, mediaPreviewAccess, navigate, readFile, request, showError, showNotice, t, tool } from './view.mjs';
import { replySuggestions } from './reply-suggestions.mjs';
import {
  FILE_CATEGORY_ICONS,
  classifyFileCategory,
  formatFileBytes,
  isPlayableMediaCategory,
  splitFileName,
} from '../../shared/file-format-primitives.mjs';
import { contactDate, groupCalls, messageNode, segments, toolLabel } from './messages.mjs';
import { openMemory } from './memory.mjs';
import { openContext, bindForms, confirmAction, dialog, editMemory, editProposalModal, editSpecialist, openChaptersModal, openDocumentModal, openHubSettings, openRoleSettings, renderRunReceipt, routineDetails, routineForm, verificationBadgeLabel } from './forms.mjs';
import { createFollowUp } from './follow-up.mjs';
import { openRecentActivity } from './recent-activity.mjs';
import { customize } from './identity.mjs';
import { browserEvent, browserPanel, browserVisibility, closeBrowser, openSecretaryBrowserUrl, selectActivityPage } from './browser.mjs';
import { browserActivities } from './browser-activity.mjs';
const $ = s => document.querySelector(s),
  root = $('#im'),
  flow = $('#flow'),
  draft = $('#draft'),
  menu = $('#menu'),
  editor = $('#editor');
const drafts = new Map(),
  pendingInputs = new Map(),
  previewSessions = new Map();
window.addEventListener('secretary-preview-opened', ({ detail }) => {
  if (detail?.sessionId) previewSessions.set(detail.sessionId, detail);
});
let snapshot,
  threads = [],
  thread,
  rows = [],
  cursor = null,
  hasEarlier = false,
  side = 'profile',
  stamp = 0,
  latestRefreshPromise,
  readStamp = 0,
  lastRevision = 0,
  historyReady = false;
let activePage = true,
  olderRequest,
  browserGranted = false,
  visible = true,
  requested,
  applied,
  ready = false,
  panelIntent,
  onboardingDismissPending = false,
  onboardingCliProbe = null;
const media = matchMedia('(max-width:850px)');
const suggestions = replySuggestions({ draft, presentMenu, context: () => ({
  active: activePage && visible && historyReady, thread, rows, revision: lastRevision, contributions: snapshot?.contributions,
}) });
const activities = browserActivities(flow, () => drawFlow(), (target,state) => {
  selectActivityPage(target,state);
  setSide('browser');
});
function syncActivities() {
  activities.bind(thread,activePage && browserGranted && snapshot?.browser);
}
function dial(){return navigate('call')}

function guarded(work) {
  void Promise.resolve().then(work).catch(showError);
}
function hideMenu(restore = false) {
  menu.hidden = true;
  menu.pending = null;
  if (menu.anchor?.hasAttribute('aria-expanded')) menu.anchor.setAttribute('aria-expanded', 'false');
  if (restore) menu.anchor?.focus({ preventScroll: true });
  menu.anchor = null;
}
function presentMenu(anchor, items, event) {
  if (!menu.hidden && menu.anchor === anchor) {
    hideMenu(true);
    return;
  }
  hideMenu();
  const box = event ? { left: event.clientX, bottom: event.clientY, top: event.clientY } : anchor.getBoundingClientRect();
  menu.anchor = anchor;
  if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'true');
  menu.setAttribute('role', 'menu');
  if (!Array.isArray(items)) {
    const pending = items;
    menu.pending = pending;
    void pending.then(entries => {
      if (menu.pending !== pending) return;
      if (!anchor.isConnected) return hideMenu();
      menu.pending = null;
      renderMenu(anchor, entries, box);
    });
    items = [[t('正在读取…', 'Loading…'), null]];
  }
  renderMenu(anchor, items, box);
}
function renderMenu(anchor, items, box) {
  const frag = document.createDocumentFragment();
  for (const [label, action] of items) {
    const item = button(label, () => {
      hideMenu(true);
      if (anchor.isConnected) return action();
    });
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.disabled = !action;
    frag.append(item);
  }
  menu.replaceChildren(frag);
  menu.hidden = false;
  const menuWidth = menu.offsetWidth;
  const menuHeight = menu.offsetHeight;
  const below = box.bottom + 6;
  menu.style.left = Math.min(Math.max(6, box.left), innerWidth - menuWidth - 8) + 'px';
  menu.style.top = (below + menuHeight <= innerHeight - 8 ? below : Math.max(8, box.top - menuHeight - 6)) + 'px';
  menu.tabIndex = -1;
  (menu.querySelector('button:enabled') ?? menu).focus();
}
menu.onkeydown = event => {
  if (event.key === 'Tab' || event.key === 'Escape') {
    if (event.key === 'Escape') event.preventDefault();
    event.stopPropagation();
    hideMenu(true);
    return;
  }
  const entries = [...menu.querySelectorAll('button:enabled')];
  const i = entries.indexOf(document.activeElement);
  const dest = { ArrowDown: (i+1)%entries.length, ArrowUp: (i+entries.length-1)%entries.length, Home: 0, End: entries.length-1 }[event.key];
  if (dest !== undefined) {
    event.preventDefault();
    entries[dest]?.focus();
  }
};
document.addEventListener('pointerdown', event => {
  if(side==='profile' && !document.querySelector('dialog[open]') && !event.target.closest('#side,[data-profile-trigger]')) setSide('none',true);
  if (!menu.contains(event.target) && !menu.anchor?.contains(event.target)) hideMenu();
  if (!document.querySelector('dialog[open]') && flow.querySelector('[data-onboarding-guide]') && !event.target.closest('[data-onboarding-guide]')) {
    dismissOnboardingGuide();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if(side==='profile' && !document.querySelector('dialog[open]'))setSide('none');
    hideMenu();
  }
});
async function authorExtension() {
  const specialistId = 'extension-author';
  if (!snapshot.specialists.some(s => s.id === specialistId)) await hub('saveSpecialist', {
    id: specialistId,
    name: t('扩展创作分身', 'Extension author'),
    description: t('根据需求创作秘书子插件', 'Create assistant extensions'),
    systemPrompt: '按 hbs-plugin-author 技能创建秘书子插件，外部写入前请用户确认。',
    allowedTools: ['manage_plugins', 'file_read', 'glob_files', 'search_files', 'deliver_artifact']
  });
  const {
    sessionId
  } = await hub('openSpecialist', {
    id: specialistId
  });
  if (!drafts.get(sessionId)?.text) drafts.set(sessionId, {
    text: t('请用 hbs-plugin-author 创建秘书子插件，功能是：', 'Create an assistant extension using hbs-plugin-author for '),
    files: []
  });
  await refresh();
  await select(sessionId);
  draft.focus();
}
let contactsToolbarLocale = '';
function drawContacts() {
  const loc = locale();
  const search = $('#search');
  if (contactsToolbarLocale !== loc) {
    contactsToolbarLocale = loc;
    search.placeholder = t('搜索联系人', 'Search contacts');
    search.setAttribute('aria-label', search.placeholder);
    if (!$('#searchbox svg')) $('#searchbox').prepend(icon('search', 16));
    const hubBtn = tool('sliders', t('助手中心管理', 'Assistant hub'), () => openHubSettings('accounts'));
    const add = tool('plus', t('新建专职分身', 'New specialist'), () => editSpecialist());
    $('#add').replaceChildren(hubBtn, add);
  }
  const nav = $('#threads');
  const existing = new Map();
  for (const child of nav.children) {
    if (child.dataset?.session) existing.set(child.dataset.session, child);
  }
  const query = search.value.trim().toLocaleLowerCase();
  const nextNodes = [];
  for (const item of threads) {
    if (query && !(item.name + ' ' + item.lastMessagePreview).toLocaleLowerCase().includes(query)) continue;
    const pinned = Boolean(item.pinned ?? item.kind === 'chief');
    const dateLabel = contactDate(item.updatedAt);
    const subtitle = item.pendingDecisionCount > 0
      ? t('等待你的批准…', 'Waiting for your approval…')
      : (item.unreadCount ? item.lastMessagePreview : item.signature || item.statusLabel || item.lastMessagePreview) || t('开始对话', 'Start a conversation');
    const titleText = [item.statusLabel, item.signature].filter(Boolean).join(' · ');
    const isCurrent = String(item.sessionId === thread?.sessionId);
    const rowSig = JSON.stringify([item.name, item.avatar, item.unreadCount, item.pendingDecisionCount, pinned, dateLabel, subtitle, titleText, loc]);
    let row = existing.get(item.sessionId);
    if (row && row._contactSig === rowSig) {
      row._contactItem = item;
      if (row.getAttribute('aria-current') !== isCurrent) row.setAttribute('aria-current', isCurrent);
    } else {
      row = button('', () => select(row._contactItem.sessionId), 'thread');
      const photo = el('span', null, 'thumb'),
        body = el('span', null, 'thread-body'),
        first = el('span', null, 'thread-title');
      row.dataset.session = item.sessionId;
      row.setAttribute('aria-current', isCurrent);
      photo.append(avatar(item.avatar));
      if (item.unreadCount > 0) photo.append(el('b', item.unreadCount > 99 ? '99+' : String(item.unreadCount), 'badge'));
      else if (item.pendingDecisionCount > 0) photo.append(el('b', String(item.pendingDecisionCount), 'badge pending-badge'));
      if (item.pendingDecisionCount > 0) row.dataset.pendingDecision = 'true';
      first.append(el('strong', item.name));
      if (pinned) first.append(icon('pin', 16));
      first.append(el('time', dateLabel));
      body.append(first, el('small', subtitle));
      row.append(photo, body);
      row.title = titleText;
      row._contactItem = item;
      row._contactSig = rowSig;
      row.oncontextmenu = e => { e.preventDefault(); presentMenu(row, contactMenu(row._contactItem, refresh, select), e); };
    }
    nextNodes.push(row);
  }
  const keep = new Set(nextNodes);
  for (const old of [...nav.children]) if (!keep.has(old)) old.remove();
  for (let i = 0; i < nextNodes.length; i++) {
    if (nav.children[i] !== nextNodes[i]) nav.insertBefore(nextNodes[i], nav.children[i] ?? null);
  }
}
let activeRecord, closeTranscript;
window.addEventListener('secretary-call-transcript',({detail})=>{
  if(detail.sessionId!==thread?.sessionId)return;
  closeTranscript?.();closeTranscript=undefined;activeRecord=detail;setSide('call-transcript');
});
function setSide(next,keepHead=false) {
  if(side==='call-transcript' && next!==side){closeTranscript?.();closeTranscript=undefined;activeRecord=undefined}

  if (side === 'browser' && next !== side) {
    delete root.dataset.browserZoomed;
    closeBrowser();
  }
  side = next;
  drawSide();
  if(!keepHead)drawHead();
  else {
    $('#head [data-browser-trigger]')?.setAttribute('aria-pressed', String(side === 'browser'));
    $('#head [data-profile-trigger]')?.setAttribute('aria-pressed', String(side === 'profile'));
  }
  layout();
}
let headControls = null;
let headLocale = '';
function setButtonLabel(node, label) {
  if (node.title !== label) node.title = label;
  if (node.getAttribute('aria-label') !== label) node.setAttribute('aria-label', label);
}
function drawHead() {
  if (!thread) return;
  const head = $('#head');
  const loc = locale();
  if (!headControls) {
    const name = button('', () => { if (thread && !thread.archived) customize(thread, refresh); }, 'head-name');
    const state = el('span', '', 'presence');
    const tools = el('div', null, 'actions');
    const historyBtn = tool('history', '', () => openChatHistory(thread, locateRecord, follow.open));
    const browserBtn = tool('globe', '', () => setSide(side === 'browser' ? 'none' : 'browser'));
    browserBtn.dataset.browserTrigger = '';
    const profileBtn = tool('right', '', () => setSide(side === 'profile' ? 'none' : 'profile'));
    profileBtn.dataset.profileTrigger = '';
    const more = tool('more', '', () => presentMenu(more, [
      [t('归档并开启新篇章', 'Archive & new chapter'), () => confirmAction(
        t('归档当前对话并开启新篇章？历史记录可在「归档」中回看。', 'Archive this chat and start a new chapter?'),
        async () => {
          const next = await hub(thread.kind === 'chief' ? 'newChapter' : 'resetSpecialist', { id: thread.id });
          await refresh();
          await select(next.sessionId);
        }
      )],
      [t('上下文与运行详情','Context and runs'), () => openContext(thread)],
      [t('查看历史篇章', 'View chapters'), () => openChaptersModal(thread)],
      ...suggestions.forgetMenu(confirmAction),
    ]));
    tools.append(historyBtn, browserBtn, profileBtn);
    head.replaceChildren(name, state, tools);
    headControls = { name, state, tools, historyBtn, browserBtn, profileBtn, more };
  }
  const { name, state, tools, historyBtn, browserBtn, profileBtn, more } = headControls;
  if (headLocale !== loc) {
    headLocale = loc;
    setButtonLabel(historyBtn, t('聊天记录', 'Chat history'));
    setButtonLabel(browserBtn, t('浏览器分屏', 'Browser split'));
    setButtonLabel(profileBtn, t('资料卡', 'Contact profile'));
    setButtonLabel(more, t('更多', 'More'));
  }
  if (name.textContent !== thread.name) name.textContent = thread.name;
  const presenceText = thread.archived
    ? t('历史归档（只读）', 'Archived (read-only)')
    : thread.busy || revealing.size ? toolLabel(revealing.size ? '' : thread.activity ?? '') : thread.statusLabel || t('在线', 'Online');
  if (state.textContent !== presenceText) state.textContent = presenceText;
  const stateTitle = thread.signature || presenceText;
  if (state.title !== stateTitle) state.title = stateTitle;
  const browserPressed = String(side === 'browser');
  if (browserBtn.getAttribute('aria-pressed') !== browserPressed) browserBtn.setAttribute('aria-pressed', browserPressed);
  const profilePressed = String(side === 'profile');
  if (profileBtn.getAttribute('aria-pressed') !== profilePressed) profileBtn.setAttribute('aria-pressed', profilePressed);
  const showMore = !thread.archived && (thread.kind === 'chief' || thread.kind === 'specialist');
  if (showMore && !more.isConnected) tools.append(more);
  else if (!showMore && more.isConnected) more.remove();
  const existingBar = $('.chapter-readonly-bar');
  if (thread.archived) {
    const returnTarget = (thread.historyOf && threads.some(x => x.sessionId === thread.historyOf) ? thread.historyOf : null)
      ?? threads.find(x => x.kind === 'chief')?.sessionId
      ?? threads[0]?.sessionId;
    const barSig = thread.name + '\0' + (returnTarget ?? '') + '\0' + loc;
    if (!existingBar || existingBar._barSig !== barSig) {
      const bar = existingBar ?? el('div', null, 'chapter-readonly-bar');
      const info = el('span');
      info.append(icon('archive', 14), el('span', t('正在只读回看历史篇章 · ', 'Viewing archived chapter · ') + thread.name));
      bar.replaceChildren(info, ...(returnTarget ? [button(t('返回当前对话', 'Back to active chat'), () => select(returnTarget))] : []));
      bar._barSig = barSig;
      if (!existingBar) head.after(bar);
    }
  } else {
    existingBar?.remove();
  }
}
let layoutFrame = 0;
let lastLayoutBounds = '';
function flushLayoutBounds() {
  layoutFrame = 0;
  if (!ready) return;
  const rect = $('#composer').getBoundingClientRect();
  root.style.setProperty('--composer-height', rect.height + 'px');
  const bounds = {
    left: Math.round(rect.x),
    width: Math.round(rect.width),
    bottom: Math.max(0, Math.round(innerHeight - rect.top))
  };
  const key = bounds.left + ',' + bounds.width + ',' + bounds.bottom;
  if (key === lastLayoutBounds) return;
  lastLayoutBounds = key;
  guarded(() => request('assistant-hub:layout', { bounds }));
}
function layout() {
  if (root.dataset.side !== side) root.dataset.side = side;
  if (!ready || layoutFrame) return;
  layoutFrame = requestAnimationFrame(flushLayoutBounds);
}
new ResizeObserver(layout).observe($('#composer'));
const relativeFormatters = new Map();
const flowTimeFormatters = new Map();
function formatFlowTimestamp(at) {
  const loc = locale();
  let fmt = flowTimeFormatters.get(loc);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(loc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    flowTimeFormatters.set(loc, fmt);
  }
  return fmt.format(new Date(at));
}
function relative(at) {
  if (!at) return t('刚见面', 'Just met');
  const m = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (m < 1) return t('刚刚', 'Just now');
  const loc = locale();
  let f = relativeFormatters.get(loc);
  if (!f) {
    f = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' });
    relativeFormatters.set(loc, f);
  }
  return m < 60 ? f.format(-m, 'minute') : m < 1440 ? f.format(-Math.floor(m / 60), 'hour') : f.format(-Math.floor(m / 1440), 'day');
}
function deviceSettings() {
  const d = dialog(t('设备访问', 'Device access'));
  for (const [key, label] of [
    ['browser', t('浏览器控制', 'Browser control')],
    ['desktop', t('桌面控制', 'Desktop control')],
    ['diagnostics', t('本机命令诊断', 'Local command diagnostics')],
    ['tray', t('关闭窗口时最小化到托盘', 'Keep running in tray')],
    ['autostart', t('开机自动启动', 'Launch at login')],
  ]) {
    const field = d.field(label, key === 'diagnostics' ? snapshot.profile.diagnosticsEnabled !== false : Boolean(snapshot[key]), 'checkbox');
    field.onchange = async () => {
      field.disabled = true;
      try {
        await hub('setDevice', {
          device: key,
          enabled: field.checked
        });
        await refresh();
      } catch (error) {
        field.checked = !field.checked;
        showError(error);
      } finally {
        field.disabled = false;
      }
    };
  }
  d.finish();
}
function activityDetail(item) {
  const receiptNode = renderRunReceipt(item.receipt, item.verificationStatus);
  const task = item.routineId && snapshot.routines.find(x => x.id === item.routineId);
  const taskLink = task && button(t('查看这次任务','View this run'),()=>routineDetails(task,item.runId),'inline-link-btn');
  openDocumentModal({
    title: item.title,
    badge: item.verificationStatus ? verificationBadgeLabel(item.verificationStatus) : undefined,
    subtitle: contactDate(item.at),
    value: item.text,
    editable: false,
    extraSections: [receiptNode,taskLink].filter(Boolean),
    onDelete: () => confirmAction(
      t('从近期活动移除？会话汇报将保留。', 'Remove the activity and retain its chat report?'),
      async () => {
        await hub('removeActivity', { id: item.id });
        await refresh();
      }
    ),
    deleteLabel: t('删除活动记录', 'Remove activity'),
  });
}
async function jumpToBrowserUrl(url) {
  editor.close();
  setSide('browser');
  const browserSessionId = thread?.historyOf || thread?.sessionId;
  if (browserGranted && browserSessionId) await openSecretaryBrowserUrl(browserSessionId, url);
}
function openExternalLink(url) {
  if (thread?.sessionId && !thread.archived) {
    return hub('openBrowser', { sessionId: thread.sessionId, url, target: 'external' });
  }
  return request('assistant-hub:link', { url });
}
function openRichLink(url, preferBuiltin) {
  const browserSessionId = thread?.historyOf || thread?.sessionId;
  if (preferBuiltin && browserGranted && browserSessionId) return jumpToBrowserUrl(url);
  return openExternalLink(url);
}
function openLinkContextMenu(anchor, url, event) {
  presentMenu(anchor, [
    ...(browserGranted ? [[t('在右侧内置浏览器打开', 'Open in assistant browser'), () => jumpToBrowserUrl(url)]] : []),
    [t('用默认浏览器打开', 'Open in default browser'), () => openExternalLink(url)],
    [t('复制链接地址', 'Copy link'), () => request('assistant-hub:copy', { text: url })],
  ], event);
}
async function actOnMessageFileReference(message, targetThread, ref, action, range) {
  const res = await hub('actOnFileReference', {
    sessionId: targetThread.sessionId,
    ...(targetThread.historyOf ? { historyOf: targetThread.historyOf } : {}),
    messageId: message.id,
    candidate: ref.candidate,
    revision: ref.revision,
    action,
    ...(range?.startLine ? { startLine: range.startLine } : {}),
    ...(range?.endLine ? { endLine: range.endLine } : {}),
  });
  if (action === 'preview' && res?.url && mediaPreviewAccess()) {
    const item = {
      id: 'fileref:' + message.id + ':' + ref.candidate,
      name: res.name || ref.displayName,
      mimeType: res.mimeType || ref.mimeType,
      byteLength: res.byteLength ?? ref.byteLength,
      source: { kind: 'extension-url', url: res.url, mimeType: res.mimeType || ref.mimeType },
      allowAnnotate: ref.kind === 'image' && mediaPreviewAccess() === 'read-write' && !targetThread.archived,
      allowQuote: !targetThread.archived,
    };
    const opened = await request('media-preview:open', { items: [item], initialIndex: 0 });
    if (opened?.sessionId) {
      window.dispatchEvent(new CustomEvent('secretary-preview-opened', {
        detail: { sessionId: opened.sessionId, kind: 'message', thread: targetThread, message, items: [item] },
      }));
    }
  }
}
function openFileContextMenu(anchor, message, targetThread, ref, range, event) {
  presentMenu(anchor, [
    [t('快速预览', 'Quick preview'), () => actOnMessageFileReference(message, targetThread, ref, 'preview', range)],
    [t('在文件管理器中显示', 'Reveal in file manager'), () => actOnMessageFileReference(message, targetThread, ref, 'reveal', range)],
    [t('复制文件路径', 'Copy path'), () => request('assistant-hub:copy', { text: ref.displayPath })],
  ], event);
}
function showAllSourcesModal(sources) {
  dialog(t('全部来源', 'All sources'));
  const list = el('div', null, 'all-sources-list');
  for (const src of sources ?? []) {
    const row = button('', () => {
      if (!src.openable) {
        showError(new Error(t('该来源地址已脱敏，不能打开原始页面。', 'This source URL is redacted and cannot be opened.')));
        return;
      }
      return openRichLink(src.url, true);
    }, 'all-source-item');
    const domain = src.domain || (() => { try { return new URL(src.url).hostname; } catch { return ''; } })();
    row.append(
      el('strong', src.title || domain || src.url),
      el('small', [domain, src.snippet || (src.openable ? src.url : '')].filter(Boolean).join(' · ')),
    );
    list.append(row);
  }
  editor.append(list);
}
function findSignInRoutine(text, url) {
  const activeSignIn = (snapshot?.routines ?? []).filter(r => r.status === 'active' && r.signInRequired);
  if (!activeSignIn.length) return null;
  if (url) {
    const byExact = activeSignIn.find(r => r.signInRequired?.url === url);
    if (byExact) return byExact;
    try {
      const host = new URL(url).hostname;
      const byHost = activeSignIn.find(r => {
        if (!r.signInRequired?.url) return false;
        try { return new URL(r.signInRequired.url).hostname === host; } catch { return false; }
      });
      if (byHost) return byHost;
    } catch { /* ignore invalid url */ }
  }
  if (typeof text === 'string') {
    const byTitle = activeSignIn.find(r => r.title && text.includes(r.title));
    if (byTitle) return byTitle;
  }
  return activeSignIn.length === 1 ? activeSignIn[0] : null;
}
async function clearRoutineSignIn(id) {
  await hub('routine', { action: 'clear_sign_in', id, runNow: true });
  await Promise.all([refresh(), history(false, false)]);
}
function formatMediaClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
const follow = createFollowUp({ snapshot: () => snapshot, refresh, currentThread: () => thread, threads: () => threads, select });
function openActivity() {
  openRecentActivity({ snapshot: () => snapshot, refresh, select, activityDetail, follow });
}
function drawSide() {
  if (!snapshot || !thread) return;
  const pane = $('#side');
  if(side==='call-transcript' && activeRecord?.sessionId===thread.sessionId){
    delete pane.dataset.key;
    closeTranscript ??= transcriptPanel(pane,activeRecord,thread,()=>setSide('profile'));
    return;
  }
  if (side === 'none') {
    delete pane.dataset.key;
    if (pane.childElementCount) pane.replaceChildren();
    return;
  }
  if (side === 'browser') {
    delete pane.dataset.key;
    if (!browserGranted) {
      pane.replaceChildren(button(t('浏览器当前不可用，返回资料卡', 'Browser unavailable · Back to profile'), () => setSide('profile')));
      return;
    }
    browserPanel(pane, thread, snapshot.browserSessionIds ?? threads.map(x => x.sessionId));
    return;
  }
  const lastActiveText = relative(thread.kind === 'chief' ? snapshot.lastActive : thread.updatedAt);
  const channel = snapshot.contributions.find(group => group.cards?.length),
    first = channel?.cards[0];
  const ok = Boolean(snapshot.browser && snapshot.desktop);
  const count = snapshot.activities.filter(item => item.unread).length + snapshot.routines.filter(r => r.status === 'active').length;
  const wa = snapshot.workAccounts;
  const activeAccounts = Number(Boolean(wa?.github?.enabled)) + Number(Boolean(wa?.email?.enabled));
  const accountBadge = wa?.pendingProposalCount ? t('待决 ', 'Pending ') + wa.pendingProposalCount : activeAccounts ? String(activeAccounts) : '';
  const pendingSignIn = snapshot.routines.find(r => r.status === 'active' && r.signInRequired);
  const profileSig = JSON.stringify([
    locale(), thread.sessionId, thread.name, thread.avatar, thread.statusLabel ?? '', thread.signature ?? '',
    lastActiveText, snapshot.device, ok, Boolean(snapshot.tray), Boolean(snapshot.autostart),
    channel?.installationId ?? '', first?.id ?? '', first?.pillLabel ?? '', first?.title ?? '',
    count, accountBadge, snapshot.memory?.length ?? 0, snapshot.specialists?.length ?? 0,
    pendingSignIn?.id ?? '', pendingSignIn?.signInRequired?.url ?? ''
  ]);
  if (pane.dataset.key === profileSig && pane.firstElementChild?.classList.contains('profile')) return;
  const card = el('div', null, 'profile'),
    identity = button('', () => customize(thread, refresh), 'identity'),
    text = el('span');
  text.append(el('h1', thread.name), el('small', t('上次活跃 · ', 'Last active · ') + lastActiveText));
  card.append(tool('close',t('关闭资料卡','Close profile'),()=>setSide('none'),'profile-close'));
  identity.append(avatar(thread.avatar, 60), text);
  const pills = el('div', null, 'pills');
  const call = button('', () => navigate('call'), 'call');
  call.append(icon('phone', 16), t('呼叫', 'Call'));
  const config = button('', () => first ? navigate('contribution', {
    installationId: channel.installationId,
    cardId: first.id
  }) : openRoleSettings(thread));
  config.append(icon('sliders', 16), first?.pillLabel ?? first?.title ?? t('角色设定', 'Role settings'));
  pills.append(call, config);
  const dev = el('section'),
    device = button('', deviceSettings, 'device-row'),
    details = el('span');
  details.append(el('strong', snapshot.device), el('small', (ok ? t('此电脑 · 已允许访问', 'Access enabled') : t('部分权限未开启', 'Partial access')) + (snapshot.tray ? t(' · 托盘常驻', ' · In tray') : '') + (snapshot.autostart ? t(' · 开机自启', ' · Launch at login') : '')));
  device.append(icon('desktop'), details, el('i', null, ok ? 'dot' : 'dot partial'));
  dev.append(el('h2', t('设备', 'Device')), device, el('small', t('云端托管环境 · 即将推出', 'Cloud hosting · Coming soon'), 'cloud'));
  const activity=button('',openActivity,'browse profile-link');
  activity.append(icon('clock'),el('span',t('近期活动','Recent activity')),el('small',String(count),'count'),icon('chevron',16));
  const accountsLink=button('',()=>openHubSettings('accounts'),'browse profile-link work-accounts-link');
  accountsLink.append(icon('mail'),el('span',t('工作账号','Work accounts')));
  if (accountBadge) accountsLink.append(el('small',accountBadge,'count'));
  accountsLink.append(icon('chevron',16));
  const memoryLink = button('', () => openHubSettings('memory'), 'browse profile-link');
  memoryLink.append(icon('book'), el('span', t('个人记忆', 'Personal memory')), el('small', String(snapshot.memory?.length ?? 0), 'count'), icon('chevron', 16));
  const teamLink = button('', () => openHubSettings('team'), 'browse profile-link');
  teamLink.append(icon('people'), el('span', t('分身与扩展', 'Specialists & extensions')), el('small', String(snapshot.specialists?.length ?? 0), 'count'), icon('chevron', 16));
  if (first) {
    const heading = el('div', null, 'section-title');
    heading.append(identity, tool('sliders', t('角色设定', 'Role settings'), () => openRoleSettings(thread)));
    card.append(heading);
  } else card.append(identity);
  if(thread.statusLabel || thread.signature) card.append(el('small',[thread.statusLabel,thread.signature].filter(Boolean).join(' · '),'profile-status'));
  card.append(pills);
  const context = button('', () => openContext(thread), 'browse profile-link');
  context.append(icon('history'), el('span', t('上下文与运行详情','Context and runs')), icon('chevron',16));
  card.append(dev, context, accountsLink, activity, memoryLink, teamLink);
  if (pendingSignIn) {
    const verifyRow = button('', () => routineDetails(pendingSignIn), 'browse profile-link signin-alert');
    verifyRow.append(icon('lock', 16), el('span', t('巡检需登录核验', 'Sign-in required')), icon('chevron', 16));
    card.append(verifyRow);
  }
  pane.dataset.key = profileSig;
  pane.replaceChildren(card);
}
const revealing = new Map();
const arrivals = new Set();
function reveal(message) {
  arrivals.add(message.id);
  const count = segments(message,snapshot.profile.replyHabit).length;
  if (count < 2 || revealing.has(message.id)) return;
  const session = thread.sessionId;
  const next = shown => {
    if (thread.sessionId !== session || !revealing.has(message.id)) return;
    if (shown === count) revealing.delete(message.id);
    else { revealing.set(message.id,shown); setTimeout(() => next(shown+1),320); }
    drawHead();
    drawFlow();
  };
  revealing.set(message.id,1);
  setTimeout(() => next(2),320);
}
function shouldShowOnboardingGuide() {
  return Boolean(
    !onboardingDismissPending
    && snapshot
    && !snapshot.profile?.onboardingDismissed
    && thread?.kind === 'chief'
    && !thread.archived
    && !thread.historyOf
    && historyReady
    && !rows.length
    && !(pendingInputs.get(thread.sessionId)?.size)
    && !(snapshot.chapters?.length)
  );
}
function dismissOnboardingGuide() {
  if (onboardingDismissPending && snapshot?.profile?.onboardingDismissed) return;
  onboardingDismissPending = true;
  if (snapshot?.profile) snapshot.profile.onboardingDismissed = true;
  flow.querySelector('[data-onboarding-guide]')?.remove();
  void hub('updateProfile', { onboardingDismissed: true })
    .catch(() => {})
    .finally(() => { onboardingDismissPending = false; });
}
function renderOnboardingGuide() {
  if (!snapshot.workAccounts?.github?.hasToken && !onboardingCliProbe) {
    onboardingCliProbe = { checked: false, login: null };
    void hub('workAccount', { action: 'probe_github_cli' }).then(res => {
      onboardingCliProbe = {
        checked: true,
        login: res?.available && res?.loggedIn && typeof res.login === 'string' && res.login.trim() ? res.login.trim() : null,
      };
      if (onboardingCliProbe.login && flow.querySelector('[data-onboarding-guide]') && shouldShowOnboardingGuide()) {
        drawFlow();
      }
    }).catch(() => {
      onboardingCliProbe = { checked: true, login: null };
    });
  }
  const card = el('section', null, 'welcome-guide-card');
  card.dataset.onboardingGuide = '';
  const head = el('div', null, 'welcome-guide-head');
  const titleWrap = el('div', null, 'welcome-guide-title');
  const titleRow = el('div', null, 'welcome-guide-title-row');
  titleRow.append(icon('spark', 15), el('strong', t('快速上手指引', 'Quick start guide')));
  titleWrap.append(
    titleRow,
    el('small', t('点击空白处或跳过即可收起不再显示，所有设置随时可改', 'Click outside or skip to dismiss; change any setting anytime'))
  );
  const skipBtn = button(t('跳过', 'Skip'), () => dismissOnboardingGuide(), 'welcome-guide-skip');
  skipBtn.dataset.onboardingSkip = '';
  head.append(titleWrap, skipBtn);
  card.append(head);

  const makeRow = (heading, hint, pills) => {
    const row = el('div', null, 'welcome-guide-row');
    row.append(el('strong', heading), el('small', hint));
    const bar = el('div', null, 'welcome-guide-pills');
    bar.append(...pills);
    row.append(bar);
    return row;
  };
  const makePill = (iconName, label, action, pressed) => {
    const btn = button('', action, 'welcome-guide-pill');
    if (pressed !== undefined) btn.setAttribute('aria-pressed', String(Boolean(pressed)));
    if (iconName) btn.append(icon(iconName, 13));
    btn.append(el('span', label));
    return btn;
  };

  const lively = snapshot.profile?.replyHabit === 'lively';
  const rowProfile = makeRow(
    t('1. 形象、称呼与回复偏好', '1. Identity, style & autonomy'),
    t('右上角「资料卡 → 角色设定」管理你的称呼、回复习惯与审批档位（当前默认高自主模式）。', 'Open Profile → Role settings (top right) for how I address you, reply style, and autonomy (autonomous by default).'),
    [
      makePill(null, t('称呼与语言默认启用 · 管理共享', 'Name and language enabled by default · Manage sharing'), () => openMemory(dialog, refresh)),
      makePill('sliders', t('角色设定', 'Role settings'), () => openRoleSettings(thread)),
      makePill(null, t('自然分段', 'Natural splits'), async () => {
        await hub('updateProfile', { replyHabit: 'lively' });
        await refresh();
      }, lively),
      makePill(null, t('完整单条', 'Single reply'), async () => {
        await hub('updateProfile', { replyHabit: 'assistant' });
        await refresh();
      }, !lively),
    ]
  );

  const accountPills = [];
  if (onboardingCliProbe?.login && !snapshot.workAccounts?.github?.hasToken) {
    const ghLogin = onboardingCliProbe.login;
    const ghBtn = makePill('check', t('接入已登录 GitHub (' + ghLogin + ')', 'Connect GitHub (' + ghLogin + ')'), async () => {
      await hub('workAccount', { action: 'connect_github_cli', confirmed: true });
      showNotice(t('已接入本机 GitHub 账号 ' + ghLogin, 'Connected local GitHub account ' + ghLogin));
      await refresh();
    });
    ghBtn.classList.add('is-detected');
    ghBtn.dataset.onboardingGhCli = '';
    accountPills.push(ghBtn);
  }
  accountPills.push(
    makePill('mail', t('账号与邮箱', 'Accounts & email'), () => openHubSettings('accounts')),
    makePill('globe', t('内置浏览器登录', 'Sign in via built-in browser'), () => setSide('browser'))
  );
  const rowAccounts = makeRow(
    t('2. 账号、邮箱与常用网页', '2. Accounts, email & web sessions'),
    t('左上角联系人栏旁「助手中心管理 → 账号」管理邮箱与 GitHub；固定 2–3 个常用站点可直接点右上角「浏览器」扫码免扩展巡检。', 'Manage email & GitHub in Assistant hub → Accounts (top left), or sign into a few sites once in the built-in browser (top right).'),
    accountPills
  );

  const rowGuard = makeRow(
    t('3. 后台巡检守护与管理', '3. Background routines & memory'),
    t('「助手中心管理 → 例程 / 记忆」随时查看定时任务与个人记忆；开启托盘常驻或开机自启可避免关窗漏检。', 'View routines & memory in Assistant hub; keep running in tray or launch at login so schedules are not missed.'),
    [
      makePill('desktop', t('托盘常驻', 'Keep in tray'), async () => {
        await hub('setDevice', { device: 'tray', enabled: !snapshot.tray });
        await refresh();
      }, snapshot.tray),
      makePill('clock', t('开机自启', 'Launch at login'), async () => {
        await hub('setDevice', { device: 'autostart', enabled: !snapshot.autostart });
        await refresh();
      }, snapshot.autostart),
    ]
  );

  const starters = el('div', null, 'welcome-guide-starters');
  for (const prompt of [
    t('帮我看看今天有什么可以交给你打理的', 'What can I hand off to you today?'),
    t('每天早上 9 点帮我巡检重要邮件并汇总', 'Check my important emails every morning at 9 AM and summarize them'),
  ]) {
    const chip = button('', () => {
      myDraft().text = prompt;
      drawComposer();
      dismissOnboardingGuide();
      guarded(send);
    }, 'welcome-guide-starter');
    chip.append(icon('chat', 13), el('span', prompt));
    starters.append(chip);
  }

  card.append(rowProfile, rowAccounts, rowGuard, starters);
  return card;
}
function drawFlow(stick = false) {
  const nearBottom = stick || (flow.childElementCount > 0 && flow.scrollHeight - flow.scrollTop - flow.clientHeight < 64),
    part = [];
  const prior = new Map();
  const priorTimes = new Map();
  let priorEarlier = null;
  for (const child of flow.children) {
    if (child.tagName === 'ARTICLE' && child.dataset.message) {
      prior.set(child.dataset.message, child);
    } else if (child.tagName === 'TIME' && child.classList.contains('timestamp')) {
      const label = child.textContent;
      let bucket = priorTimes.get(label);
      if (!bucket) { bucket = []; priorTimes.set(label, bucket); }
      bucket.push(child);
    } else if (child.classList.contains('earlier')) {
      priorEarlier = child;
    }
  }
  if (hasEarlier) {
    const earlierLabel = t('查看更早消息', 'Earlier messages');
    if (priorEarlier) {
      if (priorEarlier.textContent !== earlierLabel) priorEarlier.textContent = earlierLabel;
      part.push(priorEarlier);
    } else {
      part.push(button(earlierLabel, older, 'earlier'));
    }
  }
  let previous;
  const current = [...rows];
  for (const [id, msg] of pendingInputs.get(thread.sessionId) ?? []) {
    if (current.some(x => x.id === id)) {
      pendingInputs.get(thread.sessionId).delete(id);
    } else {
      const after = current.findIndex(item => item.at >= msg.at && item.role === 'assistant');
      current.splice(after < 0 ? current.length : after, 0, msg);
    }
  }
  const visibleRows = [];
  for (const msg of groupCalls(current)) {
    if (previous === undefined || timeBreak(previous, msg.at)) {
      const label = formatFlowTimestamp(msg.at);
      const reusedTime = priorTimes.get(label)?.shift();
      part.push(reusedTime ?? el('time', label, 'timestamp'));
    }
    const pieces = segments(msg,snapshot.profile.replyHabit);
    for (const [index,text] of pieces.slice(0,revealing.get(msg.id) ?? pieces.length).entries()) {
      const key = msg.id + (index ? ':'+index : '');
      const signInSig = msg.role === 'assistant' && typeof text === 'string' && text.trimStart().startsWith('[需登录核验]')
        ? (snapshot?.routines ?? []).filter(r => r.status === 'active' && r.signInRequired).map(r => r.id + ':' + (r.signInRequired?.url ?? '')).join('|')
        : '';
      const fingerprint = JSON.stringify([msg.voice ? {...msg,voice:msg.voice.transcript} : msg,text,thread.name,thread.avatar,thread.id,thread.kind,thread.isGroup,locale(),signInSig]);
      let node = prior.get(key);
      if (node?.signature !== fingerprint) {
        const reloadProposal = () => Promise.all([refresh(), history(false, false)]);
        node = messageNode({...msg,text},thread,{
          onSelectThread: sessionId => select(sessionId),
          onResolveProposal: async (proposal, action, extras = {}) => {
            await hub('resolveWorkProposal', { id: proposal.id, action, ...extras });
            await reloadProposal();
          },
          onEditProposal: (proposal, selectedIds) => editProposalModal(proposal, reloadProposal, selectedIds),
          onUpgradeEmailScope: async () => {
            const preset = snapshot?.workAccounts?.email?.preset;
            await hub('workAccount', {
              action: 'upgrade_scopes',
              provider: preset === 'outlook' ? 'microsoft' : 'google',
              capabilities: ['mail.send'],
              openIn: 'external',
            });
            showNotice(t('已在系统默认浏览器打开发信权限增量授权页', 'Opened browser for incremental send authorization'));
          },
          onOpenFollowUp: follow.open,
          onOpenLink: (url, preferBuiltin) => openRichLink(url, preferBuiltin),
          onLinkContextMenu: openLinkContextMenu,
          onActFileReference: actOnMessageFileReference,
          onFileContextMenu: openFileContextMenu,
          onShowAllSources: showAllSourcesModal,
          findSignInRoutine,
          onClearRoutineSignIn: clearRoutineSignIn,
        });
        if(msg.kind!=='system')messageActions(node,msg,thread,{presentMenu,notificationActions:follow.notificationActions,predictionActions:suggestions.messageMenu,hidden:id=>{
          rows=rows.filter(item=>item.id!==id);pendingInputs.get(thread.sessionId)?.delete(id);drawFlow();
        },quote:value=>{myDraft().quote=value;drawComposer();draft.focus()},locate:id=>locateRecord({id,sessionId:thread.sessionId})});
        node.dataset.message = key;
        node.signature = fingerprint;
        if (index) node.classList.add('continuation');
        if (arrivals.has(msg.id)) node.classList.add('arrived');
      }
      part.push(node);
      visibleRows.push({row:node,at:msg.at});
    }
    previous = msg.at;
  }
  clusterRows(visibleRows);
  activities.insert(part);
  if (historyReady && !current.length) {
    const empty = el('div', null, 'welcome');
    empty.append(avatar(thread.avatar, 72), el('h2', thread.name));
    if (shouldShowOnboardingGuide()) empty.append(renderOnboardingGuide());
    part.push(empty);
  }
  const keep = new Set(part);
  let mutated = false;
  for (const old of [...flow.children]) {
    if (!keep.has(old)) {
      old.remove();
      mutated = true;
    }
  }
  for (const id of arrivals) if (!revealing.has(id)) arrivals.delete(id);
  for (let i=0;i<part.length;i++) {
    if (flow.children[i] !== part[i]) {
      flow.insertBefore(part[i],flow.children[i] ?? null);
      mutated = true;
    }
  }
  if (stick || (mutated && nearBottom)) flow.scrollTop = flow.scrollHeight;
}
async function locateRecord({id,sessionId}) {
  if (thread.sessionId!==sessionId) {
    let chapter=snapshot.chapters.find(item=>item.id===sessionId);
    if (!chapter && !threads.some(item=>item.sessionId===sessionId)) {
      const ownerSessionId = thread.historyOf || thread.sessionId;
      const list = await hub('chapters', { sessionId: ownerSessionId }).catch(() => []);
      chapter = Array.isArray(list) ? list.find(item => item.id === sessionId) : undefined;
    }
    if (chapter) await hub('openChapter',{id:sessionId});
    await select(sessionId, chapter ? { ...chapter, avatar: thread.avatar, historyOf: thread.historyOf || thread.sessionId } : undefined);
  }
  const find=()=>flow.querySelector('[data-message="'+CSS.escape(id)+'"]');
  let target=find();
  while (!target && hasEarlier && thread?.sessionId===sessionId) {await older();target=find()}
  if (thread?.sessionId!==sessionId) return;
  if (!target) throw new Error(t('原消息已移除','Original message unavailable'));
  const reduced=matchMedia('(prefers-reduced-motion:reduce)').matches;
  target.scrollIntoView({behavior:reduced?'instant':'smooth',block:'center'});
  target.classList.add('located');setTimeout(()=>target.classList.remove('located'),1400);
}
async function older() {
  if (!hasEarlier) return;
  const id=thread.sessionId,before=cursor;
  if (olderRequest?.id===id && olderRequest.before===before) return olderRequest.work;
  const work=(async()=>{
    const page=await readPage(thread,before);
    if (thread?.sessionId !== id || before !== cursor) return;
    const height = flow.scrollHeight;
    rows = [...page.messages, ...rows];
    cursor = page.before;
    hasEarlier = page.hasEarlier;
    drawFlow();
    flow.scrollTop += flow.scrollHeight - height;
  })();
  olderRequest={id,before,work};
  try {await work} finally {if(olderRequest?.work===work)olderRequest=undefined}
}
async function readPage(contact,before){
  return hub('readMessages',{sessionId:contact.sessionId,before});
}
async function history(initial = false, animate = !initial) {
  if(!thread)return;
  const id = thread.sessionId, key = ++readStamp;
  const page=await readPage(thread);
  if (key !== readStamp || thread?.sessionId !== id) return;
  const boundary = rows.findIndex(x => x.id === page.messages[0]?.id);
  if (historyReady && activePage && visible && animate) {
    const seen = new Set(rows.map(row => row.id));
    for (const message of page.messages) if (!seen.has(message.id) && message.at >= (rows.at(-1)?.at ?? 0)) reveal(message);
  }
  historyReady = true;
  rows = initial || !page.hasEarlier || boundary < 0 ? page.messages : [...rows.slice(0, boundary), ...page.messages];
  if (initial || !page.hasEarlier || boundary <= 0) {
    cursor = page.before;
    hasEarlier = page.hasEarlier;
  }
  lastRevision = Math.max(lastRevision,page.revision);
  suggestions.refresh();
  drawHead();
  drawFlow(initial);
  if (visible && activePage && document.visibilityState === 'visible' && thread.unreadCount && !thread.manualUnread) {
    await hub('markRead', {sessionId:id});
    if (thread.sessionId === id) {
      thread.unreadCount = 0;
      drawContacts();
    }
  }
}
function myDraft() {
  if (!drafts.has(thread.sessionId)) drafts.set(thread.sessionId, {
    text: '',
    files: []
  });
  return drafts.get(thread.sessionId);
}
function draftByteLength(file) {
  if (Number.isFinite(file.size) && file.size > 0) return file.size;
  if (!file.content) return 0;
  const pad = file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((file.content.length * 3) / 4) - pad);
}
function revokeDraftLease(file) {
  if (!file?.leaseId) return;
  const leaseId = file.leaseId;
  delete file.leaseId;
  delete file.streamUrl;
  void request('file-leases:revoke', { leaseId }).catch(() => {});
}
function draftSourceForPreview(file) {
  if (file.leaseId && file.streamUrl) {
    return { kind: 'extension-url', url: file.streamUrl, mimeType: file.mimeType || 'application/octet-stream' };
  }
  return { kind: 'base64', base64: file.content, mimeType: file.mimeType || 'application/octet-stream' };
}
async function openDraftPreview(current, targetFile) {
  if (!mediaPreviewAccess()) return;
  const targetCat = classifyFileCategory(targetFile.name, targetFile.mimeType);
  const targetPlayable = isPlayableMediaCategory(targetCat);
  const group = current.files.filter((entry) => isPlayableMediaCategory(classifyFileCategory(entry.name, entry.mimeType)) === targetPlayable);
  const items = group.map((entry) => {
    const cat = classifyFileCategory(entry.name, entry.mimeType);
    return {
      id: entry.id,
      name: entry.name,
      mimeType: entry.mimeType,
      byteLength: draftByteLength(entry),
      annotated: Boolean(entry.annotated),
      source: draftSourceForPreview(entry),
      allowAnnotate: cat === 'image' && mediaPreviewAccess() === 'read-write',
      allowRemove: true,
      editRecord: entry.editRecord ?? null,
    };
  });
  const initialIndex = Math.max(0, group.indexOf(targetFile));
  const opened = await request('media-preview:open', { items, initialIndex });
  if (opened?.sessionId && thread) {
    previewSessions.set(opened.sessionId, { kind: 'draft', threadSessionId: thread.sessionId });
  }
}
async function annotateDraftImage(file) {
  if (mediaPreviewAccess() !== 'read-write') return;
  const res = await request('media-preview:edit-image', {
    id: file.id,
    name: file.name,
    source: draftSourceForPreview(file),
    editRecord: file.editRecord ?? null,
  });
  if (res?.status === 'saved' && res.base64) {
    revokeDraftLease(file);
    file.content = res.base64;
    file.mimeType = res.mimeType || 'image/png';
    file.size = res.byteLength;
    file.annotated = Boolean(res.annotated);
    file.editRecord = res.record ?? null;
    drawComposer();
  }
}
function handleMediaPreviewEvent(event) {
  if (!event?.sessionId) return;
  const meta = previewSessions.get(event.sessionId);
  if (event.type === 'closed') {
    previewSessions.delete(event.sessionId);
    return;
  }
  if (!meta) return;
  if (meta.kind === 'draft') {
    const targetDraft = drafts.get(meta.threadSessionId);
    if (!targetDraft) return;
    const item = targetDraft.files.find((entry) => entry.id === event.itemId);
    if (event.type === 'annotated' && item && event.base64) {
      revokeDraftLease(item);
      item.content = event.base64;
      item.mimeType = event.mimeType || 'image/png';
      item.size = event.byteLength;
      item.annotated = Boolean(event.annotated);
      item.editRecord = event.record ?? null;
      if (thread?.sessionId === meta.threadSessionId) drawComposer();
    } else if (event.type === 'remove') {
      if (item) revokeDraftLease(item);
      targetDraft.files = targetDraft.files.filter((entry) => entry.id !== event.itemId);
      if (thread?.sessionId === meta.threadSessionId) drawComposer();
    }
    return;
  }
  if (meta.kind === 'message') {
    const targetSessionId = meta.thread?.sessionId ?? thread?.sessionId;
    if (!targetSessionId) return;
    if (!drafts.has(targetSessionId)) drafts.set(targetSessionId, { text: '', files: [] });
    const targetDraft = drafts.get(targetSessionId);
    const matchedItem = meta.items?.find((item) => item.id === event.itemId);
    if (event.type === 'annotated' && event.base64) {
      const baseName = (matchedItem?.name || 'annotated.png').replace(/\.[^.]+$/u, '');
      targetDraft.files.push({
        id: newId(),
        type: 'image',
        mimeType: event.mimeType || 'image/png',
        name: baseName + '-annotated.png',
        size: event.byteLength,
        content: event.base64,
        annotated: Boolean(event.annotated),
        editRecord: event.record ?? null,
      });
      if (meta.message && !targetDraft.quote) {
        targetDraft.quote = { id: meta.message.id, text: messageSummary(meta.message) };
      }
      if (thread?.sessionId === targetSessionId) {
        drawComposer();
        draft.focus();
      }
    } else if (event.type === 'quote' && meta.message) {
      const range = event.timeRange;
      if (range && Number.isFinite(range.startSec)) {
        const startText = formatMediaClock(range.startSec);
        const endText = Number.isFinite(range.endSec) && range.endSec > range.startSec ? formatMediaClock(range.endSec) : '';
        const rangeText = endText ? startText + '–' + endText : startText;
        const suffix = typeof range.label === 'string' && range.label.trim() ? ' · ' + range.label.trim() : '';
        const timeText = rangeText + suffix;
        targetDraft.quote = { id: meta.message.id, text: '[' + timeText + '] ' + messageSummary(meta.message) };
        const clipName = matchedItem?.name ? matchedItem.name + ' ' : '';
        const snippet = '> ' + t('媒体片段 ', 'Media clip ') + clipName + '[' + timeText + ']';
        if (!targetDraft.text.includes(snippet)) {
          targetDraft.text = targetDraft.text.trim() ? targetDraft.text.trimEnd() + '\n' + snippet + '\n' : snippet + '\n';
        }
      } else {
        targetDraft.quote = { id: meta.message.id, text: messageSummary(meta.message) };
      }
      if (thread?.sessionId === targetSessionId) {
        drawComposer();
        draft.focus();
      }
    }
  }
}
function handleUiArtifactDraftEvent(event) {
  const targetSessionId = typeof event?.sessionId === 'string' && event.sessionId ? event.sessionId : thread?.sessionId;
  if (!targetSessionId) return;
  if (!drafts.has(targetSessionId)) drafts.set(targetSessionId, { text: '', files: [] });
  const targetDraft = drafts.get(targetSessionId);
  const label = event.label || (event.title + ' (v' + event.revision + ')');
  const summaryText = typeof event.summaryText === 'string' ? event.summaryText.trim() : '';
  const promptText = typeof event.promptText === 'string' ? event.promptText.trim() : '';
  if (event.messageId && (thread?.sessionId !== targetSessionId || rows.some(row => row.id === event.messageId))) {
    targetDraft.quote = {
      id: event.messageId,
      text: [label, summaryText].filter(Boolean).join(' · '),
    };
  }
  if (event.mode === 'fill_prompt' && promptText) {
    targetDraft.text = targetDraft.text.trim() ? targetDraft.text.trimEnd() + '\n\n' + promptText : promptText;
  } else if (event.mode === 'attach_quote') {
    const compact = summaryText.replace(/\s*\n+\s*/gu, ' / ');
    const snippet = '> ' + label + (compact ? '：' + compact : '');
    if (!targetDraft.text.includes(snippet)) {
      targetDraft.text = targetDraft.text.trim() ? targetDraft.text.trimEnd() + '\n' + snippet + '\n' : snippet + '\n';
    }
  }
  if (thread?.sessionId === targetSessionId) {
    drawComposer();
    draft.focus();
  }
}
let composerChrome = null;
let composerChromeSig = '';
let lastQuoteSig = null;
let lastFilesSig = null;
let lastPrimarySig = '';
function drawComposer() {
  const current = myDraft();
  const loc = locale();
  const quoteSig = (current.quote ? current.quote.id + '\0' + current.quote.text : '') + '\0' + loc;
  if (quoteSig !== lastQuoteSig) {
    lastQuoteSig = quoteSig;
    const preview = $('#quote-draft');
    preview.hidden = !current.quote;
    preview.replaceChildren(...(current.quote ? [el('span', current.quote.text), tool('close', t('取消引用', 'Cancel quote'), () => { delete myDraft().quote; drawComposer(); })] : []));
  }
  if (draft.value !== current.text) draft.value = current.text;
  const placeholder = t('发送消息…', 'Message…');
  if (draft.placeholder !== placeholder) draft.placeholder = placeholder;
  const isArchived = !!thread.archived;
  if (draft.disabled !== isArchived) draft.disabled = isArchived;
  const canEdit = mediaPreviewAccess() === 'read-write';
  const filesSig = loc + '|' + Number(canEdit) + '|' + current.files.map(file => {
    if (!file.id) file.id = newId();
    return file.id + ':' + Number(Boolean(file.annotated)) + ':' + (file.size ?? file.content?.length ?? 0);
  }).join(',');
  if (filesSig !== lastFilesSig) {
    lastFilesSig = filesSig;
    $('#files').replaceChildren(...current.files.map(file => {
      const cat = classifyFileCategory(file.name, file.mimeType);
      const meta = FILE_CATEGORY_ICONS[cat] ?? FILE_CATEGORY_ICONS.generic;
      const { stem, ext, extBadge } = splitFileName(file.name);
      const sizeText = formatFileBytes(draftByteLength(file));
      const card = el('div', null, 'draft-attachment');
      if (file.annotated) card.dataset.annotated = 'true';
      const main = button('', () => openDraftPreview(current, file), 'draft-attachment-main');
      main.title = file.name;
      if (cat === 'image') {
        const thumb = el('img', null, 'draft-thumb');
        thumb.src = file.streamUrl || ('data:' + (file.mimeType || 'image/png') + ';base64,' + file.content);
        thumb.alt = file.name;
        main.append(thumb);
      } else {
        const ico = el('span', null, 'draft-file-icon');
        ico.dataset.tone = meta.tone;
        ico.append(icon(meta.icon, 16));
        main.append(ico);
      }
      const textWrap = el('span', null, 'draft-file-meta');
      const nameRow = el('span', null, 'im-file-name');
      nameRow.append(el('span', stem, 'im-file-stem'));
      if (ext) nameRow.append(el('span', ext, 'im-file-ext'));
      const subParts = [extBadge, sizeText].filter(Boolean);
      if (file.annotated) subParts.push(t('已标注', 'Annotated'));
      textWrap.append(nameRow);
      if (subParts.length) textWrap.append(el('small', subParts.join(' · '), 'im-file-sub'));
      main.append(textWrap);
      card.append(main);
      if (cat === 'image' && canEdit) {
        card.append(tool('brush', t('标注图片', 'Annotate image'), () => annotateDraftImage(file), 'icon-btn draft-action-btn'));
      }
      card.append(tool('close', t('移除附件', 'Remove attachment'), () => {
        revokeDraftLease(file);
        current.files = current.files.filter(x => x !== file);
        drawComposer();
      }, 'icon-btn draft-action-btn'));
      return card;
    }));
  }
  const chromeSig = loc;
  if (!composerChrome) {
    const file = el('input');
    file.id = 'picker';
    file.type = 'file';
    file.multiple = true;
    file.hidden = true;
    file.onchange = () => guarded(() => addFiles(file.files));
    const pick = tool('plus', '', () => presentMenu(pick, [
      ...suggestions.commands(),
      [t('技能', 'Skills'), () => {
        const target = thread.sessionId;
        presentMenu(pick, hub('skillShortcuts', { sessionId: target }).then(({ shortcuts }) => {
          if (thread.sessionId !== target || thread.archived) return [];
          if (!shortcuts?.length) return [[t('未设置技能快捷入口', 'No skill shortcuts'), null]];
          return shortcuts.map(({ name, command }) => [name, () => {
            if (thread.sessionId !== target || thread.archived) return;
            draft.value = command + draft.value;
            draft.dispatchEvent(new Event('input', { bubbles: true }));
            draft.focus();
            draft.setSelectionRange(draft.value.length, draft.value.length);
          }]);
        }).catch(() => [[t('无法读取技能', 'Unable to load skills'), null]]));
      }],
      [t('添加图片或文件', 'Attach files'), () => (fileLeasesAccess() ? guarded(pickLeasedFiles) : file.click())],
      [t('新建提醒或监控', 'New reminder or watch'), () => routineForm()],
      [t('近期活动与例程', 'Recent activity and routines'), openActivity],
      [t('添加个人记忆', 'Add personal memory'), () => editMemory()],
      ...(thread.kind === 'topic' ? suggestions.forgetMenu(confirmAction) : []),
    ]));
    const stickerBtn = tool('smile', '', () => stickerPicker(thread, snapshot, refresh));
    $('#tools').replaceChildren(file, pick);
    $('#mic').replaceChildren(suggestions.shortcuts, suggestions.anchor, stickerBtn, suggestions.mic);
    composerChrome = { pick, stickerBtn };
  }
  if (composerChromeSig !== chromeSig) {
    composerChromeSig = chromeSig;
    setButtonLabel(composerChrome.pick, t('添加', 'Add'));
    setButtonLabel(composerChrome.stickerBtn, t('表情', 'Stickers'));
  }
  drawPrimary();
}
function drawPrimary() {
  suggestions.refresh();
  const hasDraft = /\S/u.test(draft.value) || myDraft().files.length > 0;
  const mode = thread.busy ? 'stop' : hasDraft ? 'send' : 'call';
  const disabled = !!thread.archived;
  const sig = mode + '|' + Number(disabled) + '|' + locale();
  if (sig === lastPrimarySig) return;
  lastPrimarySig = sig;
  const act = mode === 'stop'
    ? tool('stop', t('停止生成', 'Stop'), () => hub('stopGeneration', { sessionId: thread.sessionId }), 'send')
    : mode === 'send' ? tool('send', t('发送', 'Send'), send, 'send')
    : tool('waveform', t('实时语音通话', 'Live voice call'), () => dial(), 'send');
  act.disabled = disabled;
  $('#send').replaceChildren(act);
}
async function addLeasedFiles(leases, annotateFirst = false) {
  const current = myDraft();
  const attachments = leases
    .filter(lease => lease && typeof lease.leaseId === 'string' && lease.leaseId)
    .map(lease => ({
      id: newId(),
      type: String(lease.mimeType || '').startsWith('image/') ? 'image' : 'file',
      mimeType: lease.mimeType || 'application/octet-stream',
      name: lease.name || t('文件', 'File'),
      size: Number.isFinite(lease.size) ? lease.size : 0,
      leaseId: lease.leaseId,
      streamUrl: lease.streamUrl,
      annotated: false,
      editRecord: null,
    }));
  if (!attachments.length) return [];
  current.files.push(...attachments);
  drawComposer();
  if (annotateFirst) {
    const firstImage = attachments.find(file => file.type === 'image');
    if (firstImage) await annotateDraftImage(firstImage);
  }
  return attachments;
}
async function pickLeasedFiles() {
  const picked = await request('file-leases:pick', { multiSelections: true });
  if (Array.isArray(picked) && picked.length) await addLeasedFiles(picked);
}
async function addFiles(files) {
  const current = myDraft();
  const attachments = await Promise.all(Array.from(files).map(async f => ({
    id: newId(),
    type: f.type.startsWith('image/') ? 'image' : 'file',
    mimeType: f.type || 'application/octet-stream',
    name: f.name,
    size: f.size,
    content: (await readFile(f)).split(',')[1],
    annotated: false,
    editRecord: null,
  })));
  current.files.push(...attachments);
  drawComposer();
  return attachments;
}
const sending = new Set();
async function send() {
  if (suggestions.consumePrediction()) return;
  const id=thread.sessionId,
    current = myDraft(),
    text = current.text.trim(),
    files = [...current.files], quote=current.quote;
  const payloadAttachments = files.map(file => file.leaseId
    ? { type: file.type, mimeType: file.mimeType, name: file.name, leaseId: file.leaseId }
    : { type: file.type, mimeType: file.mimeType, name: file.name, content: file.content });
  const optimisticAttachments = files.map(({ type, mimeType, name, size, content, streamUrl }) => ({
    type,
    mimeType,
    name,
    size,
    ...(content ? { content } : {}),
    ...(streamUrl ? { streamUrl } : {}),
  }));
  if (thread.archived || sending.has(id) || !text && !files.length) return;
  if (flow.querySelector('[data-onboarding-guide]')) dismissOnboardingGuide();
  sending.add(id);
  const afterSend = suggestions.sending();
  const requestId = newId();
  const at = Date.now();
  try {
    await hub('sendMessage', {
      sessionId: id,
      text,
      attachments: payloadAttachments,
      quoteId:quote?.id,
      ...(afterSend && { predicted:true }),
      requestId
    });
    void afterSend?.(requestId);
    if(current.quote===quote)delete current.quote;
    if (current.text.trim() === text) current.text = '';
    current.files = current.files.filter(x => !files.includes(x));
    const msg = {
      id: requestId + ':input',
      role: 'user',
      quote,
      text,
      attachments: optimisticAttachments,
      at
    };
    if (!pendingInputs.has(id)) pendingInputs.set(id, new Map());
    pendingInputs.get(id).set(msg.id, msg);
    if (thread.sessionId === id) {
      drawFlow(true);
      drawComposer();
      draft.focus();
    }
  } finally {
    sending.delete(id);
  }
}
async function select(id, chapter) {
  clearStatus();
  cancelHostDropTarget();
  if(side==='call-transcript' && id!==thread?.sessionId)setSide('profile');
  editor.close();
  hideMenu();
  const next = threads.find(x => x.sessionId === id) ?? (chapter ? {
    id,
    sessionId: id,
    name: chapter.title,
    avatar: chapter.avatar ?? snapshot.profile.avatar,
    ...(chapter.historyOf ? { historyOf: chapter.historyOf } : {}),
    kind: 'topic',
    archived: true
  } : null);
  if (!next) return;
  if(next.manualUnread){await hub('markRead',{sessionId:next.sessionId});next.manualUnread=false}
  if (thread?.sessionId === next.sessionId && historyReady) {
    thread = next;
    drawContacts();
    drawHead();
    drawSide();
    drawFlow();
    drawComposer();
    layout();
    await history(false, false);
    return;
  }
  window.dispatchEvent(new Event('secretary-thread-switch'));
  activities.reset();
  thread = next;
  syncActivities();
  rows = [];
  lastRevision = 0;
  cursor = null;
  hasEarlier = false;
  historyReady = false;
  revealing.clear();
  arrivals.clear();

  drawContacts();
  drawHead();
  drawSide();
  drawFlow(true);
  drawComposer();
  layout();
  await history(true);
}
async function applyPanel() {
  if (!snapshot || !panelIntent) return;
  const {
    panel,
    intent
  } = panelIntent;
  if (root.dataset.intent === intent) return;
  root.dataset.intent = intent;
  if (panel === 'memory') await openMemory(dialog,refresh);
  if (panel === 'manage') openHubSettings('accounts');
  if (panel === 'browser' || panel === 'card') setSide(panel === 'browser' ? 'browser' : 'profile');
  if (panel === 'author-extension') await authorExtension();
}
async function refresh() {
  const key = ++stamp;
  const work = (async () => {
    const [data, list] = await Promise.all([hub('snapshot'), hub('listThreads')]);
    if (key !== stamp) return latestRefreshPromise;
    snapshot = data;
    threads = list;
    suggestions.retainThreads(threads);
    bindForms(data, refresh, select, authorExtension, jumpToBrowserUrl, target => customize(target, refresh), () => setSide('browser'), follow, threads, openActivity);
    const newContext = requested && JSON.stringify(requested) !== applied;
    const chiefFallback = threads.find(x => x.kind === 'chief') ?? threads[0];
    const next = (newContext && threads.find(x => x.sessionId === requested.thread))
      || threads.find(x => x.sessionId === thread?.sessionId)
      || (thread?.archived ? thread : null)
      || chiefFallback;
    if (!next) return;
    if (newContext) {
      applied = JSON.stringify(requested);
      if (requested.reply) {
        const cached = drafts.get(next.sessionId) ?? {
          text: '',
          files: []
        };
        cached.text += requested.reply;
        drafts.set(next.sessionId, cached);
      }
    }
    if (thread?.sessionId !== next.sessionId) await select(next.sessionId);else {
      thread = next;
      syncActivities();
      drawContacts();
      drawHead();
      drawSide();
      drawComposer();
      layout();
    }
    await applyPanel();
  })();
  latestRefreshPromise = work;
  return work;
}
$('#search').oninput = drawContacts;
draft.oninput = () => {
  myDraft().text = draft.value;
  drawPrimary();
};
draft.onkeydown = event => {
  if (!event.defaultPrevented && event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!thread.busy) guarded(send);
  }
};
draft.onpaste = event => {
  if (event.clipboardData.files.length) {
    event.preventDefault();
    guarded(() => addFiles(event.clipboardData.files));
  }
};
const chatColumn = $('.chat');
const chatDropzone = $('#chat-dropzone');
let hostDropTargetActive = false;
let pendingDropAnnotate = false;
let pendingDropAnnotateUntil = 0;
function cancelHostDropTarget() {
  if (!hostDropTargetActive) return;
  hostDropTargetActive = false;
  pendingDropAnnotate = false;
  parent.postMessage({ type: 'file-leases:drop-target', active: false }, '*');
}
function hasFileDrag(dt) {
  return Boolean(dt && ((dt.files?.length ?? 0) > 0 || Array.from(dt.types ?? []).includes('Files')));
}
function setChatDrag(active, annotate = false) {
  if (!chatColumn || !chatDropzone) return;
  if (active) {
    chatColumn.dataset.dragActive = 'true';
    chatDropzone.hidden = false;
    chatDropzone.replaceChildren(
      icon(annotate ? 'brush' : 'attach', 20),
      el('span', annotate ? t('松开添加并标注图片', 'Drop to attach and annotate') : t('松开添加图片或文件', 'Drop files to attach'))
    );
  } else {
    delete chatColumn.dataset.dragActive;
    chatDropzone.hidden = true;
    chatDropzone.replaceChildren();
  }
}
const onChatDragOver = event => {
  if (!thread || thread.archived || document.querySelector('dialog[open]') || !hasFileDrag(event.dataTransfer)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  const annotate = Boolean(event.shiftKey && mediaPreviewAccess() === 'read-write');
  if (fileLeasesAccess()) {
    pendingDropAnnotate = annotate;
    pendingDropAnnotateUntil = Date.now() + 2500;
    if (!hostDropTargetActive) {
      hostDropTargetActive = true;
      parent.postMessage({ type: 'file-leases:drop-target', active: true }, '*');
    }
    return;
  }
  setChatDrag(true, annotate);
};
chatColumn.addEventListener('dragenter', onChatDragOver);
chatColumn.addEventListener('dragover', onChatDragOver);
chatColumn.addEventListener('dragleave', event => {
  if (hostDropTargetActive) return;
  if (!(event.relatedTarget instanceof Node) || !chatColumn.contains(event.relatedTarget)) {
    setChatDrag(false);
  }
});
chatColumn.addEventListener('drop', event => {
  const annotate = Boolean(event.shiftKey && mediaPreviewAccess() === 'read-write');
  setChatDrag(false);
  if (hostDropTargetActive || !thread || thread.archived || !event.dataTransfer?.files?.length) return;
  event.preventDefault();
  event.stopPropagation();
  const dropped = Array.from(event.dataTransfer.files);
  guarded(async () => {
    const added = await addFiles(dropped);
    if (annotate) {
      const firstImage = added?.find(file => file.type === 'image');
      if (firstImage) await annotateDraftImage(firstImage);
    }
  });
});
window.addEventListener('dragend', () => {
  if (!hostDropTargetActive) setChatDrag(false);
});
window.addEventListener('blur', () => {
  if (!hostDropTargetActive) setChatDrag(false);
});
document.addEventListener('dragover', event => {
  if (hasFileDrag(event.dataTransfer)) event.preventDefault();
});
document.addEventListener('drop', event => {
  if (hasFileDrag(event.dataTransfer)) {
    event.preventDefault();
    setChatDrag(false);
  }
});
$('#status').onclick = () => {
  clearStatus();
};
for (const [event, action] of [['pointerenter', 'hold'], ['pointerleave', 'release']]) {
  $('.contacts').addEventListener(event, () => {
    if (root.dataset.collapsed === 'true') guarded(() => request('assistant-hub:sidebar', { action }));
  });
}

window.addEventListener('secretary-host', ({
  detail: data
}) => {
  if (data.channel === 'hbs:app-ready') {
    if (!ready && innerWidth > 0 && media.matches) side = 'none';
    ready = true;
    suggestions.refresh(data.capabilities.predictionV1 ?? null, data.capabilities.commandPickerV1 ?? null);
    browserGranted = !!data.capabilities.browserV1;
    guarded(refresh);
  }
  if (data.channel === 'hbs:app-context') {
    const ctx = data.context ?? {};
    if (ctx.sidebar) {
      root.style.setProperty('--sidebar-width', ctx.sidebar.width + 'px');
      root.dataset.collapsed = String(ctx.sidebar.collapsed);
      root.dataset.peek = String(ctx.sidebar.peek);
      root.dataset.sidebarSide = ctx.sidebar.side;

      layout();
    }
    if (ctx.intent) {
      panelIntent = ctx;
      guarded(applyPanel);
    }
    const returning = !activePage && ctx.active !== false;
    activePage = ctx.active !== false;
    suggestions.refresh();
    syncActivities();
    browserVisibility(activePage && ctx.nativeVisible !== false);
    if (returning && thread) guarded(async () => { await refresh(); await history(false,false); });
    if (ctx.thread && JSON.stringify(requested) !== JSON.stringify({
      thread: ctx.thread,
      reply: ctx.reply,
      jumpId: ctx.jumpId
    })) {
      requested = {
        thread: ctx.thread,
        reply: ctx.reply,
        jumpId: ctx.jumpId
      };
      if (ready) guarded(refresh);
    }
  }
  if (data.channel === 'hbs:file-leases-drop-end') {
    hostDropTargetActive = false;
    setChatDrag(false);
    return;
  }
  if (data.channel === 'hbs:workbench-changed' && data.capability === 'fileLeasesV1' && data.value?.type === 'dropped') {
    const annotate = pendingDropAnnotate && Date.now() < pendingDropAnnotateUntil;
    pendingDropAnnotate = false;
    hostDropTargetActive = false;
    setChatDrag(false);
    if (thread && !thread.archived && Array.isArray(data.value.leases) && data.value.leases.length) {
      guarded(() => addLeasedFiles(data.value.leases, annotate));
    }
    return;
  }
  if (data.channel === 'hbs:workbench-changed' && data.capability === 'mediaPreviewV1') {
    handleMediaPreviewEvent(data.value);
    return;
  }
  if (data.channel === 'hbs:ui-environment' && snapshot) {
    activities.translate();
    drawContacts();
    drawSide();
    drawHead();
    drawComposer();
    drawFlow();
  }
  if (data.channel !== 'hbs:workbench-changed') return;
  if (data.capability === 'browserV1') {
    if (data.value?.type==='state') activities.update(data.value.value);
    browserEvent(data.value);
    return;
  }
  if (data.capability !== 'assistantHubV1') return;
  const event = data.value;
  if (event?.type === 'ui-artifact-draft') {
    handleUiArtifactDraftEvent(event);
    return;
  }
  if (event?.type === 'stream') {
    const contact = threads.find(x => x.sessionId === event.sessionId);
    if (!contact || event.revision <= lastRevision && contact === thread) return;
    const sameActivity = contact.busy && (contact.activity ?? '') === (event.tool ?? '');
    contact.busy = true;
    contact.activity = event.tool;
    if (contact === thread) {
      lastRevision = event.revision;
      suggestions.refresh();
      if (sameActivity) return;
      drawHead();
      drawPrimary();
    }
  } else scheduleHubSync(event);
});
let hubSyncRunning = false;
let hubSyncScheduled = false;
let hubSyncNeedsHistory = false;
const hubSyncErrors = [];
function scheduleHubSync(event) {
  if (event?.error) hubSyncErrors.push(event.error);
  if (!event?.sessionId || event.sessionId === thread?.sessionId) hubSyncNeedsHistory = true;
  if (hubSyncScheduled) return;
  hubSyncScheduled = true;
  queueMicrotask(() => {
    hubSyncScheduled = false;
    if (hubSyncRunning) return;
    guarded(async () => {
      hubSyncRunning = true;
      try {
        while (true) {
          const needHistory = hubSyncNeedsHistory;
          const errors = hubSyncErrors.splice(0, hubSyncErrors.length);
          hubSyncNeedsHistory = false;
          await refresh();
          for (const err of errors) showError(err);
          if (needHistory && thread && (threads.some(x => x.sessionId === thread.sessionId) || thread.archived)) {
            await history();
          }
          if (!hubSyncNeedsHistory && !hubSyncErrors.length && !hubSyncScheduled) break;
        }
      } finally {
        hubSyncRunning = false;
      }
    });
  });
}
new IntersectionObserver(entries => {
  visible = entries[0].isIntersecting;
  suggestions.refresh();
  if (visible && thread) guarded(() => history(false,false));
}).observe(root);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && activePage && thread) guarded(() => history(false,false));
});

// Resizable right side panel drag handle
(() => {
  const handle = $('#side-resizer');
  if (!handle) return;
  const KEY = 'hbs.secretary.sideWidth';
  const clampWidth = px => Math.max(290, Math.min(Math.min(860, Math.round(innerWidth * 0.64)), Math.round(px)));
  try {
    const saved = Number(localStorage.getItem(KEY));
    if (Number.isFinite(saved) && saved >= 290) root.style.setProperty('--side-width', clampWidth(saved) + 'px');
  } catch { /* Opaque sandboxed origins may disallow localStorage */ }

  let dragging = false, startX = 0, startW = 0;
  handle.addEventListener('pointerdown', e => {
    dragging = true;
    startX = e.clientX;
    startW = $('#side').getBoundingClientRect().width;
    handle.dataset.dragging = 'true';
    root.dataset.resizing = 'true';
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener('pointermove', e => {
    if (!dragging) return;
    const next = clampWidth(startW + (startX - e.clientX));
    root.style.setProperty('--side-width', next + 'px');
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    delete handle.dataset.dragging;
    delete root.dataset.resizing;
    const cur = Math.round($('#side').getBoundingClientRect().width);
    try { localStorage.setItem(KEY, String(cur)); } catch { /* ignore */ }
    layout();
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('dblclick', () => {
    root.style.removeProperty('--side-width');
    try { localStorage.removeItem(KEY); } catch { /* ignore */ }
    layout();
  });
  handle.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const cur = $('#side').getBoundingClientRect().width;
    const next = clampWidth(cur + (e.key === 'ArrowLeft' ? 24 : -24));
    root.style.setProperty('--side-width', next + 'px');
    try { localStorage.setItem(KEY, String(next)); } catch { /* ignore */ }
    layout();
  });
})();
