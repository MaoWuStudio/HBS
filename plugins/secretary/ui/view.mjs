// SPDX-License-Identifier: MPL-2.0
import { loadPluginUi } from '@hongbaoshu/frontend-api/plugin';

let hostUi;
export function supportsUiService(name) {
  return hostUi?.version === 1 && hostUi.services.includes(name);
}
// Tie late module loads to the owning form, including settings pages parked on the back stack.
export function attachUi(name, registerCleanup, attach) {
  if (hostUi?.version !== 1 || !hostUi.modules.includes(name)) return false;
  let disposed = false, detach;
  registerCleanup(() => { disposed = true; detach?.(); });
  void loadPluginUi(hostUi, name, url => import(url)).then(api => {
    if (!disposed) detach = attach(api);
  }).catch(error => { if (!disposed) showError(error); });
  return true;
}
export const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
let language = 'zh-CN';
let hostLanguageMessages = null;
const loadedLocaleTables = new Map();
const inflightLocaleLoads = new Map();
let mediaPreviewCap = null;
let fileLeasesCap = null;
let browserCap = null;
let connectionsCap = null;
function resolveSecretaryLocale(raw) {
  const normalized = String(raw || '').trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return 'zh-CN';
  if (normalized === 'zh-tw' || normalized === 'zh-hk' || normalized === 'zh-mo' || normalized.startsWith('zh-hant')) return 'zh-TW';
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh-CN';
  if (normalized === 'ja' || normalized.startsWith('ja-')) return 'ja-JP';
  if (normalized === 'ko' || normalized.startsWith('ko-')) return 'ko-KR';
  if (normalized === 'fr' || normalized.startsWith('fr-')) return 'fr-FR';
  if (normalized === 'de' || normalized.startsWith('de-')) return 'de-DE';
  if (normalized === 'es' || normalized.startsWith('es-')) return 'es-ES';
  if (normalized === 'ru' || normalized.startsWith('ru-')) return 'ru-RU';
  if (normalized === 'pt' || normalized.startsWith('pt-')) return 'pt-BR';
  if (normalized === 'it' || normalized.startsWith('it-')) return 'it-IT';
  return 'en-US';
}
function parseStringMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}
function ensureSecretaryLocaleLoaded(rawLang) {
  const resolved = resolveSecretaryLocale(rawLang);
  if (resolved === 'zh-CN' || resolved === 'en-US' || loadedLocaleTables.has(resolved)) return;
  if (inflightLocaleLoads.has(resolved)) return;
  const baseUri = document.baseURI || globalThis.location?.href || '';
  if (!baseUri.startsWith('hbs-extension:') || typeof globalThis.fetch !== 'function') return;
  const task = globalThis.fetch(new URL(`i18n/${resolved}.json`, baseUri).toString())
    .then(res => (res.ok ? res.json() : null))
    .then(json => {
      const table = parseStringMap(json);
      if (table) {
        loadedLocaleTables.set(resolved, table);
        if (resolveSecretaryLocale(language) === resolved) {
          window.dispatchEvent(new CustomEvent('secretary-host', {
            detail: { channel: 'hbs:ui-environment', language }
          }));
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      inflightLocaleLoads.delete(resolved);
    });
  inflightLocaleLoads.set(resolved, task);
}
export const locale = () => language;
export const mediaPreviewAccess = () => mediaPreviewCap;
export const fileLeasesAccess = () => fileLeasesCap;
export const browserAccess = () => browserCap;
export const connectionsAccess = () => connectionsCap;
export const t = (zh, en, params) => {
  let template;
  if (hostLanguageMessages && Object.prototype.hasOwnProperty.call(hostLanguageMessages, zh)) {
    template = hostLanguageMessages[zh];
  } else {
    const resolved = resolveSecretaryLocale(language);
    if (resolved === 'zh-CN') template = zh;
    else if (resolved === 'en-US') template = en;
    else {
      const table = loadedLocaleTables.get(resolved);
      template = table && Object.prototype.hasOwnProperty.call(table, zh)
        ? table[zh]
        : (resolved === 'zh-TW' ? zh : en);
    }
  }
  if (!params) return template;
  return Object.entries(params).reduce(
    (text, [key, value]) => text.replaceAll(`{{${key}}}`, () => String(value)),
    template,
  );
};
const pending = new Map();
let sequence = 0;
// Opaque plugin frames may lack secure-context randomUUID, but expose Web Crypto random bytes.
export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
export function request(type, options) {
  const requestId = String(++sequence);
  return new Promise((resolve, reject) => {
    pending.set(requestId, {
      resolve,
      reject
    });
    parent.postMessage({
      channel: 'hbs:app',
      requestId,
      type,
      ...options
    }, '*');
  });
}
export const hub = (method, input) => request('assistant-hub:request', {
  request: {
    method,
    input
  }
});
export const navigate = (target, options) => request('assistant-hub:navigate', {
  target,
  ...options
});
export const browser = (method, input = {}) => request('browser:request', {
  request: {
    method,
    input
  }
});
window.addEventListener('message', event => {
  if (event.source !== parent || !event.data) return;
  const data = event.data;
  if (data.channel === 'hbs:app-result') {
    const task = pending.get(data.requestId);
    if (!task) return;
    pending.delete(data.requestId);
    if (data.result.ok) task.resolve(data.result.value);else task.reject(new Error(data.result.error.message));
  } else {
    if (data.channel === 'hbs:app-ready') {
      hostUi = data.ui;
      mediaPreviewCap = data.capabilities?.mediaPreviewV1 ?? null;
      fileLeasesCap = data.capabilities?.fileLeasesV1 ?? null;
      browserCap = data.capabilities?.browserV1 ?? null;
      connectionsCap = data.capabilities?.connectionsV1 ?? null;
    }
    if (data.channel === 'hbs:ui-environment') {
      language = data.language || 'zh-CN';
      hostLanguageMessages = parseStringMap(data.languageMessages);
      document.documentElement.lang = language;
      if (data.theme) document.documentElement.dataset.theme = data.theme;
      if (data.tokens) {
        for (const [key, value] of Object.entries(data.tokens)) document.documentElement.style.setProperty(key, value);
      }
      ensureSecretaryLocaleLoaded(language);
    }
    window.dispatchEvent(new CustomEvent('secretary-host', {
      detail: data
    }));
  }
});
let statusTimer;
export function clearStatus() {
  clearTimeout(statusTimer);
  statusTimer = undefined;
  const node = document.querySelector('#status');
  if (!node) return;
  node.replaceChildren();
  delete node.dataset.tone;
}
function renderToast(text, tone, durationMs) {
  const node = document.querySelector('#status');
  if (!node) return;
  clearTimeout(statusTimer);
  node.dataset.tone = tone;
  const closeBtn = el('button', null, 'icon-btn status-close');
  closeBtn.type = 'button';
  closeBtn.title = t('关闭提示', 'Dismiss');
  closeBtn.setAttribute('aria-label', closeBtn.title);
  closeBtn.append(icon('close', 13));
  closeBtn.onclick = event => {
    event.stopPropagation();
    clearStatus();
  };
  node.replaceChildren(el('span', text, 'status-text'), closeBtn);
  statusTimer = setTimeout(clearStatus, durationMs);
}
export function showNotice(message, durationMs = 2600) {
  const text = typeof message === 'string' ? message.trim() : String(message ?? '').trim();
  if (!text) return;
  renderToast(text, 'info', durationMs);
}
export function showError(error) {
  const text = (typeof error === 'string' ? error : error?.message) || String(error ?? '');
  if (!text.trim()) return;
  renderToast(text, 'error', 4500);
  const modal = document.querySelector('dialog[open]');
  if (modal) {
    const notice = modal.querySelector('.notice') ?? el('p', null, 'notice');
    notice.textContent = text;
    if (!notice.parentNode) modal.append(notice);
  }
}
export function button(label, action, cls) {
  const node = el('button', label, cls);
  node.type = 'button';
  node.onclick = async () => {
    try {
      await action();
    } catch (error) {
      showError(error);
    }
  };
  return node;
}
const paths = {
  map:'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2V6z M9 4v14 M15 6v14',
  smartphone:'M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M12 18h.01',
  tablet:'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M12 18h.01',
  navigation:'m3 11 19-8-8 19-2-8-9-3z',
  radar:'M12 12m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0 M16.2 7.8a6 6 0 0 1 0 8.4 M7.8 16.2a6 6 0 0 1 0-8.4 M19.1 4.9a10 10 0 0 1 0 14.2 M4.9 19.1a10 10 0 0 1 0-14.2',
  eye:'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  at:'M16 12a4 4 0 1 1-4-4a4 4 0 0 1 4 4v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-4.5 7.8',
  palette:'M12 3a9 9 0 1 0 0 18h1.2a2.3 2.3 0 0 0 1.6-3.9 2.2 2.2 0 0 1 1.6-3.7H18a3 3 0 0 0 3-3A7.5 7.5 0 0 0 12 3z M7.5 11.5h.01 M10 7.5h.01 M14.5 7.5h.01',
  idCard:'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z M9 10a2 2 0 1 0 0 .01 M6.5 15.5a3.5 3.5 0 0 1 5 0 M14 10h4 M14 14h3',
  terminal:'M4 17l6-6-6-6 M12 19h8',
  edit:'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  sun:'M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0 M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4',
  moon:'M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z',
  cube:'m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3z M12 12l8-4.5 M12 12v9 M12 12 4 7.5',
  trash:'M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14',
  calendar:'M3 6h18v15H3z M3 10h18 M7 3v5 M17 3v5',
  repeat:'m16 2 4 4-4 4 M4 12V9a3 3 0 0 1 3-3h13 M8 22l-4-4 4-4 M20 12v3a3 3 0 0 1-3 3H4',
  bookmark:'M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z',
  barChart:'M4 20V10 M10 20V4 M16 20v-8 M22 20H2',
  mapPin:'M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0z M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  history:'M3 4v5h5 M3.5 9a9 9 0 1 1 .6 8 M12 7v6l3 2',
  refresh:'M20 4v6h-6 M4 20v-6h6 M4.5 8a8 8 0 0 1 14-2l1.5 4 M4 14l1.5 4a8 8 0 0 0 14-2',
  restoreModel:'M3 4v6h6 M3.3 10A9 9 0 1 1 5 18',
  lock:'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3',
  people:'M14 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M3 20a8 8 0 0 1 16 0 M17 5a3 3 0 0 1 0 6 M18 14q4 1 4 6',
  locate:'M12 2v3m0 14v3M2 12h3m14 0h3 M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M13 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  reply:'m9 5-6 6 6 6 M4 11h9a7 7 0 0 1 7 7',
  person:'M15 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M4 21v-2a8 8 0 0 1 16 0v2',
  heart:'M20.5 5.5c-2.4-2.4-6.2-1.7-8.5 1-2.3-2.7-6.1-3.4-8.5-1C-.5 10 4 14.6 12 21c8-6.4 12.5-11 8.5-15.5z',
  smile:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M8 14q4 5 8 0 M9 9h.01 M15 9h.01',
  play:'m7 4 13 8-13 8z', pause:'M8 5v14 M16 5v14',
  search: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  plus: 'M12 5v14 M5 12h14',
  close: 'M6 6l12 12 M18 6L6 18',
  phone: 'M5 3h4l2 5-3 2a15 15 0 0 0 6 6l2-3 5 2v4q0 2-2 2C10 21 3 14 3 5q0-2 2-2Z',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20 M12 2c-6 5-6 15 0 20 6-5 6-15 0-20Z',
  compass: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M16 8l-2.5 5.5L8 16l2.5-5.5Z',
  back: 'M20 12H4 M10 6l-6 6 6 6',
  volume:'m3 9 4 0 5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14',
  muted:'m3 9 4 0 5-4v14l-5-4H3z M16 9l5 6m0-6-5 6',
  waveform: 'M3 10v4 M7 6v12 M12 3v18 M17 7v10 M21 10v4',
  text: 'M4 5h16 M4 10h12 M4 15h16 M4 20h9',
  right: 'M3 4h18v16H3z M15 4v16',
  more: 'M4 12h.2 M12 12h.2 M20 12h.2',
  sliders: 'M3 7h6m4 0h8 M3 17h10m4 0h4 M9 4v6 M17 14v6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
  circle: 'M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0',
  desktop: 'M3 4h18v13H3z M8 21h8 M12 17v4',
  down: 'M6 9l6 6 6-6',
  chevron: 'M9 5l7 7-7 7',
  pin: 'M8 3h8l-1 6 4 4v1H5v-1l4-4Z M12 14v7',
  attach: 'm8 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9 M7 14l8-8',
  bell: 'M4 17h16l-2-3V9a6 6 0 0 0-12 0v5Z M10 20q2 3 4 0',
  book: 'M3 4q5-1 9 2 4-3 9-2v15q-5-1-9 2-4-3-9-2Z M12 6v15',
  mic: 'M9 6a3 3 0 1 1 6 0v6a3 3 0 1 1-6 0Z M5 11a7 7 0 0 0 14 0 M12 18v4 M8 22h8',
  send: 'M12 19V5 M5 12l7-7 7 7',
  stop: 'M6 6h12v12H6z',
  spark: 'm12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2Z',
  file: 'M5 2h9l5 5v15H5z M14 2v6h5',
  image: 'M3 4h18v16H3z M3 17l5-5 4 4 3-3 6 6 M8 8h.1',
  layers: 'm3 8 9-5 9 5-9 5Z M3 12l9 5 9-5 M3 16l9 5 9-5',
  mail: 'M3 5h18v14H3z M3 7l9 6 9-6',
  branch: 'M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M18 9a9 9 0 0 1-9 9',
  chat: 'M21 12a8 8 0 0 1-8 8H8l-5 2 1-6a8 8 0 1 1 17-4Z',
  check: 'm4 12 5 5L20 6',
  brush: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z M15 5l4 4',
  crop: 'M6 2v14a2 2 0 0 0 2 2h14 M18 22V8a2 2 0 0 0-2-2H2',
  video: 'M3 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M17 10l4-2.5v9L17 14',
  music: 'M9 18V5l12-2v13 M6 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M18 16m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  copy: 'M9 9h11v11H9z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  code: 'm8 9-4 3 4 3 M16 9l4 3-4 3 M13 6l-2 12',
  archive: 'M3 4h18v4H3z M5 8v12h14V8 M10 12h4',
  table: 'M3 5h18v14H3z M3 10h18 M9 5v14 M15 5v14',
  expand: 'M15 3h6v6 M9 21H3v-6 M21 3l-7 7 M3 21l7-7',
  forward: 'M4 12h16 M14 6l6 6-6 6',
  shield: 'M12 3l7 3v6c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3z',
  external: 'M14 3h7v7 M10 14L21 3 M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5',
  upRight: 'M7 17L17 7 M7 7h10v10',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  folder: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z',
  panelRestore: 'M4 4v16 M9 12h11 M15 7l5 5-5 5',
  panelCollapse: 'M3 4h18v16H3z M15 4v16 M9.5 9.5L12 12l-2.5 2.5',
  camera: 'M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z M12 13m-3.5 0a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0',
  key: 'M15.5 7.5a4.5 4.5 0 1 0-4.3 5.8L3 21v-3h3v-3h3l2.2-2.2a4.5 4.5 0 0 0 4.3-5.3z M16.5 6.5h.01',
  bellOff: 'M13.73 21a2 2 0 0 1-3.46 0 M18.63 13A17.89 17.89 0 0 1 18 8 M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14 M18 8a6 6 0 0 0-9.33-5 M2 2l20 20',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 16v-4 M12 8h.01',
  alertTriangle: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 17h.01'
};
const iconTemplates = new Map();
export function icon(name, size = 18) {
  const key = name + ':' + size;
  let template = iconTemplates.get(key);
  if (!template) {
    template = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [k, v] of Object.entries({
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.75',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true'
    })) template.setAttribute(k, v);
    const p = document.createElementNS(template.namespaceURI, 'path');
    p.setAttribute('d', paths[name]);
    template.append(p);
    iconTemplates.set(key, template);
  }
  return template.cloneNode(true);
}
export function tool(name, label, action, cls = 'icon-btn') {
  const node = button('', action, cls);
  node.title = label;
  node.setAttribute('aria-label', label);
  node.append(icon(name));
  return node;
}
export const presets = ['frog', 'pink', 'blue', 'star', 'bot', 'mint', 'ember', 'bean', 'luna', 'sage', 'peach', 'ink', 'sun'];
export function avatar(value, size = 40) {
  const img = el('img', null, 'portrait');
  const preset = typeof value === 'string' && presets.includes(value.slice(7)) && value.startsWith('preset:') ? value.slice(7) : 'frog';
  img.src = /^data:image\/(?:png|jpeg|webp);base64,/u.test(value) ? value : 'avatars/' + preset + '.svg';
  img.width = size;
  img.height = size;
  img.alt = '';
  return img;
}
export function voiceWidth(durationMs) {
  return Math.min(244, 104 + Math.round((durationMs || 0) / 1000) * 2) + 'px';
}
export function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
export async function cropAvatar(source) {
  const img = new Image();
  img.src = source;
  await img.decode();
  const side = Math.min(img.naturalWidth, img.naturalHeight),
    canvas = document.createElement('canvas');
  canvas.width = canvas.height = 384;
  canvas.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 384, 384);
  return canvas.toDataURL('image/png');
}
