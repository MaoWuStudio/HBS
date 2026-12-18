// SPDX-License-Identifier: MPL-2.0
import { browser, browserAccess, button, el, icon, t } from './view.mjs';

const pageKey = target => JSON.stringify([target.engine, target.profileId, target.sessionId, target.connectionId, target.tabId]);
function label(item) {
  if (item.failure) return t('浏览器操作失败', 'Browser action failed');
  switch (item.phase) {
    case 'waiting': return t('等待下一步', 'Waiting');
    case 'pausing': return t('正在暂停', 'Pausing');
    case 'paused': return t('浏览器已暂停', 'Browser paused');
    case 'human': return t('你已接管浏览器', 'You have control');
    case 'ended': return item.title || t('浏览器活动已结束', 'Browser activity ended');
    case 'expired': return t('页面已失效', 'Page unavailable');
  }
  switch (item.action?.replace(/^.*browser_/u, '')) {
    case 'open': case 'navigate': case 'reload': return t('正在打开网页', 'Opening page');
    case 'click': case 'double_click': return t('正在点击页面元素', 'Clicking on the page');
    case 'inspect': case 'observe': case 'snapshot': return t('正在查看页面', 'Inspecting page');
    case 'type': case 'fill': case 'fill_form': return t('正在填写内容', 'Entering text');
    case 'scroll': return t('正在滚动页面', 'Scrolling');
    case 'take_screenshot': case 'screenshot': return t('正在截取画面', 'Taking screenshot');
    default: return t('正在使用浏览器', 'Using browser');
  }
}

function thumbnail(image) {
  if (!image.naturalWidth || !image.naturalHeight) return;
  const canvas = document.createElement('canvas');
  const scale = Math.min(160 / image.naturalWidth, 96 / image.naturalHeight);
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.src = canvas.toDataURL('image/webp');
}

function createActivity(flow, selectPage) {
  const card = el('section',null,'im-activity');
  const head = el('div',null,'im-activity-head');
  const title = el('strong'), subtitle = el('small'), info = el('span');
  const open = button('', () => act('open'), 'im-activity-open');
  const toolbar = el('div',null,'im-activity-actions');
  const picture = button('', () => act('open'), 'im-activity-picture');
  const image = el('img');
  image.alt = '';
  image.draggable = false;
  const error = el('small',null,'im-activity-error');
  error.setAttribute('role','status');
  const symbol = icon('globe',17);
  info.append(title,subtitle);
  open.append(symbol,info);
  head.append(open,toolbar);
  card.append(head,picture,error);
  let item, timer, pending, reading = false, visible = false, disposed = false;
  let generation = 0;
  const observer = new IntersectionObserver(entries => {
    visible = entries.at(-1)?.isIntersecting === true;
    syncFrame();
  }, { root:flow });
  observer.observe(card);
  document.addEventListener('visibilitychange',syncFrame);

  function follow(update) {
    const stuck = flow.scrollHeight - flow.scrollTop - flow.clientHeight < 64;
    update();
    if (stuck) flow.scrollTop = flow.scrollHeight;
  }
  function showImage() {
    const compact = item.phase==='ended' && !item.failure;
    const hasFrame = image.hasAttribute('src');
    if (hasFrame && compact) {
      if (image.parentNode !== open) { thumbnail(image); open.prepend(image); }
    } else if (hasFrame && image.parentNode !== picture) picture.append(image);
    symbol.toggleAttribute('hidden',hasFrame && compact);
    picture.hidden = compact || !hasFrame;
    card.dataset.floating = String(!picture.hidden && item.phase==='running' && !item.failure);
  }
  function syncFrame() {
    clearTimeout(timer);
    if (disposed || reading || !visible || document.hidden || !item?.canPreview || item.failure) return;
    const stamp = generation;
    reading = true;
    // Only the dedicated, owner-checked preview path can borrow a browser observation.
    // Never fall back to getPageFrame, which would start a separate companion operation.
    void browser('getActivityFrame',{id:item.id}).then(frame => {
      if (disposed || stamp!==generation || !visible || !frame || pageKey(frame.target)!==pageKey(item.target)
        || !/^data:image\/(?:png|jpeg|webp);base64,/u.test(frame.dataUrl)) return;
      follow(() => { image.src=frame.dataUrl; showImage(); });
    }).catch(() => {
      if (!disposed && stamp===generation) expire();
    }).finally(() => {
      reading=false;
      if (!disposed && visible && item?.canPreview && !item.failure) timer=setTimeout(syncFrame,500);
    });
  }
  async function act(action) {
    if (disposed || pending || browserAccess()!=='read-write' || item.phase==='expired') return;
    const stamp = generation;
    const target = item.target;
    pending = action;
    paintControls();
    try {
      const state = await browser('controlActivity',{id:item.id,action});
      if (disposed) return;
      const next = state?.activityPreviews?.find(entry => pageKey(entry.target)===pageKey(target) && entry.sessionId===item.sessionId);
      if (stamp===generation) {
        if (!next) return expire();
        update(next);
      }
      if ((action==='open' || action==='takeover') && next?.id===item.id) selectPage(target,state);
    } catch {
      if (!disposed && generation===stamp) expire();
    } finally {
      pending = undefined;
      if (!disposed) paintControls();
    }
  }
  function paintControls() {
    const writable = item.phase!=='expired' && browserAccess()==='read-write';
    open.disabled = picture.disabled = !writable || Boolean(pending);
    toolbar.replaceChildren();
    if (!item.canControl || !writable || item.failure) return;
    const add = (key,text) => {
      const expected = item.id;
      const control = button(text, () => item.id===expected && act(key));
      control.dataset.action = key;
      control.disabled = Boolean(pending);
      toolbar.append(control);
    };
    if (item.phase==='paused' || item.phase==='human') add('resume',t('继续','Resume'));
    else {
      add('pause',t('暂停','Pause'));
      add('takeover',t('接管','Take over'));
    }
  }
  function update(next) {
    if (disposed) return;
    if (item?.id!==next.id) generation++;
    if (!next.documentKey || item?.documentKey!==next.documentKey) {
      image.removeAttribute('src');
      image.remove();
    }
    item = next;
    follow(() => {
      card.dataset.phase = item.failure ? 'failed' : item.phase;
      title.textContent = label(item);
      const engine = item.target.engine==='embedded' ? t('内置浏览器','Built-in browser')
        : item.target.engine==='headless' ? t('无头浏览器','Headless browser') : t('浏览器伴侣','Browser companion');
      subtitle.textContent = [engine,item.phase==='ended' ? t('已结束','Ended') : item.title].filter(Boolean).join(' · ');
      picture.setAttribute('aria-label',t('打开浏览器页面','Open browser page'));
      error.hidden = !item.failure;
      error.textContent = item.failure==='browser_action_failed' ? t('页面操作未完成','Page action did not complete') : item.failure || '';
      showImage();
      paintControls();
    });
    syncFrame();
  }
  function expire() {
    if (item?.phase!=='expired') update({target:item.target,phase:'expired',sessionId:item.sessionId});
  }
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange',syncFrame);
    observer.disconnect();
    card.remove();
  }
  return {card,update,expire,dispose};
}

