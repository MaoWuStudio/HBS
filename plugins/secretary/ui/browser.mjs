// SPDX-License-Identifier: MPL-2.0
import { avatar, browser, button, el, hub, icon, locale, request, showError, t, tool } from './view.mjs';
import { confirmAction } from './forms.mjs';
import { formatFileBytes } from '../../shared/file-format-primitives.mjs';

let state,
  active = false,
  shown = true,
  zoomed = false,
  target,
  last = '',
  seq = 0,
  stateSeq = 0,
  librarySeq = 0,
  tabStrip,
  toolbarWrap,
  toolbar,
  bar,
  urlInput,
  backBtn,
  forwardBtn,
  reloadBtn,
  siteBtn,
  autofillBtn,
  externalBtn,
  historyBtn,
  downloadsBtn,
  moreBtn,
  progressBar,
  errorBar,
  authHandoffBar,
  popoverLayer,
  stage,
  freezeImg,
  stageMode = null,
  freezeImgTabId = null,
  contact,
  allowed,
  viewKey,
  selectedViewKey = null,
  frameTimer,
  clockTimer = 0,
  frameVersion = 0,
  popoverKind = null,
  popoverSeq = 0,
  overlaySent = false,
  overlayYielded = false,
  overlayRevision = 0,
  overlayPreparePromise = null,
  prepareSafetyTimer = 0,
  restoreToken = 0,
  autofillAnchor = null,
  libraryData = null,
  libraryQuery = '',
  libraryBusy = false,
  libraryConfirm = false,
  libraryError = '',
  submittingUrl = false,
  addressFocused = false,
  addressJustFocused = false,
  addressSelectOnMouseUp = false,
  addressFocusFrame = 0;