export function browserActivities(flow, redraw, selectPage) {
  const cards = new Map();
  let contact, access, revision = 0, lastState;
  function reset() {
    revision++;
    for (const item of cards.values()) item.dispose();
    cards.clear();
    contact = undefined;
    access = undefined;
    lastState = undefined;
  }
  function update(state) {
    if (!contact) return;
    revision++;
    lastState = state;
    const active = new Set();
    let added = false;
    for (const entry of state?.enabled ? state.activityPreviews ?? [] : []) {
      if (entry.sessionId!==contact) continue;
      const key = pageKey(entry.target);
      active.add(key);
      if (!cards.has(key)) {
        // Do not turn a previous turn's ended controller into a new live card.
        if (entry.phase==='ended') continue;
        const view = createActivity(flow,selectPage);
        view.anchor = [...flow.querySelectorAll('article[data-message]')].at(-1)?.dataset.message;
        cards.set(key,view);
        added = true;
      }
      const view = cards.get(key);
      const signature = JSON.stringify([entry,document.documentElement.lang,browserAccess()]);
      if (signature!==view.signature) {
        view.signature = signature;
        view.update(entry);
      }
    }
    for (const [key,view] of cards) if (!active.has(key)) { view.signature = ''; view.expire(); }
    if (added) redraw();
  }
  function bind(thread, enabled) {
    const id = enabled && !thread?.archived && browserAccess() ? thread?.sessionId : undefined;
    if (id===contact) {
      if (id && access!==browserAccess()) {
        access = browserAccess();
        if (lastState) update(lastState);
      }
      return;
    }
    reset();
    if (!id) return;
    contact = id;
    access = browserAccess();
    const stamp = revision;
    void browser('getState').then(state => { if (stamp===revision) update(state); }).catch(() => {});
  }
  function insert(parts) {
    for (const view of cards.values()) {
      const start = view.anchor ? parts.findIndex(item => item.dataset.message===view.anchor) : -1;
      parts.splice(start<0 ? parts.length : start+1,0,view.card);
    }
  }
  window.addEventListener('pagehide',reset);
  return {bind,update,insert,reset,translate:()=>{ if (lastState) update(lastState); }};
}