const freezeFrames = new Map();
const dismissedAuthTabs = new Set();
let externalAuthBusyTabId = null;
const GOOGLE_EMBEDDED_SIGNIN_RE = /^https:\/\/accounts\.google\.com\/(?:(?:v\d+\/)?(?:signin|o\/oauth2|oauth|gsi|ServiceLogin|accountchooser|addsession|chooser|interactivelogin|interactive|lifecycle|checkcookie)(?:[/?#]|$)|$)/iu;
const APPLE_EMBEDDED_SIGNIN_RE = /^https:\/\/appleid\.apple\.com\/auth(?:[/?#]|$)/iu;
const SEARCH_ENGINES = [
  { id: 'bing', zh: 'Bing', en: 'Bing' },
  { id: 'google', zh: 'Google', en: 'Google' },
  { id: 'baidu', zh: '百度', en: 'Baidu' },
  { id: 'duckduckgo', zh: 'DuckDuckGo', en: 'DuckDuckGo' }
];

function restrictedAuthProvider(url) {
  if (typeof url !== 'string' || !url) return null;
  if (GOOGLE_EMBEDDED_SIGNIN_RE.test(url)) return 'Google';
  if (APPLE_EMBEDDED_SIGNIN_RE.test(url)) return 'Apple';
  return null;
}

function formatErrorWithCode(error) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : '';
  return `${code} ${message}`;
}

function isOsAuthCanceledError(error) {
  return /\bbrowser_os_auth_canceled\b/u.test(formatErrorWithCode(error));
}

function isAutofillRetryableChangeError(error) {
  return /\b(?:browser_document_changed|browser_autofill_form_changed)\b/u.test(formatErrorWithCode(error));
}

function resolveAutofillRetryFormId(nextForms, previousFormId, kind) {
  if (!Array.isArray(nextForms) || !nextForms.length) return '';
  const exact = nextForms.find(item => item?.id === previousFormId && (!kind || item.kind === kind));
  if (exact?.id) return exact.id;
  const sameKind = kind ? nextForms.filter(item => item?.kind === kind) : nextForms;
  return sameKind.length === 1 && typeof sameKind[0]?.id === 'string' ? sameKind[0].id : '';
}

function isDialogOpen() {
  return Boolean(document.querySelector('dialog[open]'));
}

function isMenuOpen() {
  const menu = document.querySelector('#menu');
  return Boolean(menu && !menu.hidden);
}

function wantsLocalOverlay() {
  return active && Boolean(popoverKind || isDialogOpen() || isMenuOpen());
}

function setPreparingOverlay(flag) {
  if (prepareSafetyTimer) {
    clearTimeout(prepareSafetyTimer);
    prepareSafetyTimer = 0;
  }
  if (flag) {
    document.documentElement.dataset.browserPreparingOverlay = 'true';
    prepareSafetyTimer = setTimeout(() => {
      prepareSafetyTimer = 0;
      delete document.documentElement.dataset.browserPreparingOverlay;
    }, 160);
  } else {
    delete document.documentElement.dataset.browserPreparingOverlay;
  }
}

function syncHostOverlay() {
  const next = active && overlayYielded;
  if (next === overlaySent) return;
  overlaySent = next;
  parent.postMessage({ type: 'browser:overlay', active: next }, '*');
}

function positionFreezeImg(frame) {
  if (!freezeImg) return;
  const stageRect = stage?.getBoundingClientRect();
  const placement = frame?.presentation;
  if (
    placement
    && stageRect
    && Number.isFinite(placement.x)
    && Number.isFinite(placement.y)
    && Number.isFinite(placement.width)
    && Number.isFinite(placement.height)
    && placement.width > 0
    && placement.height > 0
  ) {
    freezeImg.style.left = `${placement.x - stageRect.left}px`;
    freezeImg.style.top = `${placement.y - stageRect.top}px`;
    freezeImg.style.width = `${placement.width}px`;
    freezeImg.style.height = `${placement.height}px`;
  } else {
    freezeImg.style.left = '0px';
    freezeImg.style.top = '0px';
    freezeImg.style.width = '100%';
    freezeImg.style.height = '100%';
  }
}

function hideFreezeBackdrop() {
  if (!freezeImg) return;
  freezeImg.hidden = true;
}

async function captureLiveFreezeFrame(tabId = target?.engine === 'embedded' ? target.tabId : null) {
  if (!active || !tabId) return null;
  const fetchFrame = () => browser('getPageFrame', { target: { engine: 'embedded', tabId } });
  try {
    const value = await fetchFrame().catch(error => {
      const msg = error instanceof Error ? error.message : String(error ?? '');
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (active && target?.engine === 'embedded' && target.tabId === tabId
        && (msg.includes('browser_snapshot_page_changed') || code === 'browser_snapshot_page_changed')) {
        return fetchFrame();
      }
      throw error;
    });
    if (value && typeof value.dataUrl === 'string' && value.dataUrl) {
      freezeFrames.set(tabId, value);
      if (active && freezeImg && target?.engine === 'embedded' && target.tabId === tabId) {
        positionFreezeImg(value);
        freezeImg.src = value.dataUrl;
        freezeImg.hidden = false;
        freezeImgTabId = tabId;
        if (typeof freezeImg.decode === 'function') {
          await freezeImg.decode().catch(() => {});
        }
      }
      return value;
    }
  } catch {
    // Ignore when page frame capture is unavailable in lightweight harnesses or blank tabs.
  }
  return null;
}

function ensureOverlayYielded() {
  if (!active || !wantsLocalOverlay()) return Promise.resolve(false);
  if (overlayYielded) return Promise.resolve(true);
  if (overlayPreparePromise) return overlayPreparePromise;
  const rev = ++overlayRevision;
  const shouldCaptureLive = active && shown && target?.engine === 'embedded';
  if (shouldCaptureLive && (isDialogOpen() || isMenuOpen())) {
    setPreparingOverlay(true);
  }
  overlayPreparePromise = (async () => {
    try {
      if (shouldCaptureLive && target?.engine === 'embedded') {
        const frame = await captureLiveFreezeFrame(target.tabId);
        if (frame && active && rev === overlayRevision && wantsLocalOverlay()) {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
      }
    } finally {
      setPreparingOverlay(false);
      overlayPreparePromise = null;
    }
    if (!active || rev !== overlayRevision || !wantsLocalOverlay()) return false;
    overlayYielded = true;
    bounds();
    return true;
  })();
  return overlayPreparePromise;
}

function scheduleOverlaySync() {
  const rev = ++overlayRevision;
  queueMicrotask(() => {
    if (rev !== overlayRevision) return;
    if (!active) {
      setPreparingOverlay(false);
      overlayYielded = false;
      syncHostOverlay();
      return;
    }
    if (wantsLocalOverlay()) {
      if (!overlayYielded) void ensureOverlayYielded();
      return;
    }
    setPreparingOverlay(false);
    if (overlayYielded) {
      overlayYielded = false;
      bounds();
    }
  });
}

const bounds = () => {
  if (!stage) return;
  syncHostOverlay();
  const box = stage.getBoundingClientRect();
  const blocked = !shown || overlayYielded;
  const rect = active && !blocked && target?.engine === 'embedded' && box.width > 0 && box.height > 0 ? {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height
  } : null;
  if (target?.engine === 'embedded') {
    if (blocked) {
      restoreToken++;
      if (freezeImg && freezeImgTabId === target.tabId && freezeImg.getAttribute('src')) {
        const cached = freezeFrames.get(target.tabId);
        if (cached) positionFreezeImg(cached);
        freezeImg.hidden = false;
      }
    }
  } else {
    restoreToken++;
    hideFreezeBackdrop();
  }
  const key = JSON.stringify([target?.tabId, rect]);
  if (key === last) {
    if (target?.engine === 'embedded' && !blocked && active && rect) {
      const token = ++restoreToken;
      requestAnimationFrame(() => {
        if (token === restoreToken && active && shown && !overlayYielded && !wantsLocalOverlay()) {
          hideFreezeBackdrop();
        }
      });
    }
    return;
  }
  const previously = last;
  last = key;
  if (rect || (previously && previously !== '[null,null]')) {
    const token = ++restoreToken;
    const restoring = Boolean(rect && target?.engine === 'embedded');
    void browser('setBounds', {
      bounds: rect,
      ...(target?.engine === 'embedded' ? { tabId: target.tabId } : {})
    }).then(() => {
      if (restoring && token === restoreToken && active && shown && !overlayYielded && !wantsLocalOverlay()) {
        requestAnimationFrame(() => {
          if (token === restoreToken && active && shown && !overlayYielded && !wantsLocalOverlay()) {
            hideFreezeBackdrop();
          }
        });
      }
    }).catch(showError);
  }
};

const observer = new ResizeObserver(bounds);

function setPopoverExpanded(kind) {
  siteBtn?.setAttribute('aria-expanded', String(kind === 'site'));
  autofillBtn?.setAttribute('aria-expanded', String(kind === 'autofill'));
  historyBtn?.setAttribute('aria-expanded', String(kind === 'history'));
  downloadsBtn?.setAttribute('aria-expanded', String(kind === 'downloads'));
  moreBtn?.setAttribute('aria-expanded', String(kind === 'more'));
}

function clearPopoverDom() {
  popoverSeq++;
  popoverKind = null;
  libraryConfirm = false;
  libraryError = '';
  popoverLayer?.replaceChildren();
  if (popoverLayer) popoverLayer.hidden = true;
  setPopoverExpanded(null);
}

function closePopover() {
  if (!popoverKind) return;
  clearPopoverDom();
  scheduleOverlaySync();
}

function viewKeyForEmbedded(tab) {
  return 'embedded:' + tab.id;
}

function viewKeyForHeadless(remote, remoteTab) {
  return 'headless:' + remote.sessionId + ':' + remote.connectionId + ':' + remoteTab.id;
}

function viewKeyForCompanion(item) {
  return 'companion:' + item.target.profileId + ':' + item.target.tabId;
}

export function selectActivityPage(page,nextState) {
  stateSeq++;
  state = nextState;
  selectedViewKey = page.engine==='companion' ? viewKeyForCompanion({target:page})
    : page.engine==='headless' ? viewKeyForHeadless(page,{id:page.tabId}) : viewKeyForEmbedded({id:page.tabId});
  viewKey = null;
}

function ownedBrowserViews() {
  const owns = id => contact.kind === 'chief' ? allowed.has(id) : id === contact.sessionId;
  const candidates = (state?.tabs ?? []).filter(
    item => owns(item.sessionId) || owns(item.control?.owner.rootSessionId) || owns(item.control?.owner.sessionId)
  );
  const remotes = (state?.controlSessions ?? []).filter(
    session => session.connected && session.connectionId && owns(session.sessionId) && session.tabs.length
  );
  const remote = remotes.find(session => session.tabs.some(item=>viewKeyForHeadless(session,item)===selectedViewKey)) ?? remotes[0];
  const remoteTab = remote?.tabs.find(item => item.id === remote.controlledTabId) ?? remote?.tabs.find(item=>item.active) ?? remote?.tabs[0];
  const presentations = (state?.presentations ?? []).filter(item => owns(item.sessionId));
  const companionTabs = (state?.companion?.profiles ?? []).flatMap(profile =>
    (profile.tabs ?? []).filter(item =>
      owns(item.control?.owner.rootSessionId)
      || owns(item.control?.owner.sessionId)
      || presentations.some(p =>
        p.target?.engine === 'companion'
        && p.target.profileId === profile.profileId
        && p.target.tabId === item.target.tabId
      )
    )
  );
  const embedded = candidates.find(x => x.id === state.activeTabId) ?? candidates.at(-1);

  let mode = 'none';
  let activeCompanion = null;
  if (selectedViewKey) {
    const matchedEmbedded = candidates.find(item => viewKeyForEmbedded(item) === selectedViewKey);
    const matchedCompanion = companionTabs.find(item => viewKeyForCompanion(item) === selectedViewKey);
    if (matchedEmbedded) {
      mode = 'embedded';
    } else if (matchedCompanion) {
      mode = 'companion';
      activeCompanion = matchedCompanion;
    } else if (remote && remoteTab && viewKeyForHeadless(remote, remoteTab) === selectedViewKey) {
      mode = 'headless';
    } else {
      selectedViewKey = null;
    }
  }
  if (mode === 'none') {
    const latestPresentation = presentations.at(-1)?.target;
    if (latestPresentation?.engine === 'companion') {
      const presented = companionTabs.find(
        item => item.target.profileId === latestPresentation.profileId && item.target.tabId === latestPresentation.tabId
      );
      if (presented) {
        mode = 'companion';
        activeCompanion = presented;
      }
    } else if (latestPresentation?.engine === 'headless' && remote && remoteTab) {
      mode = 'headless';
    }
  }
  if (mode === 'none') {
    if (embedded) mode = 'embedded';
    else if (companionTabs.length) {
      mode = 'companion';
      activeCompanion = companionTabs.at(-1);
    } else if (remote && remoteTab) mode = 'headless';
  }

  const remoteFirst = mode === 'headless';
  const companionFirst = mode === 'companion' && Boolean(activeCompanion);
  const tab = companionFirst ? activeCompanion : remoteFirst ? remoteTab : embedded;
  const control = companionFirst ? activeCompanion?.control : remoteFirst ? remote?.control : tab?.control;
  return { candidates, remote, remoteTab, companionTabs, activeCompanion, embedded, remoteFirst, companionFirst, tab, control };
}

function isActiveDownload(row) {
  return row?.state === 'in_progress' || Boolean(row?.canResume);
}

function downloadFraction(rows) {
  if (!rows.length || rows.some(row => !row.totalBytes)) return undefined;
  const total = rows.reduce((sum, row) => sum + (row.totalBytes ?? 0), 0);
  if (!total) return undefined;
  const received = rows.reduce((sum, row) => sum + (row.receivedBytes ?? 0), 0);
  return Math.min(1, Math.max(0, received / total));
}

function buildProgressRing(value, paused, label) {
  const wrap = el('span', null, 'browser-dl-ring' + (value === undefined ? ' is-indeterminate' : '') + (paused ? ' is-paused' : ''));
  wrap.setAttribute('role', 'progressbar');
  wrap.setAttribute('aria-label', label);
  wrap.setAttribute('aria-valuemin', '0');
  wrap.setAttribute('aria-valuemax', '100');
  if (value !== undefined) wrap.setAttribute('aria-valuenow', String(Math.round(value * 100)));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  track.setAttribute('class', 'browser-dl-ring-track');
  track.setAttribute('cx', '12');
  track.setAttribute('cy', '12');
  track.setAttribute('r', '10');
  const arc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  arc.setAttribute('class', 'browser-dl-ring-value');
  arc.setAttribute('cx', '12');
  arc.setAttribute('cy', '12');
  arc.setAttribute('r', '10');
  arc.setAttribute('pathLength', '100');
  arc.setAttribute('stroke-dasharray', `${value === undefined ? 25 : value * 100} 100`);
  svg.append(track, arc);
  wrap.append(svg);
  return wrap;
}

function updateDownloadIndicator() {
  if (!downloadsBtn) return;
  const rows = libraryData?.downloads ?? [];
  const activeRows = rows.filter(isActiveDownload);
  const paused = activeRows.length > 0 && activeRows.every(row => row.paused || row.state === 'interrupted');
  downloadsBtn.classList.toggle('is-downloading', activeRows.length > 0);
  const label = t('下载', 'Downloads');
  downloadsBtn.title = activeRows.length > 0
    ? (paused ? t('下载已暂停', 'Downloads paused') : t('正在下载 {{count}} 个文件', 'Downloading {{count}} file(s)', { count: activeRows.length }))
    : label;
  downloadsBtn.setAttribute('aria-label', label);
  downloadsBtn.replaceChildren(icon('download', 14));
  if (activeRows.length > 0) {
    downloadsBtn.append(buildProgressRing(downloadFraction(activeRows), paused, t('下载进度', 'Download progress')));
  }
}

async function refreshLibrary() {
  if (!active) return null;
  const mark = ++librarySeq;
  const includeHistory = popoverKind === 'history';
  try {
    const next = await browser('library', includeHistory ? { action: 'list' } : { action: 'list', includeHistory: false });
    if (!active || mark !== librarySeq) return null;
    if (next && typeof next === 'object') {
      libraryData = includeHistory
        ? next
        : { ...next, history: Array.isArray(libraryData?.history) ? libraryData.history : [] };
    } else {
      libraryData = { downloads: [], history: [], downloadDirectory: '' };
    }
    updateDownloadIndicator();
    if (popoverKind === 'downloads' || popoverKind === 'history') renderLibraryPopover(popoverKind, false);
    return libraryData;
  } catch (error) {
    if (active && mark === librarySeq) {
      libraryError = error instanceof Error ? error.message : String(error);
      if (popoverKind === 'downloads' || popoverKind === 'history') renderLibraryPopover(popoverKind, false);
    }
    return null;
  }
}

async function runLibraryAction(payload) {
  if (libraryBusy) return false;
  libraryBusy = true;
  libraryError = '';
  const mark = ++librarySeq;
  if (popoverKind === 'downloads' || popoverKind === 'history') renderLibraryPopover(popoverKind, false);
  try {
    const next = await browser('library', payload);
    if (active && mark === librarySeq && next && typeof next === 'object') {
      libraryData = next;
      updateDownloadIndicator();
    }
    return true;
  } catch (error) {
    libraryError = error instanceof Error ? error.message : String(error);
    return false;
  } finally {
    libraryBusy = false;
    if (active && (popoverKind === 'downloads' || popoverKind === 'history')) renderLibraryPopover(popoverKind, false);
  }
}

async function reopenHistoryUrl(url) {
  if (libraryBusy || !url) return;
  libraryBusy = true;
  libraryError = '';
  try {
    const isFile = url.startsWith('file:');
    state = await browser('createTab', {
      ownerSessionId: contact.sessionId,
      ...(isFile ? {} : { url })
    });
    if (isFile && state?.activeTabId) {
      state = await browser('open', {
        ownerSessionId: contact.sessionId,
        tabId: state.activeTabId,
        url
      });
    }
    closePopover();
    viewKey = null;
    draw();
  } catch (error) {
    libraryError = error instanceof Error ? error.message : String(error);
    if (popoverKind === 'history') renderLibraryPopover('history', false);
  } finally {
    libraryBusy = false;
  }
}

function downloadStateLabel(row) {
  if (row.paused) return t('已暂停', 'Paused');
  switch (row.state) {
    case 'in_progress': return t('下载中', 'Downloading');
    case 'completed': return t('已完成', 'Completed');
    case 'cancelled': return t('已取消', 'Cancelled');
    case 'interrupted': return t('已中断', 'Interrupted');
    default: return '';
  }
}

function renderLibraryRows(scroll, view) {
  scroll.replaceChildren();
  const lang = locale();
  const q = libraryQuery.trim().toLocaleLowerCase(lang);
  if (view === 'history') {
    const rows = (libraryData?.history ?? []).filter(row =>
      `${row.title ?? ''} ${row.url ?? ''}`.toLocaleLowerCase(lang).includes(q)
    );
    if (!rows.length) {
      scroll.append(el('p', libraryData ? (q ? t('没有匹配的记录', 'No matching entries') : t('暂无浏览历史', 'No browsing history yet')) : t('正在读取…', 'Loading…'), 'browser-library-empty'));
      return;
    }
    const today = new Date().toLocaleDateString(lang);
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString(lang);
    let previousDay = '';
    for (const row of rows) {
      const day = new Date(row.visitedAt).toLocaleDateString(lang);
      if (day !== previousDay) {
        previousDay = day;
        scroll.append(el('h3', day === today ? t('今天', 'Today') : day === yesterday ? t('昨天', 'Yesterday') : day, 'browser-library-day'));
      }
      const item = el('div', null, 'browser-history-row');
      const link = button('', () => reopenHistoryUrl(row.url), 'browser-history-link');
      link.disabled = libraryBusy;
      link.title = row.url;
      link.append(
        icon('globe', 14),
        el('span', row.title || row.url, 'browser-history-title'),
        el('time', new Date(row.visitedAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }))
      );
      const removeBtn = button('', () => runLibraryAction({ action: 'remove-history', id: row.id }), 'icon-btn browser-library-row-btn');
      removeBtn.disabled = libraryBusy;
      removeBtn.title = t('从历史记录中删除', 'Remove from history');
      removeBtn.setAttribute('aria-label', `${t('删除记录', 'Delete entry')} ${row.title || row.url}`);
      removeBtn.append(icon('close', 13));
      item.append(link, removeBtn);
      scroll.append(item);
    }
    return;
  }

  const rows = (libraryData?.downloads ?? []).filter(row =>
    `${row.safeFileName ?? ''} ${row.originalFileName ?? ''} ${row.sourceDomain ?? ''}`.toLocaleLowerCase(lang).includes(q)
  );
  if (!rows.length) {
    scroll.append(el('p', libraryData ? (q ? t('没有匹配的记录', 'No matching downloads') : t('暂无下载', 'No downloads yet')) : t('正在读取…', 'Loading…'), 'browser-library-empty'));
    return;
  }
  const list = el('ul', null, 'browser-download-list');
  for (const row of rows) {
    const li = el('li', null, 'browser-download-row');
    li.dataset.downloadId = row.id;
    const activeDl = isActiveDownload(row);
    const completed = row.state === 'completed';
    const resume = Boolean(row.paused || row.state === 'interrupted');
    const nameText = row.safeFileName || row.originalFileName || t('未命名文件', 'Untitled');
    const fileBtn = button('', () => runLibraryAction({ action: 'download', id: row.id, operation: 'open' }), 'browser-download-link');
    fileBtn.disabled = !completed || libraryBusy;
    fileBtn.title = row.path || row.originalFileName || nameText;
    if (completed) fileBtn.setAttribute('aria-label', `${t('打开文件', 'Open file')} ${nameText}`);
    const subText = completed
      ? `${formatFileBytes(row.totalBytes || row.receivedBytes || 0)} · ${new Date(row.completedAtMs ?? row.createdAtMs).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })}`
      : (row.state === 'in_progress' && !row.paused && row.sourceDomain ? row.sourceDomain : downloadStateLabel(row));
    fileBtn.append(el('span', nameText, 'browser-download-name'), el('small', subText, 'browser-download-sub'));
    const content = el('div', null, 'browser-download-content');
    content.append(fileBtn);
    if (row.error) content.append(el('p', row.error, 'browser-library-error'));
    const actions = el('div', null, 'browser-download-actions');
    if (activeDl) {
      const toggleBtn = button('', () => runLibraryAction({ action: 'download', id: row.id, operation: resume ? 'resume' : 'pause' }), 'icon-btn browser-library-row-btn browser-dl-toggle');
      toggleBtn.disabled = libraryBusy || (resume && !row.canResume);
      const toggleLabel = resume ? t('继续下载', 'Resume download') : t('暂停下载', 'Pause download');
      toggleBtn.title = toggleLabel;
      toggleBtn.setAttribute('aria-label', `${toggleLabel} ${nameText}`);
      toggleBtn.append(buildProgressRing(downloadFraction([row]), resume, `${t('下载进度', 'Download progress')} ${nameText}`), icon(resume ? 'play' : 'pause', 11));
      const cancelBtn = button('', () => runLibraryAction({ action: 'download', id: row.id, operation: 'cancel' }), 'icon-btn browser-library-row-btn');
      cancelBtn.disabled = libraryBusy;
      cancelBtn.title = t('取消下载', 'Cancel download');
      cancelBtn.setAttribute('aria-label', `${t('取消下载', 'Cancel download')} ${nameText}`);
      cancelBtn.append(icon('close', 13));
      actions.append(toggleBtn, cancelBtn);
    } else {
      if (completed) {
        const showBtn = button('', () => runLibraryAction({ action: 'download', id: row.id, operation: 'show' }), 'icon-btn browser-library-row-btn');
        showBtn.disabled = libraryBusy;
        showBtn.title = t('所在文件夹', 'Show in folder');
        showBtn.setAttribute('aria-label', `${t('所在文件夹', 'Show in folder')} ${nameText}`);
        showBtn.append(icon('folder', 14));
        actions.append(showBtn);
      }
      const removeBtn = button('', () => runLibraryAction({ action: 'download', id: row.id, operation: 'remove' }), 'icon-btn browser-library-row-btn');
      removeBtn.disabled = libraryBusy;
      removeBtn.title = t('从列表中移除，保留文件', 'Remove from list');
      removeBtn.setAttribute('aria-label', `${t('移除记录', 'Remove record')} ${nameText}`);
      removeBtn.append(icon('trash', 13));
      actions.append(removeBtn);
    }
    li.append(icon('file', 18), content, actions);
    list.append(li);
  }
  scroll.append(list);
}

function renderLibraryPopover(view, focusSearch) {
  if (!popoverLayer || popoverKind !== view || !active) return;
  const isHistory = view === 'history';
  const label = isHistory ? t('历史记录', 'History') : t('下载', 'Downloads');
  const canClear = isHistory
    ? Boolean(libraryData?.history?.length)
    : Boolean(libraryData?.downloads?.some(row => !isActiveDownload(row)));

  const card = el('div', null, 'browser-popover-card library-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', label);

  const heading = el('div', null, 'browser-popover-head');
  const headActions = el('div', null, 'browser-library-head-actions');
  if (!isHistory) {
    const dirBtn = tool('folder', t('打开下载文件夹', 'Open downloads folder'), () => runLibraryAction({ action: 'open-directory' }), 'icon-btn');
    dirBtn.disabled = libraryBusy;
    dirBtn.replaceChildren(icon('folder', 15));
    headActions.append(dirBtn);
  }
  const clearBtn = tool('trash', isHistory ? t('清空浏览历史', 'Clear browsing history') : t('清空下载记录', 'Clear download history'), () => {
    libraryConfirm = true;
    renderLibraryPopover(view, false);
  }, 'icon-btn');
  clearBtn.disabled = libraryBusy || !canClear;
  clearBtn.replaceChildren(icon('trash', 14));
  headActions.append(clearBtn);
  if (!isHistory) {
    const settingsBtn = tool('sliders', t('下载设置', 'Download settings'), async () => {
      closePopover();
      await request('workbench:action', {
        action: { type: 'open-browser-settings', section: 'general', ...(target ? { target } : {}) }
      });
    }, 'icon-btn');
    settingsBtn.replaceChildren(icon('sliders', 14));
    headActions.append(settingsBtn);
  }
  const closeBtn = tool('close', t('关闭', 'Close'), closePopover, 'icon-btn');
  closeBtn.replaceChildren(icon('close', 14));
  headActions.append(closeBtn);
  heading.append(icon(isHistory ? 'history' : 'download', 15), el('strong', label), headActions);
  card.append(heading);

  const searchWrap = el('label', null, 'browser-library-search');
  const searchInput = el('input');
  searchInput.type = 'search';
  searchInput.value = libraryQuery;
  searchInput.placeholder = isHistory ? t('搜索浏览历史', 'Search browsing history') : t('搜索下载记录', 'Search downloads');
  searchInput.setAttribute('aria-label', searchInput.placeholder);
  searchWrap.append(icon('search', 14), searchInput);
  card.append(searchWrap);

  if (libraryError) {
    const err = el('p', libraryError, 'browser-library-error');
    err.setAttribute('role', 'alert');
    card.append(err);
  }
  if (libraryData?.issues?.[view]) {
    const issue = el('p', libraryData.issues[view], 'browser-library-error');
    issue.setAttribute('role', 'status');
    card.append(issue);
  }
  if (libraryConfirm) {
    const confirmBox = el('div', null, 'browser-library-confirm');
    confirmBox.setAttribute('role', 'alertdialog');
    confirmBox.setAttribute('aria-label', t('清空记录', 'Clear records'));
    confirmBox.append(el('p', isHistory
      ? t('将清空浏览历史，此操作无法撤销。', 'Clear all browsing history? This cannot be undone.')
      : t('将清除已结束的下载记录，保留下载文件和正在进行的下载。', 'Clear finished download records? Downloaded files and active downloads stay intact.')));
    const confirmFooter = el('div', null, 'browser-popover-actions');
    confirmFooter.append(
      button(t('取消', 'Cancel'), () => {
        libraryConfirm = false;
        renderLibraryPopover(view, true);
      }, 'secondary-btn'),
      button(t('清空记录', 'Clear'), async () => {
        const done = await runLibraryAction({ action: isHistory ? 'clear-history' : 'clear-downloads' });
        if (done) {
          libraryConfirm = false;
          renderLibraryPopover(view, true);
        }
      }, 'danger-btn')
    );
    confirmBox.append(confirmFooter);
    card.append(confirmBox);
  }

  const scroll = el('div', null, 'browser-library-scroll');
  renderLibraryRows(scroll, view);
  searchInput.oninput = () => {
    libraryQuery = searchInput.value;
    renderLibraryRows(scroll, view);
  };
  card.append(scroll);
  popoverLayer.replaceChildren(card);
  if (focusSearch) searchInput.focus();
}

async function openPopover(kind, options = {}) {
  if (!active || !popoverLayer) return;
  const forceRefresh = Boolean(options?.refresh);
  if (popoverKind === kind && !forceRefresh) {
    closePopover();
    return;
  }
  const seqMark = ++popoverSeq;
  popoverKind = kind;
  libraryConfirm = false;
  libraryError = '';
  if (kind === 'downloads' || kind === 'history') libraryQuery = '';
  setPopoverExpanded(kind);

  if (!overlayYielded) {
    popoverLayer.hidden = true;
    const ready = await ensureOverlayYielded();
    if (!ready || !active || popoverKind !== kind || seqMark !== popoverSeq) return;
  }

  popoverLayer.hidden = false;

  if (kind === 'downloads' || kind === 'history') {
    renderLibraryPopover(kind, true);
    void refreshLibrary();
    return;
  }

  popoverLayer.replaceChildren(el('div', t('正在读取…', 'Loading…'), 'browser-popover-card'));

  const { tab: currentTab, control: currentControl } = ownedBrowserViews();
  const currentTarget = target;
  const card = el('div', null, 'browser-popover-card');
  card.setAttribute('role', 'dialog');

  if (kind === 'site') {
    card.setAttribute('aria-label', t('站点信息与登录态', 'Site info and cookies'));
    const heading = el('div', null, 'browser-popover-head');
    const closeBtn = tool('close', t('关闭', 'Close'), closePopover, 'icon-btn');
    closeBtn.replaceChildren(icon('close', 14));
    heading.append(icon('shield', 15), el('strong', t('站点信息与 Cookie', 'Site info & cookies')), closeBtn);
    card.append(heading);
    const [siteInfo, prefs] = await Promise.all([
      currentTarget ? browser('getSiteInfo', { target: currentTarget }).catch(() => null) : Promise.resolve(null),
      browser('getPreferences').catch(() => null),
    ]);
    if (popoverKind !== 'site' || !active || seqMark !== popoverSeq) return;
    const originText = siteInfo?.origin || currentTab?.addressBarUrl || currentTab?.url || t('当前无已打开站点', 'No active page');
    const isSecure = Boolean(siteInfo?.security === 'secure' || siteInfo?.https || (currentTab && /^https:/iu.test(originText)));
    const isLocal = Boolean(siteInfo?.security === 'local' || (currentTab && /^file:/iu.test(originText)));
    const securityText = !currentTab
      ? t('待机状态', 'Standby')
      : isSecure
        ? t('HTTPS 安全连接', 'Secure HTTPS connection')
        : isLocal
          ? t('本地文件页面', 'Local file page')
          : t('非加密连接', 'Connection not encrypted');
    const infoBox = el('div', null, 'browser-popover-meta');
    infoBox.append(el('strong', originText), el('small', securityText));
    if (siteInfo?.certificate?.issuer) {
      infoBox.append(el('small', `${t('证书签发机构：', 'Issued by: ')}${siteInfo.certificate.issuer}`));
    } else if (siteInfo?.certificateSummary) {
      infoBox.append(el('small', siteInfo.certificateSummary));
    }
    card.append(infoBox);

    if (prefs && typeof prefs.retainSession === 'boolean') {
      const row = el('label', null, 'browser-popover-toggle');
      const copy = el('span');
      copy.append(el('strong', t('保留登录态与 Cookie', 'Keep cookies & login state')), el('small', t('关闭后退出工作台时将清理会话 Cookie', 'Clear session cookies when disabled')));
      const toggle = el('input');
      toggle.type = 'checkbox';
      toggle.checked = prefs.retainSession;
      toggle.onchange = async () => {
        toggle.disabled = true;
        try {
          await browser('setPreferences', { retainSession: toggle.checked });
        } catch (error) {
          toggle.checked = !toggle.checked;
          showError(error);
        } finally {
          toggle.disabled = false;
        }
      };
      row.append(copy, toggle);
      card.append(row);
    }

    const actions = el('div', null, 'browser-popover-actions');
    actions.append(button(t('清理浏览数据与 Cookie…', 'Clear browsing data…'), () => {
      closePopover();
      confirmAction(
        t('清理内置浏览器的 Cookie、缓存与站点登录态？', 'Clear built-in browser cookies, cache, and site logins?'),
        async () => {
          await browser('clearBrowsingData');
          state = await browser('getState');
          viewKey = null;
          draw();
        }
      );
    }, 'danger-btn'));
    card.append(actions);
    popoverLayer.replaceChildren(card);
    return;
  }

  if (kind === 'autofill') {
    card.setAttribute('aria-label', t('自动填充与已存账号', 'Autofill & saved accounts'));
    const heading = el('div', null, 'browser-popover-head');
    const closeBtn = tool('close', t('关闭', 'Close'), closePopover, 'icon-btn');
    closeBtn.replaceChildren(icon('close', 14));
    heading.append(icon('key', 15), el('strong', t('账号与自动填充', 'Autofill accounts')), closeBtn);
    card.append(heading);
    const response = currentTarget?.engine === 'embedded'
      ? await browser('getAutofillSuggestions', { target: currentTarget }).catch(() => null)
      : null;
    if (popoverKind !== 'autofill' || !active || seqMark !== popoverSeq) return;
    const primaryAccounts = Array.isArray(response?.accounts) ? response.accounts : (Array.isArray(response) ? response : []);
    const relatedAccounts = Array.isArray(response?.relatedAccounts) ? response.relatedAccounts : [];
    const relatedIds = new Set(relatedAccounts.map(item => item.id));
    const accounts = [...primaryAccounts, ...relatedAccounts];
    const forms = Array.isArray(response?.forms) ? response.forms : [];
    const anchoredFormId = autofillAnchor?.tabId === currentTarget?.tabId && typeof autofillAnchor.formId === 'string'
      ? autofillAnchor.formId
      : '';
    const resolvedForm = (anchoredFormId ? forms.find(item => item?.id === anchoredFormId) : null)
      || forms.find(item => item?.kind === 'account')
      || forms[0]
      || null;
    const formId = resolvedForm?.id || anchoredFormId;
    const formKind = resolvedForm?.kind || 'account';
    const previousOrigin = typeof response?.origin === 'string' ? response.origin : '';
    const documentRevision = typeof response?.documentRevision === 'number'
      ? response.documentRevision
      : (currentTab?.documentRevision ?? 0);

    if (accounts.length) {
      const group = el('div', null, 'browser-popover-list');
      for (const item of accounts) {
        const entry = button('', async () => {
          if (!formId) {
            showError(new Error(t('当前页面未检测到可填充的登录表单。', 'No fillable login form detected on this page.')));
            return;
          }
          closePopover();
          const sendFill = (rev, targetFormId) => browser('fillAutofill', {
            target: currentTarget,
            documentRevision: rev,
            formId: targetFormId,
            reference: { kind: 'account', id: item.id },
            ...(relatedIds.has(item.id) ? { allowRelatedOrigin: true } : {})
          });
          try {
            await sendFill(documentRevision, formId);
          } catch (error) {
            if (isOsAuthCanceledError(error)) return;
            if (isAutofillRetryableChangeError(error) && previousOrigin) {
              try {
                const next = await browser('getAutofillSuggestions', { target: currentTarget });
                const nextOrigin = typeof next?.origin === 'string' ? next.origin : '';
                const retryFormId = nextOrigin === previousOrigin
                  ? resolveAutofillRetryFormId(next?.forms, formId, formKind)
                  : '';
                if (retryFormId && typeof next?.documentRevision === 'number') {
                  await sendFill(next.documentRevision, retryFormId);
                  return;
                }
              } catch (retryError) {
                if (isOsAuthCanceledError(retryError)) return;
                showError(retryError);
                return;
              }
            }
            showError(error);
          }
        }, 'browser-popover-item');
        const label = el('span');
        label.append(el('strong', item.username || item.alias || item.site || t('已存账号', 'Saved account')), el('small', item.origin || item.site || ''));
        entry.append(icon('key', 14), label);
        group.append(entry);
      }
      card.append(group);
    } else {
      card.append(el('p', t('当前站点暂无匹配的已存账号。登录后可在工作台自动保存，或前往账号设置添加。', 'No saved credentials match this site yet.'), 'empty-note'));
    }
    const actions = el('div', null, 'browser-popover-actions');
    actions.append(button(t('管理已存账号与密码…', 'Manage saved passwords…'), async () => {
      closePopover();
      await request('workbench:action', {
        action: { type: 'open-browser-settings', section: 'autofill', ...(currentTarget ? { target: currentTarget } : {}) }
      });
    }, 'secondary-btn'));
    card.append(actions);
    popoverLayer.replaceChildren(card);
    return;
  }

  if (kind === 'more') {
    card.setAttribute('aria-label', t('更多浏览器操作', 'More browser actions'));
    const heading = el('div', null, 'browser-popover-head');
    const closeBtn = tool('close', t('关闭', 'Close'), closePopover, 'icon-btn');
    closeBtn.replaceChildren(icon('close', 14));
    heading.append(icon('more', 15), el('strong', t('浏览器工具', 'Browser tools')), closeBtn);
    card.append(heading);
    const prefs = await browser('getPreferences').catch(() => null);
    if (popoverKind !== 'more' || !active || seqMark !== popoverSeq) return;

    let currentEngine = typeof prefs?.searchEngine === 'string' && SEARCH_ENGINES.some(item => item.id === prefs.searchEngine)
      ? prefs.searchEngine
      : (/^zh/iu.test(locale()) ? 'bing' : 'google');
    const engineSection = el('div', null, 'browser-popover-engines');
    engineSection.append(el('small', t('默认搜索引擎', 'Default search engine'), 'browser-popover-section-label'));
    const engineRow = el('div', null, 'browser-popover-engine-row');
    const engineButtons = [];
    for (const engine of SEARCH_ENGINES) {
      const btn = button(t(engine.zh, engine.en), async () => {
        if (engine.id === currentEngine) return;
        for (const itemBtn of engineButtons) itemBtn.disabled = true;
        try {
          const updated = await browser('setPreferences', { searchEngine: engine.id });
          currentEngine = typeof updated?.searchEngine === 'string' ? updated.searchEngine : engine.id;
          for (const itemBtn of engineButtons) {
            itemBtn.setAttribute('aria-pressed', String(itemBtn.dataset.engine === currentEngine));
          }
        } catch (error) {
          showError(error);
        } finally {
          for (const itemBtn of engineButtons) itemBtn.disabled = false;
        }
      }, 'browser-popover-engine-btn');
      btn.dataset.engine = engine.id;
      btn.setAttribute('aria-pressed', String(engine.id === currentEngine));
      engineButtons.push(btn);
      engineRow.append(btn);
    }
    engineSection.append(engineRow);
    card.append(engineSection);

    const fitRow = el('label', null, 'browser-popover-toggle');
    const fitCopy = el('span');
    fitCopy.append(
      el('strong', t('自动缩宽桌面宽页', 'Auto-fit wide desktop pages')),
      el('small', t('关闭时按 100% 原比例显示', 'Render at 100% scale when off'))
    );
    const fitToggle = el('input');
    fitToggle.type = 'checkbox';
    fitToggle.checked = Boolean(prefs?.autoFitWidth);
    fitToggle.onchange = async () => {
      fitToggle.disabled = true;
      try {
        await browser('setPreferences', { autoFitWidth: fitToggle.checked });
      } catch (error) {
        fitToggle.checked = !fitToggle.checked;
        showError(error);
      } finally {
        fitToggle.disabled = false;
      }
    };
    fitRow.append(fitCopy, fitToggle);
    card.append(fitRow, el('div', null, 'browser-popover-sep'));

    const list = el('div', null, 'browser-popover-list');
    const addAction = (iconName, label, disabled, action) => {
      const btn = button('', async () => {
        closePopover();
        await action();
      }, 'browser-popover-item');
      btn.disabled = Boolean(disabled);
      btn.append(icon(iconName, 14), el('span', label));
      list.append(btn);
    };
    const addDivider = () => list.append(el('div', null, 'browser-popover-sep'));
    if (currentTarget && currentControl && currentControl.phase !== 'ended') {
      const humanOrPaused = currentControl.phase === 'human' || currentControl.phase === 'paused';
      if (humanOrPaused) {
        addAction('play', t('交还控制权', 'Hand back control'), false, async () => {
          state = await browser('controlPage', { target: currentTarget, action: 'resume' });
          draw();
        });
      } else {
        addAction('compass', t('接管控制权', 'Take control'), currentControl.phase === 'pausing', async () => {
          state = await browser('controlPage', { target: currentTarget, action: 'takeover' });
          draw();
        });
        if (currentControl.canPause !== false) {
          addAction('pause', t('暂停此浏览器任务', 'Pause browser task'), currentControl.phase === 'pausing', async () => {
            state = await browser('controlPage', { target: currentTarget, action: 'pause' });
            draw();
          });
        }
      }
      addDivider();
    }
    if (!currentTarget || currentTarget.engine === 'embedded') {
      addAction('folder', t('打开本地文件…', 'Open local file…'), false, async () => {
        const next = await browser('openLocalFile', currentTarget?.tabId ? { tabId: currentTarget.tabId } : {});
        if (next) {
          state = next;
          viewKey = null;
          draw();
        }
      });
    }
    addAction('camera', t('保存网页截图', 'Save page screenshot'), !currentTarget || (currentTarget.engine === 'companion' && ['paused', 'human'].includes(currentControl?.phase ?? '')), async () => {
      if (currentTarget.engine === 'headless' || currentTarget.engine === 'companion') await browser('savePageScreenshot', { target: currentTarget });
      else await browser('saveScreenshot', { tabId: currentTarget.tabId });
    });
    const activeEmbeddedUrl = currentTab?.addressBarUrl || currentTab?.url || '';
    const canExternalAuth = Boolean(
      currentTarget?.engine === 'embedded'
      && currentTarget.tabId
      && /^https?:\/\//iu.test(activeEmbeddedUrl)
      && !externalAuthBusyTabId
      && !(Array.isArray(state?.tabs) && state.tabs.some(item => item?.externalAuth?.phase === 'running'))
    );
    if (currentTarget?.engine === 'embedded') {
      addAction('upRight', t('外部 Chrome 登录并返回', 'Sign in via Chrome & return'), !canExternalAuth, async () => {
        const tabId = currentTarget.tabId;
        if (!tabId || externalAuthBusyTabId) return;
        externalAuthBusyTabId = tabId;
        viewKey = null;
        draw();
        try {
          const result = await browser('externalAuthHandoff', { tabId });
          if (result?.status === 'synced') localError = '';
        } catch (failure) {
          showError(failure);
        } finally {
          if (externalAuthBusyTabId === tabId) externalAuthBusyTabId = null;
          viewKey = null;
          draw();
        }
      });
    }
    const canOpenDevTools = Boolean(
      currentTarget?.engine === 'embedded'
      && currentTarget.tabId
      && currentTab
      && activeEmbeddedUrl
      && activeEmbeddedUrl !== 'about:blank'
    );
    addAction('code', t('开发者工具 (Chrome DevTools)', 'Developer Tools (Chrome DevTools)'), !canOpenDevTools, async () => {
      if (currentTarget?.engine === 'embedded' && currentTarget.tabId) {
        await browser('openDevTools', { tabId: currentTarget.tabId, mode: 'detach' });
      }
    });
    addDivider();
    addAction('history', t('历史记录', 'History'), false, () => openPopover('history'));
    addAction('download', t('下载记录', 'Downloads'), false, () => openPopover('downloads'));
    addAction('expand', t('在工作台完整浏览器中查看', 'Open in full workbench browser'), false, async () => {
      await request('workbench:shortcut', { command: 'surface.browser' });
    });
    addAction('sliders', t('浏览器与登录态设置', 'Browser & session settings'), false, async () => {
      await request('workbench:action', {
        action: { type: 'open-browser-settings', section: 'general', ...(currentTarget ? { target: currentTarget } : {}) }
      });
    });
    addDivider();
    addAction('trash', t('清除浏览数据…', 'Clear browsing data…'), false, () => {
      confirmAction(
        t('清理内置浏览器的 Cookie、缓存与站点登录态？', 'Clear built-in browser cookies, cache, and site logins?'),
        async () => {
          await browser('clearBrowsingData');
          state = await browser('getState');
          viewKey = null;
          draw();
        }
      );
    });
    card.append(list);
    popoverLayer.replaceChildren(card);
  }
}

function toggleBrowserZoom() {
  const root = document.querySelector('#im');
  if (!root) return;
  zoomed = !zoomed;
  if (zoomed) root.dataset.browserZoomed = 'true';
  else delete root.dataset.browserZoomed;
  closePopover();
  viewKey = null;
  draw();
  bounds();
}

function drawTabStrip(candidates, remote, remoteTab, companionTabs, activeCompanion, tab, remoteFirst, companionFirst, control) {
  if (!tabStrip) return;
  tabStrip.hidden = false;

  const scroll = el('div', null, 'browser-tabs-scroll');
  const hasTabs = candidates.length > 0 || Boolean(remoteTab) || companionTabs.length > 0;

  if (!hasTabs) {
    const standbyTab = el('div', null, 'browser-tab active standby-tab');
    standbyTab.setAttribute('role', 'tab');
    standbyTab.setAttribute('aria-selected', 'true');
    standbyTab.append(icon('globe', 13), el('span', t('新标签页', 'New tab'), 'browser-tab-title'));
    scroll.append(standbyTab);
  } else {
    for (const item of candidates) {
      const selected = !remoteFirst && !companionFirst && item.id === tab?.id;
      const chip = el('div', null, 'browser-tab' + (selected ? ' active' : ''));
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', String(selected));
      chip.tabIndex = selected ? 0 : -1;
      chip.dataset.tabId = item.id;
      const labelText = item.title || item.addressBarUrl || item.url || t('新标签页', 'New tab');
      chip.title = labelText;
      const selectAction = async () => {
        closePopover();
        selectedViewKey = viewKeyForEmbedded(item);
        state = await browser('selectTab', { tabId: item.id });
        viewKey = null;
        draw();
      };
      chip.onclick = event => {
        if (event.target.closest('.browser-tab-close')) return;
        void selectAction().catch(showError);
      };
      chip.onkeydown = event => {
        const tabs = [...scroll.querySelectorAll('[role=tab]')];
        const idx = tabs.indexOf(chip);
        if (event.key === 'ArrowRight' && tabs.length > 1) {
          event.preventDefault();
          tabs[(idx + 1) % tabs.length]?.focus();
        } else if (event.key === 'ArrowLeft' && tabs.length > 1) {
          event.preventDefault();
          tabs[(idx - 1 + tabs.length) % tabs.length]?.focus();
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          void selectAction().catch(showError);
        }
      };
      const iconWrap = el('span', null, 'browser-tab-icon-wrap');
      if (item.faviconUrl && /^https?:|^data:image\//iu.test(item.faviconUrl)) {
        const fav = el('img', null, 'browser-tab-favicon');
        fav.src = item.faviconUrl;
        fav.alt = '';
        iconWrap.append(fav);
      } else {
        iconWrap.append(icon('globe', 13));
      }
      if (item.control && !['human', 'ended'].includes(item.control.phase)) {
        const dot = el('span', null, 'browser-tab-ai-dot');
        dot.setAttribute('aria-label', t('AI 正在浏览', 'AI browsing'));
        iconWrap.append(dot);
      }
      chip.append(iconWrap, el('span', labelText, 'browser-tab-title'));
      const closeTabBtn = button('', async () => {
        closePopover();
        freezeFrames.delete(item.id);
        dismissedAuthTabs.delete(item.id);
        if (freezeImgTabId === item.id) {
          hideFreezeBackdrop();
          freezeImg?.removeAttribute('src');
          freezeImgTabId = null;
        }
        state = await browser('close', { tabId: item.id });
        viewKey = null;
        draw();
      }, 'browser-tab-close');
      closeTabBtn.title = t('关闭标签页', 'Close tab');
      closeTabBtn.setAttribute('aria-label', t('关闭标签页 ', 'Close tab ') + labelText);
      closeTabBtn.append(icon('close', 10));
      chip.append(closeTabBtn);
      scroll.append(chip);
    }
    if (remoteTab && remote) {
      const chip = el('div', null, 'browser-tab remote' + (remoteFirst ? ' active' : ''));
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', String(remoteFirst));
      chip.tabIndex = remoteFirst ? 0 : -1;
      chip.onclick = () => {
        closePopover();
        selectedViewKey = viewKeyForHeadless(remote, remoteTab);
        viewKey = null;
        draw();
      };
      chip.append(icon('compass', 13), el('span', remoteTab.title || remoteTab.url || t('受控页面', 'Remote page'), 'browser-tab-title'));
      scroll.append(chip);
    }
    for (const item of companionTabs) {
      const selected = companionFirst
        && activeCompanion?.target.profileId === item.target.profileId
        && activeCompanion?.target.tabId === item.target.tabId;
      const chip = el('div', null, 'browser-tab remote companion' + (selected ? ' active' : ''));
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', String(selected));
      chip.tabIndex = selected ? 0 : -1;
      const prefix = item.browser === 'edge' ? 'Edge · ' : 'Chrome · ';
      const labelText = prefix + (item.title || item.url || t('主力浏览器页', 'Companion tab'));
      chip.title = labelText;
      chip.onclick = () => {
        closePopover();
        selectedViewKey = viewKeyForCompanion(item);
        viewKey = null;
        draw();
      };
      const iconWrap = el('span', null, 'browser-tab-icon-wrap');
      iconWrap.append(icon('compass', 13));
      if (['running', 'waiting'].includes(item.phase)) {
        const dot = el('span', null, 'browser-tab-ai-dot');
        dot.setAttribute('aria-label', t('AI 正在浏览', 'AI browsing'));
        iconWrap.append(dot);
      }
      chip.append(iconWrap, el('span', labelText, 'browser-tab-title'));
      scroll.append(chip);
    }
  }

  const actions = el('div', null, 'browser-tabs-actions');
  if (tab && control && control.phase !== 'ended') {
    const humanOrPaused = control.phase === 'human' || control.phase === 'paused';
    const controlChip = button(
      humanOrPaused ? t('交还控制权', 'Resume AI') : t('接管', 'Take over'),
      async () => {
        closePopover();
        state = await browser('controlPage', {
          target,
          action: humanOrPaused ? 'resume' : 'takeover'
        });
        draw();
      },
      'browser-control-chip'
    );
    controlChip.dataset.phase = control.phase;
    controlChip.disabled = control.phase === 'pausing';
    controlChip.title = humanOrPaused ? t('交还控制权', 'Hand back control') : t('接管控制权', 'Take control');
    controlChip.setAttribute('aria-label', controlChip.title);
    actions.append(controlChip);
  }

  const addBtn = button('', async () => {
    closePopover();
    state = await browser('createTab', { ownerSessionId: contact.sessionId });
    viewKey = null;
    draw();
    urlInput?.focus();
  }, 'icon-btn browser-tab-add');
  addBtn.title = t('新建标签页', 'New tab');
  addBtn.setAttribute('aria-label', addBtn.title);
  addBtn.append(icon('plus', 14));
  actions.append(addBtn);

  const zoomLabel = zoomed ? t('收回工作面板', 'Restore panel') : t('放大为全页', 'Expand to full page');
  const zoomBtn = button('', toggleBrowserZoom, 'icon-btn browser-pane-zoom');
  zoomBtn.title = zoomLabel;
  zoomBtn.setAttribute('aria-label', zoomLabel);
  zoomBtn.setAttribute('aria-pressed', String(zoomed));
  zoomBtn.append(icon(zoomed ? 'panelRestore' : 'expand', 13));
  actions.append(zoomBtn);

  tabStrip.replaceChildren(scroll, actions);
}

function draw() {
  if (!active) return;
  const { candidates, remote, remoteTab, companionTabs, activeCompanion, remoteFirst, companionFirst, tab, control } = ownedBrowserViews();
  const displayUrl = tab?.addressBarUrl ?? tab?.url ?? '';
  const tabSummary = candidates.map(item => `${item.id}:${item.title ?? ''}:${item.loading ? 1 : 0}:${item.faviconUrl ?? ''}:${item.control?.phase ?? ''}`).join('|');
  const companionSummary = companionTabs.map(item => `${item.target.profileId}:${item.target.tabId}:${item.title ?? ''}:${item.documentRevision ?? 0}:${item.phase ?? ''}`).join('|');
  const activeTabIdentity = companionFirst ? `${activeCompanion.target.profileId}:${activeCompanion.target.tabId}` : tab?.id;
  const remoteView = remoteFirst || companionFirst;
  const tabExternalAuth = !remoteView ? tab?.externalAuth : null;
  const restrictedProvider = !remoteView && tab
    ? (tabExternalAuth?.provider ?? restrictedAuthProvider(displayUrl))
    : null;
  const authBannerKey = tab && restrictedProvider
    ? `${tab.id}:${tabExternalAuth ? `${tabExternalAuth.phase}:${tabExternalAuth.updatedAt}` : 'restricted'}`
    : null;
  const showAuthBanner = Boolean(authBannerKey && !dismissedAuthTabs.has(authBannerKey));
  const externalAuthAnyBusy = Boolean(
    externalAuthBusyTabId
    || (Array.isArray(state?.tabs) && state.tabs.some(item => item?.externalAuth?.phase === 'running'))
  );
  const key = JSON.stringify([
    contact.name,
    contact.avatar,
    zoomed,
    activeTabIdentity,
    displayUrl,
    showAuthBanner ? authBannerKey : '',
    externalAuthAnyBusy,
    tabExternalAuth?.phase ?? '',
    tabExternalAuth?.targetHost ?? '',
    tabExternalAuth?.importedCookies ?? '',
    tabExternalAuth?.message ?? '',
    tab?.loading,
    tab?.canGoBack,
    tab?.canGoForward,
    tab?.lastError,
    tabSummary,
    companionSummary,
    remoteFirst ? remote?.connectionId : '',
    companionFirst ? activeCompanion?.phase : '',
    companionFirst ? activeCompanion?.documentRevision : '',
    control?.phase,
    control?.canPause,
    autofillAnchor?.tabId === tab?.id ? autofillAnchor?.at : '',
    locale()
  ]);
  if (key === viewKey) {
    bounds();
    return;
  }
  viewKey = key;
  frameVersion++;
  clearTimeout(frameTimer);
  target = companionFirst ? {
    engine: 'companion',
    profileId: activeCompanion.target.profileId,
    tabId: activeCompanion.target.tabId
  } : remoteFirst ? {
    engine: 'headless',
    sessionId: remote.sessionId,
    connectionId: remote.connectionId,
    tabId: tab.id
  } : tab ? {
    engine: 'embedded',
    tabId: tab.id
  } : null;

  drawTabStrip(candidates, remote, remoteTab, companionTabs, activeCompanion, tab, remoteFirst, companionFirst, control);

  if (backBtn) backBtn.disabled = !tab || remoteView || !tab.canGoBack;
  if (forwardBtn) forwardBtn.disabled = !tab || remoteView || !tab.canGoForward;
  if (reloadBtn) {
    reloadBtn.disabled = !tab || remoteView;
    reloadBtn.title = tab?.loading ? t('停止加载', 'Stop') : t('重新加载', 'Reload');
    reloadBtn.setAttribute('aria-label', reloadBtn.title);
    reloadBtn.replaceChildren(icon(tab?.loading ? 'close' : 'refresh', 13));
  }
  if (siteBtn) {
    const secure = Boolean(tab && /^https:/iu.test(displayUrl));
    siteBtn.dataset.secure = String(secure);
    siteBtn.title = secure ? t('HTTPS 安全连接 · 站点信息与 Cookie', 'Secure HTTPS · Site & cookies') : t('站点信息与 Cookie', 'Site info & cookies');
    siteBtn.setAttribute('aria-label', t('站点信息与 Cookie', 'Site info & cookies'));
    siteBtn.replaceChildren(icon(secure ? 'lock' : 'globe', 13));
  }
  if (autofillBtn) {
    autofillBtn.hidden = !tab || remoteView;
    autofillBtn.dataset.hasAnchor = String(Boolean(tab && autofillAnchor?.tabId === tab.id));
    autofillBtn.title = t('账号与自动填充', 'Autofill & saved accounts');
    autofillBtn.setAttribute('aria-label', autofillBtn.title);
  }
  if (externalBtn) {
    const canOpenExternal = Boolean(target && displayUrl && displayUrl !== 'about:blank');
    externalBtn.disabled = !canOpenExternal;
    externalBtn.title = t('用默认浏览器打开', 'Open in default browser');
    externalBtn.setAttribute('aria-label', externalBtn.title);
  }
  if (historyBtn) {
    historyBtn.title = t('历史记录', 'History');
    historyBtn.setAttribute('aria-label', historyBtn.title);
  }
  updateDownloadIndicator();
  if (moreBtn) {
    moreBtn.title = t('更多', 'More');
    moreBtn.setAttribute('aria-label', moreBtn.title);
  }
  if (urlInput) {
    urlInput.placeholder = t('输入网址或搜索关键词…', 'Search or enter web address…');
    urlInput.setAttribute('aria-label', t('网址', 'Web address'));
    if (document.activeElement !== urlInput) urlInput.value = displayUrl;
  }

  if (progressBar) progressBar.hidden = !tab?.loading;
  if (errorBar) {
    if (tab?.lastError) {
      errorBar.hidden = false;
      errorBar.replaceChildren(
        el('span', tab.lastError, 'browser-error-text'),
        button(t('重试', 'Retry'), async () => {
          if (target?.engine === 'embedded') {
            state = await browser('reload', { tabId: target.tabId });
            draw();
          }
        }, 'browser-error-retry')
      );
    } else {
      errorBar.hidden = true;
      errorBar.replaceChildren();
    }
  }
  if (authHandoffBar) {
    if (showAuthBanner && authBannerKey && tab) {
      authHandoffBar.hidden = false;
      const busyHere = externalAuthBusyTabId === tab.id || tabExternalAuth?.phase === 'running';
      const actions = el('div', null, 'browser-auth-handoff-actions');
      if (tabExternalAuth?.phase !== 'synced') {
        const handoffBtn = button(
          busyHere ? t('等待外部窗口关闭…', 'Waiting for window…') : t('外部 Chrome 登录并返回', 'Sign in via Chrome & return'),
          async () => {
            if (externalAuthAnyBusy) return;
            closePopover();
            externalAuthBusyTabId = tab.id;
            viewKey = null;
            draw();
            try {
              const result = await browser('externalAuthHandoff', { tabId: tab.id });
              if (result?.status === 'synced') {
                localError = '';
              }
            } catch (failure) {
              localError = failure instanceof Error ? failure.message : String(failure);
            } finally {
              if (externalAuthBusyTabId === tab.id) externalAuthBusyTabId = null;
              viewKey = null;
              draw();
            }
          },
          'browser-auth-handoff-btn primary'
        );
        handoffBtn.disabled = externalAuthAnyBusy;
        actions.append(handoffBtn);
      }
      const dismissBtn = button('', () => {
        dismissedAuthTabs.add(authBannerKey);
        viewKey = null;
        draw();
      }, 'icon-btn browser-auth-handoff-close');
      dismissBtn.title = t('收起提示', 'Dismiss');
      dismissBtn.setAttribute('aria-label', dismissBtn.title);
      dismissBtn.append(icon('close', 12));
      actions.append(dismissBtn);
      const targetHost = tabExternalAuth?.targetHost ?? '';
      const bannerCopy = busyHere
        ? (targetHost
          ? t(
            '已打开外部 Chrome 登录窗口（{{host}}）：完成登录后直接关闭该窗口，将自动同步目标站登录态并回到页面…',
            'External Chrome sign-in window opened ({{host}}). Close it after signing in to sync back automatically…',
            { host: targetHost }
          )
          : t(
            '已打开外部 Chrome 登录窗口：完成登录后直接关闭该窗口，将自动同步目标站登录态并回到页面…',
            'External Chrome sign-in window opened. Close it after signing in to sync back automatically…'
          ))
        : tabExternalAuth?.phase === 'synced'
          ? (tabExternalAuth.importedCookies ?? 0) > 0
            ? t(
              '已同步 {{host}} 登录状态（{{count}} 项 Cookie），正在回到页面',
              'Synced {{host}} session ({{count}} cookies).',
              { host: targetHost, count: tabExternalAuth.importedCookies ?? 0 }
            )
            : t(
              '已同步 {{host}} 登录状态，正在回到页面',
              'Synced {{host}} session.',
              { host: targetHost }
            )
          : tabExternalAuth?.phase === 'no_cookies'
            ? t(
              '未检测到 {{host}} 的新登录状态；如需登录请重新在外部 Chrome 完成后关闭窗口',
              'No new sign-in session detected for {{host}}.',
              { host: targetHost }
            )
            : tabExternalAuth?.phase === 'error'
              ? (tabExternalAuth.message || t('外部 Chrome 登录同步失败，请重试', 'External Chrome sign-in failed.'))
              : restrictedProvider === 'Apple'
                ? t(
                  'Apple 限制在内嵌视图直接登录，可一键在外部 Chrome 完成登录并自动同步回此页',
                  'Apple restricts sign-in in embedded views. Sign in via external Chrome and return automatically.'
                )
                : t(
                  'Google 限制在内嵌视图直接登录，可一键在外部 Chrome 完成登录并自动同步回此页',
                  'Google restricts sign-in in embedded views. Sign in via external Chrome and return automatically.'
                );
      authHandoffBar.replaceChildren(
        el('span', bannerCopy, 'browser-auth-handoff-text'),
        actions
      );
    } else {
      authHandoffBar.hidden = true;
      authHandoffBar.replaceChildren();
    }
  }

  if (!tab) {
    stageMode = 'standby';
    freezeImg = undefined;
    freezeImgTabId = null;
    stage.replaceChildren();
    const stand = el('div', null, 'standby'),
      tip = el('p', t(
        '这是{{name}}的浏览器。可在上方输入网址或关键词按回车访问，或让 TA 浏览并随时接管控制权。',
        'This is {{name}}’s browser. Enter a URL or search above and press Enter, or ask them to browse.',
        { name: contact.name }
      ));
    stand.append(tip, avatar(contact.avatar, 72), el('time'), el('small'));
    stage.append(stand);
    clock();
  } else if (companionFirst) {
    stageMode = 'companion';
    freezeImg = undefined;
    freezeImgTabId = null;
    stage.replaceChildren();
    companionFrame(activeCompanion, control);
  } else if (remoteFirst) {
    stageMode = 'headless';
    freezeImg = undefined;
    freezeImgTabId = null;
    stage.replaceChildren();
    headlessFrame(control?.phase === 'human');
  } else {
    if (stageMode !== 'embedded' || !freezeImg || freezeImg.parentElement !== stage) {
      freezeImg = el('img', null, 'browser-freeze-frame');
      freezeImg.alt = '';
      freezeImg.dataset.browserPagePreview = '';
      freezeImg.hidden = true;
      stage.replaceChildren(freezeImg);
      stageMode = 'embedded';
      freezeImgTabId = null;
    }
    if (freezeImgTabId && freezeImgTabId !== tab.id) {
      freezeImg.removeAttribute('src');
      freezeImg.hidden = true;
      freezeImgTabId = null;
      if (!shown || overlayYielded) {
        void captureLiveFreezeFrame(tab.id);
      }
    }
  }
  bounds();
}

function companionFrame(item, control) {
  const version = frameVersion;
  const page = target;
  const wrap = el('div', null, 'companion-stage-wrap');
  const image = el('img', null, 'remote-frame');
  image.hidden = true;
  image.alt = t('主力浏览器标签页快照', 'Companion browser tab snapshot');
  const browserName = item.browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
  const phase = control?.phase ?? item.phase;
  const placeholder = el('div', null, 'companion-stage-placeholder');
  const phaseNote = phase === 'human'
    ? t(
      '已在你的 {{browser}} 窗口接管操作，完成后点上方「交还控制权」继续。',
      'You have control in {{browser}}. Click Resume AI above when finished.',
      { browser: browserName }
    )
    : phase === 'paused'
      ? t(
        '任务已暂停，可直接在 {{browser}} 查看或点上方「交还控制权」继续。',
        'Task paused. Inspect in {{browser}} or click Resume AI above.',
        { browser: browserName }
      )
      : phase === 'running'
        ? t(
          'AI 正在你的 {{browser}} 标签页中执行操作…',
          'AI is operating this tab in {{browser}}…',
          { browser: browserName }
        )
        : t(
          '正在按需获取 {{browser}} 标签页快照…',
          'Capturing snapshot from {{browser}}…',
          { browser: browserName }
        );
  placeholder.append(el('strong', item.title || browserName), el('p', phaseNote));

  const banner = el('div', null, 'companion-stage-banner');
  const statusEl = el('span', browserName + (item.profileName ? ' · ' + item.profileName : '') + ' · ' + phaseNote);
  banner.append(statusEl);

  const canCapture = item.phase === 'waiting' || item.phase === 'ended';
  const fetchSnapshot = async () => {
    if (version !== frameVersion || !active || !shown || !canCapture) return;
    try {
      const value = await browser('getPageFrame', { target: page });
      if (version !== frameVersion || !value?.dataUrl) return;
      image.src = value.dataUrl;
      image.hidden = false;
      placeholder.hidden = true;
      statusEl.textContent = browserName + ' · ' + t('按需快照 ', 'Snapshot ') + new Date(value.capturedAt || Date.now()).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (error) {
      if (version !== frameVersion) return;
      const msg = error instanceof Error ? error.message : String(error ?? '');
      if (!/browser_tab_busy|browser_user_takeover|browser_document_changed/u.test(msg)) {
        statusEl.textContent = browserName + ' · ' + msg;
      }
    }
  };
  if (canCapture) {
    banner.append(button(t('刷新画面', 'Refresh'), fetchSnapshot, 'inline-link-btn'));
    void fetchSnapshot();
  }
  wrap.append(image, placeholder, banner);
  stage.append(wrap);
}

function headlessFrame(human) {
  const image = el('img', null, 'remote-frame'),
    version = frameVersion,
    page = target;
  image.tabIndex = human ? 0 : -1;
  stage.append(image);
  let frame;
  const next = async () => {
    if (version !== frameVersion || !active) return;
    try {
      if (shown) {
        const value = await browser('getPageFrame', { target: page });
        if (version === frameVersion && value) {
          frame = value;
          image.src = value.dataUrl;
        }
      }
    } catch (error) {
      if (version === frameVersion) showError(error);
    }
    if (version === frameVersion) frameTimer = setTimeout(next, 500);
  };
  const input = payload => {
    if (human && frame) {
      void browser('sendPageInput', {
        target: page,
        documentRevision: frame.documentRevision,
        input: payload
      }).catch(showError);
    }
  };
  image.onclick = e => {
    const box = image.getBoundingClientRect(),
      scale = Math.min(box.width / frame?.width, box.height / frame?.height);
    if (!scale) return;
    input({
      type: 'click',
      x: (e.clientX - box.left - (box.width - scale * frame.width) / 2) / scale,
      y: (e.clientY - box.top - (box.height - scale * frame.height) / 2) / scale
    });
  };
  image.onwheel = e => {
    if (human) {
      e.preventDefault();
      input({ type: 'scroll', deltaX: e.deltaX, deltaY: e.deltaY });
    }
  };
  image.onkeydown = e => {
    if (human && e.key !== 'Tab') {
      e.preventDefault();
      input(e.key.length === 1 ? { type: 'text', text: e.key } : { type: 'key', key: e.key });
    }
  };
  void next();
}

function clock() {
  const time = stage?.querySelector('time');
  if (!time) return;
  const now = new Date();
  time.textContent = now.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  time.nextSibling.textContent = now.toLocaleDateString(locale(), { month: 'long', day: 'numeric', weekday: 'long' });
}

export function closeBrowser() {
  frameVersion++;
  clearTimeout(frameTimer);
  if (clockTimer) {
    clearInterval(clockTimer);
    clockTimer = 0;
  }
  if (addressFocusFrame) {
    cancelAnimationFrame(addressFocusFrame);
    addressFocusFrame = 0;
  }
  seq++;
  librarySeq++;
  overlayRevision++;
  overlayPreparePromise = null;
  setPreparingOverlay(false);
  overlayYielded = false;
  restoreToken++;
  popoverSeq++;
  popoverKind = null;
  zoomed = false;
  libraryData = null;
  libraryQuery = '';
  libraryConfirm = false;
  libraryError = '';
  submittingUrl = false;
  const root = document.querySelector('#im');
  if (root) delete root.dataset.browserZoomed;
  active = false;
  bounds();
  observer.disconnect();
  target = null;
  viewKey = null;
  selectedViewKey = null;
  stageMode = null;
  freezeImgTabId = null;
  tabStrip = undefined;
  toolbarWrap = undefined;
  toolbar = undefined;
  bar = undefined;
  urlInput = undefined;
  backBtn = undefined;
  forwardBtn = undefined;
  reloadBtn = undefined;
  siteBtn = undefined;
  autofillBtn = undefined;
  externalBtn = undefined;
  historyBtn = undefined;
  downloadsBtn = undefined;
  moreBtn = undefined;
  progressBar = undefined;
  errorBar = undefined;
  authHandoffBar = undefined;
  popoverLayer = undefined;
  freezeImg = undefined;
  stage = undefined;
}

export async function openSecretaryBrowserUrl(sessionId, url) {
  const nextUrl = typeof url === 'string' ? url.trim() : '';
  await hub('openBrowser', {
    sessionId,
    ...(nextUrl ? { url: nextUrl } : {})
  });
  if (!active) return;
  const mark = ++stateSeq;
  const next = await browser('getState');
  if (!active || mark !== stateSeq) return;
  state = next;
  viewKey = null;
  draw();
}

export function browserVisibility(v) {
  const wasShown = shown;
  shown = v;
  if (wasShown && !v && active && !overlayYielded && target?.engine === 'embedded') {
    void captureLiveFreezeFrame(target.tabId);
  }
  bounds();
}

export function browserEvent(event) {
  if (event?.type === 'state') {
    stateSeq++;
    state = event.value;
    draw();
  } else if (event?.type === 'library') {
    if (active) void refreshLibrary();
  } else if (event?.type === 'autofill-anchor') {
    const anchor = event.value && typeof event.value === 'object' ? event.value : event;
    autofillAnchor = typeof anchor?.tabId === 'string' && anchor.tabId
      ? { ...anchor, at: Date.now() }
      : null;
    if (active) {
      draw();
      if (
        autofillAnchor
        && autofillAnchor.explicit === true
        && target?.engine === 'embedded'
        && target.tabId === autofillAnchor.tabId
      ) {
        void openPopover('autofill', { refresh: true });
      }
    }
  }
}

document.addEventListener('pointerdown', event => {
  if (!active || !popoverKind) return;
  if (popoverLayer?.contains(event.target)) return;
  if (
    siteBtn?.contains(event.target)
    || autofillBtn?.contains(event.target)
    || historyBtn?.contains(event.target)
    || downloadsBtn?.contains(event.target)
    || moreBtn?.contains(event.target)
  ) return;
  closePopover();
});

document.addEventListener('keydown', event => {
  if (active && popoverKind && event.key === 'Escape') {
    event.stopPropagation();
    closePopover();
  }
});

export function browserPanel(side, thread, ids) {
  contact = thread;
  allowed = new Set(ids);
  if (active) {
    draw();
    return;
  }
  active = true;
  if (!clockTimer) clockTimer = setInterval(clock, 30000);
  zoomed = Boolean(document.querySelector('#im')?.dataset.browserZoomed === 'true');
  const stamp = ++seq;

  tabStrip = el('div', null, 'browser-tabs');
  tabStrip.setAttribute('role', 'tablist');
  tabStrip.setAttribute('aria-label', t('浏览器标签页', 'Browser tabs'));

  toolbarWrap = el('div', null, 'browser-toolbar-wrap');
  toolbar = el('div', null, 'browser-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', t('浏览器导航工具栏', 'Browser navigation toolbar'));

  backBtn = tool('back', t('后退', 'Back'), async () => {
    if (target?.engine !== 'embedded') return;
    closePopover();
    state = await browser('back', { tabId: target.tabId });
    draw();
  }, 'icon-btn browser-nav-btn');
  backBtn.replaceChildren(icon('back', 13));

  forwardBtn = tool('forward', t('前进', 'Forward'), async () => {
    if (target?.engine !== 'embedded') return;
    closePopover();
    state = await browser('forward', { tabId: target.tabId });
    draw();
  }, 'icon-btn browser-nav-btn');
  forwardBtn.replaceChildren(icon('forward', 13));

  reloadBtn = tool('refresh', t('重新加载', 'Reload'), async () => {
    if (target?.engine !== 'embedded') return;
    closePopover();
    state = await browser('reload', { tabId: target.tabId });
    draw();
  }, 'icon-btn browser-nav-btn');
  reloadBtn.replaceChildren(icon('refresh', 13));

  const sep = el('span', null, 'browser-toolbar-sep');
  sep.setAttribute('aria-hidden', 'true');

  siteBtn = button('', () => openPopover('site'), 'browser-addr-btn browser-site-btn');
  siteBtn.setAttribute('aria-haspopup', 'dialog');
  siteBtn.setAttribute('aria-expanded', 'false');
  siteBtn.append(icon('globe', 13));

  bar = el('form', null, 'browser-bar');
  bar.dataset.browserAddress = '';
  bar.onmousedown = event => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('input, button, a, [role="button"]')) return;
    if (!urlInput) return;
    event.preventDefault();
    if (!addressFocused) urlInput.focus();
    urlInput.select();
    addressJustFocused = false;
    addressSelectOnMouseUp = false;
  };

  urlInput = el('input', null, 'browser-url');
  urlInput.type = 'text';
  urlInput.spellcheck = false;
  urlInput.autocomplete = 'off';
  urlInput.autocapitalize = 'none';
  urlInput.onfocus = () => {
    addressFocused = true;
    if (!addressSelectOnMouseUp) {
      if (addressFocusFrame) cancelAnimationFrame(addressFocusFrame);
      addressJustFocused = true;
      addressFocusFrame = requestAnimationFrame(() => {
        addressFocusFrame = 0;
        addressJustFocused = false;
      });
    }
    urlInput.select();
  };
  urlInput.onblur = () => {
    addressFocused = false;
    addressSelectOnMouseUp = false;
    addressJustFocused = false;
    urlInput.scrollLeft = 0;
  };
  urlInput.onmousedown = event => {
    if (event.button !== 0) {
      addressSelectOnMouseUp = false;
      return;
    }
    const shouldSelectAll = !addressFocused || addressJustFocused;
    addressJustFocused = false;
    addressSelectOnMouseUp = shouldSelectAll;
  };
  urlInput.onmouseup = event => {
    if (event.button !== 0 || !addressSelectOnMouseUp) return;
    addressSelectOnMouseUp = false;
    const start = urlInput.selectionStart ?? 0;
    const end = urlInput.selectionEnd ?? 0;
    const draggedSubstring = start !== end && !(start === 0 && end === urlInput.value.length);
    if (!draggedSubstring) {
      event.preventDefault();
      urlInput.select();
    }
  };

  autofillBtn = button('', () => openPopover('autofill'), 'browser-addr-btn browser-autofill-btn');
  autofillBtn.setAttribute('aria-haspopup', 'dialog');
  autofillBtn.setAttribute('aria-expanded', 'false');
  autofillBtn.append(icon('key', 13));

  externalBtn = button('', async () => {
    if (!target) return;
    closePopover();
    if (target.engine === 'headless' || target.engine === 'companion') await browser('openPageExternal', { target });
    else await browser('openExternal', { tabId: target.tabId });
  }, 'browser-addr-btn browser-external-btn');
  externalBtn.append(icon('upRight', 13));

  const addressActions = el('span', null, 'browser-address-actions');
  addressActions.append(autofillBtn, externalBtn);

  bar.append(siteBtn, urlInput, addressActions);
  bar.onsubmit = async event => {
    event.preventDefault();
    if (submittingUrl) return;
    const raw = urlInput.value.trim();
    if (!raw) return urlInput.focus();
    closePopover();
    submittingUrl = true;
    urlInput.setAttribute('aria-busy', 'true');
    try {
      await openSecretaryBrowserUrl(contact.sessionId, raw);
      urlInput?.blur();
    } catch (error) {
      showError(error);
    } finally {
      submittingUrl = false;
      urlInput?.removeAttribute('aria-busy');
    }
  };

  historyBtn = button('', () => openPopover('history'), 'icon-btn browser-tool-btn browser-history-btn');
  historyBtn.setAttribute('aria-haspopup', 'dialog');
  historyBtn.setAttribute('aria-expanded', 'false');
  historyBtn.append(icon('history', 14));

  downloadsBtn = button('', () => openPopover('downloads'), 'icon-btn browser-tool-btn browser-downloads-btn');
  downloadsBtn.setAttribute('aria-haspopup', 'dialog');
  downloadsBtn.setAttribute('aria-expanded', 'false');
  downloadsBtn.append(icon('download', 14));

  moreBtn = button('', () => openPopover('more'), 'icon-btn browser-tool-btn browser-more-btn');
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.append(icon('more', 15));

  toolbar.append(backBtn, forwardBtn, reloadBtn, sep, bar, historyBtn, downloadsBtn, moreBtn);

  progressBar = el('div', null, 'browser-progress');
  progressBar.hidden = true;
  errorBar = el('div', null, 'browser-error');
  errorBar.setAttribute('role', 'status');
  errorBar.hidden = true;
  authHandoffBar = el('div', null, 'browser-auth-handoff');
  authHandoffBar.setAttribute('role', 'status');
  authHandoffBar.hidden = true;

  popoverLayer = el('div', null, 'browser-popover-layer');
  popoverLayer.hidden = true;
  toolbarWrap.append(toolbar, popoverLayer);

  stage = el('div', null, 'viewport');
  side.replaceChildren(tabStrip, toolbarWrap, progressBar, errorBar, authHandoffBar, stage);
  observer.observe(stage);
  draw();
  const mark = ++stateSeq;
  void browser('getState').then(next => {
    if (stamp === seq && mark === stateSeq) {
      state = next;
      draw();
    }
  }).catch(showError);
  void refreshLibrary();
  if (wantsLocalOverlay()) scheduleOverlaySync();
}

new MutationObserver(() => {
  if (!active && !overlaySent && !overlayYielded && !popoverKind) return;
  if (isDialogOpen() && popoverKind) clearPopoverDom();
  if (active && (isDialogOpen() || isMenuOpen()) && !overlayYielded) {
    void ensureOverlayYielded();
  } else {
    scheduleOverlaySync();
  }
}).observe(document.querySelector('#editor'), {
  attributes: true,
  attributeFilter: ['open']
});

const menuEl = document.querySelector('#menu');
if (menuEl) {
  new MutationObserver(() => {
    if (!active && !overlaySent && !overlayYielded) return;
    if (active && isMenuOpen() && !overlayYielded) {
      void ensureOverlayYielded();
    } else {
      scheduleOverlaySync();
    }
  }).observe(menuEl, {
    attributes: true,
    attributeFilter: ['hidden']
  });
}
