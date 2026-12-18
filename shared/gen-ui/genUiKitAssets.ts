// SPDX-License-Identifier: MPL-2.0
import { GEN_UI_RUNTIME_SDK } from './runtimeSdk'
export const GEN_UI_KIT_CSS_PATH = '/__hbs_kit__/ui-kit.css' as const
export const GEN_UI_KIT_JS_PATH = '/__hbs_kit__/ui-kit.js' as const

export const GEN_UI_KIT_CSS = /* css */ `
:root {
  --surface-1: #FFFFFF;
  --surface-2: #F6F5F2;
  --surface-3: #ECEAE4;
  --text-primary: #211F1C;
  --text-secondary: #5F5B53;
  --text-tertiary: #8C877E;
  --border-subtle: rgba(33, 31, 28, 0.10);
  --border-strong: rgba(33, 31, 28, 0.22);
  --accent: #B0542F;
  --accent-contrast: #FFFFFF;
  --selected: rgba(176, 84, 47, 0.10);
  --danger: #DC2626;
  --success: #15803D;
  --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
  --hbs-font-scale: 1;
  --viz-series-1: #B0542F;
  --viz-series-2: #0D9488;
  --viz-series-3: #D97706;
  --viz-series-4: #7C3AED;
  --viz-series-5: #E11D48;
  --viz-series-6: #4B5563;
  --hbs-focus-ring: #2563EB;
  color-scheme: light;
}

:root[data-hbs-theme="dark"] {
  --surface-1: #1F1F1F;
  --surface-2: #282828;
  --surface-3: #333333;
  --text-primary: #ECECEC;
  --text-secondary: #B4B4B4;
  --text-tertiary: #808080;
  --border-subtle: rgba(255, 255, 255, 0.10);
  --border-strong: rgba(255, 255, 255, 0.22);
  --accent: #D97A4E;
  --accent-contrast: #141414;
  --selected: rgba(217, 122, 78, 0.16);
  --danger: #F87171;
  --success: #4ADE80;
  --viz-series-1: #D97A4E;
  --viz-series-2: #2DD4BF;
  --viz-series-3: #FBBF24;
  --viz-series-4: #A78BFA;
  --viz-series-5: #FB7185;
  --viz-series-6: #9CA3AF;
  --hbs-focus-ring: #60A5FA;
  color-scheme: dark;
}

:root[data-hbs-theme="paper"] {
  --surface-1: #FBF8F1;
  --surface-2: #F3EFE4;
  --surface-3: #E8E2D3;
  --text-primary: #252521;
  --text-secondary: #5C5A52;
  --text-tertiary: #878479;
  --border-subtle: rgba(37, 37, 33, 0.11);
  --border-strong: rgba(37, 37, 33, 0.24);
  --accent: #C8703F;
  --accent-contrast: #FFF9F2;
  --selected: rgba(200, 112, 63, 0.12);
  --viz-series-1: #C8703F;
  --viz-series-2: #0F766E;
  --viz-series-3: #B45309;
  --viz-series-4: #6D28D9;
  --viz-series-5: #BE123C;
  --viz-series-6: #57534E;
  color-scheme: light;
}

:root[data-hbs-theme="eink"] {
  --surface-1: #EAEBE6;
  --surface-2: #DFE1DA;
  --surface-3: #D2D5CC;
  --text-primary: #141513;
  --text-secondary: #333530;
  --text-tertiary: #565952;
  --border-subtle: #767A71;
  --border-strong: #1E1F1C;
  --accent: #1E1F1C;
  --accent-contrast: #EAEBE6;
  --selected: rgba(30, 31, 28, 0.12);
  --viz-series-1: #141513;
  --viz-series-2: #3B3D38;
  --viz-series-3: #5C5F58;
  --viz-series-4: #262824;
  --viz-series-5: #4A4D46;
  --viz-series-6: #6E7269;
  --hbs-focus-ring: #1E1F1C;
  color-scheme: light;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  height: auto;
  min-height: 0;
  background: var(--surface-1);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: calc(13px * var(--hbs-font-scale));
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

body {
  container-type: inline-size;
  padding: 12px 14px;
}

:root:not([data-hbs-display-mode="panel"]),
:root:not([data-hbs-display-mode="panel"]) body {
  overflow: hidden;
  scrollbar-width: none;
}

:root:not([data-hbs-display-mode="panel"])::-webkit-scrollbar,
:root:not([data-hbs-display-mode="panel"]) body::-webkit-scrollbar {
  display: none;
}

:root:not([data-hbs-display-mode="panel"]) body:has(.hbs-mockup-shell, .hbs-carousel, .viz-carousel) {
  padding: 0;
}

:root:not([data-hbs-display-mode="panel"]) body:not(:has(.hbs-mockup-shell, .hbs-carousel, .viz-carousel)) {
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 14px 16px;
}

:root[data-hbs-display-mode="panel"] body {
  padding: 14px 16px;
  border: 0;
  border-radius: 0;
}

:root[data-hbs-theme="eink"] *,
:root[data-hbs-theme="eink"] *::before,
:root[data-hbs-theme="eink"] *::after {
  box-shadow: none !important;
  text-shadow: none !important;
  transition: none !important;
  animation: none !important;
}

.hbs-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hbs-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.hbs-grid-2,
.hbs-grid-3,
.hbs-kpi-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 10px;
}

@container (min-width: 480px) {
  .hbs-grid-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .hbs-kpi-grid {
    grid-template-columns: repeat(auto-fit, minmax(136px, 1fr));
  }
}

@container (min-width: 680px) {
  .hbs-grid-3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.hbs-panel {
  background: var(--surface-2);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 12px 14px;
}

.hbs-kpi {
  background: var(--surface-2);
  border: 1px solid var(--border-subtle);
  border-radius: 9px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.hbs-kpi-label {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.hbs-kpi-value {
  font-size: clamp(19px, 3cqi, 25px);
  line-height: 1.15;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.hbs-kpi-delta {
  font-size: 11.5px;
  color: var(--text-tertiary);
}

.hbs-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hbs-field-header {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.hbs-field-value {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

input[type="range"] {
  width: 100%;
  accent-color: var(--accent);
  cursor: pointer;
}

input[type="number"],
input[type="text"],
select {
  background: var(--surface-1);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  padding: 5px 8px;
  font: inherit;
}

.hbs-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-block-size: 28px;
  min-inline-size: 28px;
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: var(--surface-2);
  color: var(--text-primary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.hbs-btn:hover {
  background: var(--surface-3);
}

.hbs-btn-primary {
  background: var(--accent);
  color: var(--accent-contrast, #FFFFFF);
  border-color: var(--accent);
}

.hbs-btn-primary:hover {
  opacity: 0.92;
}

.hbs-btn-danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 36%, var(--border-subtle));
  background: var(--surface-1);
}

.hbs-btn-danger:hover {
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-1));
}

:where(a:any-link, button, input, select, textarea, summary, [role="tab"]):focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

@media (pointer: coarse) {
  .hbs-btn,
  .hbs-tab,
  .hbs-variant-tab {
    min-block-size: 44px;
  }
  .hbs-carousel-nav {
    min-block-size: 68px;
  }
  .hbs-carousel-step {
    inline-size: 40px;
    block-size: 40px;
  }
  .hbs-carousel-summary,
  .hbs-carousel-option {
    min-block-size: 40px;
  }
  input[type="number"],
  input[type="text"],
  select {
    font-size: 16px;
  }
}

.hbs-tabs {
  display: inline-flex;
  max-inline-size: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  gap: 4px;
  padding: 3px;
  background: var(--surface-2);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
}

.hbs-tabs::-webkit-scrollbar {
  display: none;
}

.hbs-tab {
  position: relative;
  flex: none;
  min-block-size: 26px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  padding: 4px 10px;
  border-radius: 6px;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.hbs-tab[aria-selected="true"],
.hbs-tab.active {
  background: var(--surface-1);
  color: var(--text-primary);
  border-color: var(--border-subtle);
}

.hbs-tab[aria-selected="true"]::after,
.hbs-tab.active::after {
  content: "";
  position: absolute;
  inset: auto 8px 1px;
  border-block-end: 2px solid var(--accent);
}

/* Outer variant switcher and product mockup shell primitives */
.hbs-variant-bar {
  display: flex;
  justify-content: center;
  order: 99;
  margin-block: 10px 2px;
}

.hbs-variant-tablist {
  display: inline-flex;
  max-inline-size: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--border-subtle);
}

.hbs-variant-tablist::-webkit-scrollbar {
  display: none;
}

.hbs-variant-tab {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 14px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.hbs-variant-tab[aria-selected="true"],
.hbs-variant-tab.active {
  background: var(--surface-1);
  color: var(--accent);
  border-color: var(--border-subtle);
}

.hbs-variant-tab[aria-selected="true"]::after,
.hbs-variant-tab.active::after {
  content: "";
  position: absolute;
  inset: auto 10px 1px;
  border-block-end: 2px solid var(--accent);
}

.hbs-carousel,
.viz-carousel {
  position: relative;
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  min-block-size: var(--hbs-carousel-min-h, 0px);
}

.hbs-carousel > [data-variant][hidden],
.viz-carousel > [data-variant][hidden] {
  display: none !important;
}

.hbs-carousel-nav {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-block-size: 52px;
  padding-block: 10px 2px;
  user-select: none;
}

.hbs-carousel-step {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 28px;
  block-size: 28px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  flex: none;
}

.hbs-carousel-step:hover {
  color: var(--text-primary);
  background: var(--surface-2);
}

.hbs-carousel-step:focus-visible {
  outline: 2px solid var(--hbs-focus-ring);
  outline-offset: 1px;
}

.hbs-carousel-picker {
  position: relative;
}

.hbs-carousel-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-block-size: 30px;
  max-inline-size: min(360px, calc(100vw - 96px));
  padding: 4px 14px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--surface-1);
  color: var(--text-primary);
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
}

.hbs-carousel-summary::-webkit-details-marker {
  display: none;
}

.hbs-carousel-summary:hover {
  background: var(--surface-2);
  border-color: var(--border-strong);
}

.hbs-carousel-picker[open] > .hbs-carousel-summary,
.hbs-carousel-summary:focus-visible {
  border-color: var(--hbs-focus-ring);
  box-shadow: 0 0 0 1.5px var(--hbs-focus-ring);
  outline: none;
}

.hbs-carousel-count {
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  flex: none;
}

.hbs-carousel-label {
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hbs-carousel-chevron {
  color: var(--text-tertiary);
  flex: none;
}

.hbs-carousel-menu {
  position: absolute;
  inset-block-end: calc(100% + 8px);
  inset-inline-start: 50%;
  transform: translateX(-50%);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-inline-size: 176px;
  max-inline-size: min(320px, calc(100vw - 24px));
  max-block-size: 240px;
  overflow-y: auto;
  padding: 5px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
  background: var(--surface-1);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.10), 0 2px 6px rgba(0, 0, 0, 0.05);
}

.hbs-carousel-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 30px;
  padding: 6px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.hbs-carousel-option:hover {
  background: var(--surface-2);
}

.hbs-carousel-option[aria-current="true"] {
  background: var(--surface-2);
  font-weight: 600;
}

.hbs-sr-only {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.hbs-mockup-shell {
  container-type: inline-size;
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--surface-1);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.hbs-mockup-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 16px;
  background: color-mix(in srgb, var(--surface-2) 45%, var(--surface-1));
  border-block-end: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
}

:root:not([data-hbs-display-mode="panel"]) .hbs-mockup-topbar {
  padding-inline-end: 46px;
}

.hbs-mockup-split {
  display: grid;
  grid-template-columns: 1fr;
  min-inline-size: 0;
}

@container (min-width: 640px) {
  .hbs-mockup-split {
    grid-template-columns: 200px minmax(0, 1fr);
  }
}

.hbs-master-detail {
  display: grid;
  grid-template-columns: 1fr;
  gap: 12px;
  align-items: start;
  min-inline-size: 0;
}

@container (min-width: 696px) {
  .hbs-master-detail {
    grid-template-columns: minmax(0, 1fr) minmax(244px, 0.48fr);
  }
}

dialog {
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  background: var(--surface-1);
  color: var(--text-primary);
  padding: 16px 18px;
  max-inline-size: min(520px, calc(100vw - 32px));
  max-height: calc(100% - 24px);
  max-block-size: calc(100dvh - 24px);
  overflow-y: auto;
}

dialog::backdrop {
  background: rgba(18, 17, 15, 0.42);
}

details > summary {
  cursor: pointer;
  user-select: none;
}

.hbs-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--selected);
  color: var(--text-primary);
  border: 1px solid var(--border-subtle);
}

.hbs-table {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}

.hbs-table th,
.hbs-table td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-subtle);
}

.hbs-table th {
  font-size: 11.5px;
  color: var(--text-secondary);
  font-weight: 500;
}

.hbs-actions-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.hbs-chart {
  width: 100%;
  overflow: hidden;
}

.hbs-chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.hbs-chart-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.hbs-chart-swatch {
  width: 9px;
  height: 9px;
  border-radius: 2px;
  display: inline-block;
}
`

export const GEN_UI_KIT_JS = /* js */ `
(() => {
  if (window.hbsUi) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SERIES_VARS = [
    'var(--viz-series-1)',
    'var(--viz-series-2)',
    'var(--viz-series-3)',
    'var(--viz-series-4)',
    'var(--viz-series-5)',
    'var(--viz-series-6)',
  ];
  const EINK_DASHES = ['', '6 3', '2 3', '8 3 2 3', '4 4', '10 4'];

  let currentState = null;
  let currentTheme = { themePreset: 'light', language: 'zh-CN', fontScale: 100, tokens: {} };
  let readyReceived = false;
  let stateTimer = null;
  let pendingPayload = null;
  let lastReportedHeight = 0;
  let lastReportedWidth = 0;
  let lastViewportWidth = 0;
  let lastViewportHeight = 0;
  let rafMeasureScheduled = false;

  const readyListeners = new Set();
  const themeListeners = new Set();
  const variantListeners = new Set();
  let pendingVariantRequest = null;
  const initializedCarousels = new WeakSet();

  function post(type, payload) {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage(Object.assign({ channel: 'hbs:gen-ui', type }, payload || {}), '*');
  }

  ${GEN_UI_RUNTIME_SDK}

  function applyHostEnvironment(data) {
    if (!data || typeof data !== 'object') return;
    const root = document.documentElement;
    if (typeof data.themePreset === 'string' && data.themePreset) {
      root.dataset.hbsTheme = data.themePreset;
      currentTheme.themePreset = data.themePreset;
    }
    if (data.displayMode === 'inline' || data.displayMode === 'panel') {
      root.dataset.hbsDisplayMode = data.displayMode;
    }
    if (typeof data.language === 'string' && data.language) {
      root.lang = data.language;
      currentTheme.language = data.language;
    }
    if (typeof data.fontScale === 'number' && Number.isFinite(data.fontScale) && data.fontScale > 0) {
      root.style.setProperty('--hbs-font-scale', String(data.fontScale / 100));
      currentTheme.fontScale = data.fontScale;
    }
    if (data.tokens && typeof data.tokens === 'object') {
      currentTheme.tokens = data.tokens;
      for (const [name, value] of Object.entries(data.tokens)) {
        if (typeof name === 'string' && name.startsWith('--') && typeof value === 'string' && value.trim()) {
          root.style.setProperty(name, value.trim());
        }
      }
    }
  }

  function measureIntrinsicSize() {
    const body = document.body;
    const doc = document.documentElement;
    if (!body || !doc) return null;

    const bodyStyle = window.getComputedStyle(body);
    const padTop = parseFloat(bodyStyle.paddingTop) || 0;
    const padBottom = parseFloat(bodyStyle.paddingBottom) || 0;
    const borderTop = parseFloat(bodyStyle.borderTopWidth) || 0;
    const borderBottom = parseFloat(bodyStyle.borderBottomWidth) || 0;
    const padLeft = parseFloat(bodyStyle.paddingLeft) || 0;
    const padRight = parseFloat(bodyStyle.paddingRight) || 0;

    let contentHeight = 0;
    const rootEl = document.getElementById('root');
    if (body.dataset.hbsReactEntry === 'true' && rootEl) {
      const rootStyle = window.getComputedStyle(rootEl);
      const marginTop = parseFloat(rootStyle.marginTop) || 0;
      const marginBottom = parseFloat(rootStyle.marginBottom) || 0;
      const rootRectHeight = Math.ceil(rootEl.getBoundingClientRect().height || 0);
      contentHeight = Math.max(rootEl.scrollHeight, rootRectHeight, rootEl.offsetHeight)
        + marginTop + marginBottom + padTop + padBottom + borderTop + borderBottom;
    } else {
      const bodyRect = body.getBoundingClientRect();
      let maxChildBottom = 0;
      const children = body.children || [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const tag = child.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'TEMPLATE') continue;
        if (child.getAttribute('role') === 'tooltip' || child.hasAttribute('data-hbs-tooltip')) continue;
        if (tag === 'DIALOG' && !child.hasAttribute('open')) continue;
        const cs = window.getComputedStyle(child);
        if (cs.display === 'none' || cs.position === 'fixed') continue;
        const rect = child.getBoundingClientRect();
        const mb = parseFloat(cs.marginBottom) || 0;
        const bottom = rect.bottom - bodyRect.top + mb;
        if (bottom > maxChildBottom) maxChildBottom = bottom;
      }
      if (maxChildBottom > 0) {
        contentHeight = maxChildBottom + padBottom + borderBottom;
      }
      contentHeight = Math.max(contentHeight, body.offsetHeight, doc.offsetHeight);
    }

    const openDialogs = document.querySelectorAll('dialog[open]');
    for (let i = 0; i < openDialogs.length; i++) {
      const dlgNatural = openDialogs[i].scrollHeight + 48;
      const dlgFloor = Math.min(dlgNatural, 560);
      if (dlgFloor > contentHeight) contentHeight = dlgFloor;
    }

    const height = Math.ceil(contentHeight);
    const clientW = doc.clientWidth || window.innerWidth || 0;
    const viewportH = window.innerHeight || doc.clientHeight || 0;
    const rawScrollW = Math.max(
      doc.scrollWidth || 0,
      body.scrollWidth || 0,
      rootEl ? Math.ceil(rootEl.scrollWidth + padLeft + padRight) : 0
    );
    const overflowWidth = clientW > 0 && rawScrollW > clientW + 2 ? Math.ceil(rawScrollW) : 0;
    return { height, overflowWidth, viewportWidth: clientW, viewportHeight: viewportH };
  }

  function measureAndReportHeight(force) {
    const measured = measureIntrinsicSize();
    if (!measured || measured.height <= 0) return;
    const isViewportEcho =
      force !== true
      && lastReportedHeight > 0
      && lastViewportHeight > 0
      && measured.viewportWidth === lastViewportWidth
      && measured.viewportHeight !== lastViewportHeight
      && measured.overflowWidth === lastReportedWidth
      && Math.abs((measured.height - lastReportedHeight) - (measured.viewportHeight - lastViewportHeight)) <= 1;
    lastViewportWidth = measured.viewportWidth;
    lastViewportHeight = measured.viewportHeight;
    if (isViewportEcho) return;

    const heightDiff = Math.abs(measured.height - lastReportedHeight) >= 2;
    const widthDiff = Math.abs(measured.overflowWidth - lastReportedWidth) >= 2;
    if (force === true || heightDiff || widthDiff) {
      lastReportedHeight = measured.height;
      lastReportedWidth = measured.overflowWidth;
      const payload = measured.overflowWidth > 0
        ? { height: measured.height, width: measured.overflowWidth }
        : { height: measured.height };
      post('ui:resize', payload);
    }
  }

  function scheduleMeasure(force) {
    if (force === true) {
      lastReportedHeight = 0;
      lastReportedWidth = 0;
    }
    if (rafMeasureScheduled) return;
    rafMeasureScheduled = true;
    requestAnimationFrame(() => {
      rafMeasureScheduled = false;
      measureAndReportHeight(force === true);
    });
  }

  function flushPendingState() {
    if (!pendingPayload) return;
    const payload = pendingPayload;
    pendingPayload = null;
    if (stateTimer !== null) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    post('ui:set-state', payload);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel === 'hbs:gen-ui-init') {
      applyHostEnvironment(data);
      if ('uiState' in data && data.uiState && typeof data.uiState === 'object' && !Array.isArray(data.uiState)) {
        currentState = data.uiState;
      }
      const firstTime = !readyReceived;
      readyReceived = true;
      runtime.announce();
      if (firstTime) {
        for (const fn of readyListeners) {
          try { fn({ uiState: currentState ? structuredClone(currentState) : null, theme: Object.assign({}, currentTheme) }); } catch (err) { console.error(err); }
        }
      }
      for (const fn of themeListeners) {
        try { fn(Object.assign({}, currentTheme)); } catch (err) { console.error(err); }
      }
      lastReportedHeight = 0;
      lastReportedWidth = 0;
      measureAndReportHeight(true);
      scheduleMeasure(true);
    } else if (data.channel === 'hbs:gen-ui-theme') {
      applyHostEnvironment(data);
      for (const fn of themeListeners) {
        try { fn(Object.assign({}, currentTheme)); } catch (err) { console.error(err); }
      }
      lastReportedHeight = 0;
      lastReportedWidth = 0;
      scheduleMeasure(true);
    }
  });

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null && v !== '') el.setAttribute(k, String(v));
      }
    }
    return el;
  }

  function formatNumber(n, custom) {
    if (typeof custom === 'function') return String(custom(n));
    if (!Number.isFinite(n)) return '0';
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + 'w';
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
  }

  function renderLegend(container, items) {
    if (!items || items.length <= 1) return;
    const legend = document.createElement('div');
    legend.className = 'hbs-chart-legend';
    items.forEach((item, idx) => {
      const span = document.createElement('span');
      span.className = 'hbs-chart-legend-item';
      const swatch = document.createElement('span');
      swatch.className = 'hbs-chart-swatch';
      swatch.style.background = item.color || SERIES_VARS[idx % SERIES_VARS.length];
      const text = document.createElement('span');
      text.textContent = item.name || item.label || ('Series ' + (idx + 1));
      span.append(swatch, text);
      legend.appendChild(span);
    });
    container.appendChild(legend);
  }

  function renderLineChart(container, config) {
    if (!container || !config) return;
    container.replaceChildren();
    const labels = Array.isArray(config.labels) ? config.labels : [];
    const series = Array.isArray(config.series) ? config.series : [];
    const width = Math.max(280, container.clientWidth || 520);
    const height = Math.max(150, Number(config.height) || 210);
    const pad = { top: 14, right: 16, bottom: 28, left: 52 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    const allVals = series.flatMap((s) => Array.isArray(s.values) ? s.values.filter(Number.isFinite) : []);
    const minVal = config.minY !== undefined ? Number(config.minY) : allVals.reduce((a, b) => Math.min(a, b), 0);
    const maxRaw = config.maxY !== undefined ? Number(config.maxY) : allVals.reduce((a, b) => Math.max(a, b), 0);
    const span = maxRaw - minVal || 1;

    const svg = svgEl('svg', { viewBox: '0 0 ' + width + ' ' + height, width: '100%', height: String(height), role: 'img', 'aria-label': config.title || 'Line chart' });
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const ratio = i / ticks;
      const y = pad.top + plotH - ratio * plotH;
      const val = minVal + ratio * span;
      svg.appendChild(svgEl('line', { x1: pad.left, y1: y.toFixed(1), x2: width - pad.right, y2: y.toFixed(1), stroke: 'var(--border-subtle)', 'stroke-width': 1 }));
      const label = svgEl('text', { x: pad.left - 6, y: (y + 4).toFixed(1), 'text-anchor': 'end', fill: 'var(--text-tertiary)', 'font-size': '10.5' });
      label.textContent = formatNumber(val, config.yFormat);
      svg.appendChild(label);
    }

    const coordinates = labels.map(v => typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
    const numeric = config.xType !== 'category' && coordinates.length > 1 && coordinates.every(Number.isFinite);
    const startX = numeric ? coordinates.reduce((a, b) => Math.min(a, b)) : 0;
    const spanX = numeric ? coordinates.reduce((a, b) => Math.max(a, b)) - startX : 0;
    const position = (i, n) => pad.left + plotW * (numeric && n === labels.length
      ? (spanX ? (coordinates[i] - startX) / spanX : 0.5) : n < 2 ? 0.5 : i / (n - 1));
    const labelStride = Math.max(1, Math.ceil(labels.length / 6));
    labels.forEach((lbl, idx) => {
      if (idx % labelStride !== 0 && idx !== labels.length - 1) return;
      const x = position(idx, labels.length);
      const t = svgEl('text', { x: x.toFixed(1), y: height - 6, 'text-anchor': 'middle', fill: 'var(--text-tertiary)', 'font-size': '10.5' });
      t.textContent = String(lbl);
      svg.appendChild(t);
    });

    const isEink = document.documentElement.dataset.hbsTheme === 'eink';
    series.forEach((s, sIdx) => {
      const vals = Array.isArray(s.values) ? s.values : [];
      if (!vals.length) return;
      const color = s.color || SERIES_VARS[sIdx % SERIES_VARS.length];
      const segments = [];
      let points;
      vals.forEach((v, i) => {
        if (!Number.isFinite(v)) { points = null; return; }
        if (!points) { points = []; segments.push(points); }
        points.push([position(i, vals.length), pad.top + plotH - ((v - minVal) / span) * plotH]);
      });
      for (const pts of segments) {
        if (pts.length === 1) {
          svg.appendChild(svgEl('circle', { cx: pts[0][0], cy: pts[0][1], r: 3, fill: color }));
          continue;
        }
        if (s.area && !isEink) {
          const baseline = pad.top + plotH - Math.min(1, Math.max(0, -minVal / span)) * plotH;
          const areaD = 'M ' + pts[0][0].toFixed(1) + ' ' + baseline.toFixed(1)
            + ' ' + pts.map((p) => 'L ' + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
            + ' L ' + pts[pts.length - 1][0].toFixed(1) + ' ' + baseline.toFixed(1) + ' Z';
          svg.appendChild(svgEl('path', { d: areaD, fill: color, 'fill-opacity': '0.12' }));
        }
        const d = pts.map((p, idx) => (idx === 0 ? 'M ' : 'L ') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
        svg.appendChild(svgEl('path', {
          d,
          fill: 'none',
          stroke: color,
          'stroke-width': 2.2,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'stroke-dasharray': isEink ? EINK_DASHES[sIdx % EINK_DASHES.length] : '',
        }));
      }
    });

    container.appendChild(svg);
    renderLegend(container, series);
    measureAndReportHeight();
  }

  function renderBarChart(container, config) {
    if (!container || !config) return;
    container.replaceChildren();
    const labels = Array.isArray(config.labels) ? config.labels : [];
    const series = Array.isArray(config.series) ? config.series : [];
    const width = Math.max(280, container.clientWidth || 520);
    const height = Math.max(150, Number(config.height) || 210);
    const pad = { top: 14, right: 16, bottom: 28, left: 52 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);

    const allVals = series.flatMap((s) => Array.isArray(s.values) ? s.values.filter(Number.isFinite) : []);
    const minVal = allVals.reduce((a, b) => Math.min(a, b), 0);
    const maxVal = allVals.reduce((a, b) => Math.max(a, b), 0);
    const span = maxVal - minVal || 1;
    const zero = pad.top + plotH + minVal / span * plotH;
    const svg = svgEl('svg', { viewBox: '0 0 ' + width + ' ' + height, width: '100%', height: String(height), role: 'img', 'aria-label': config.title || 'Bar chart' });

    for (let i = 0; i <= 4; i++) {
      const ratio = i / 4;
      const y = pad.top + plotH - ratio * plotH;
      svg.appendChild(svgEl('line', { x1: pad.left, y1: y.toFixed(1), x2: width - pad.right, y2: y.toFixed(1), stroke: 'var(--border-subtle)', 'stroke-width': 1 }));
      const label = svgEl('text', { x: pad.left - 6, y: (y + 4).toFixed(1), 'text-anchor': 'end', fill: 'var(--text-tertiary)', 'font-size': '10.5' });
      label.textContent = formatNumber(minVal + ratio * span, config.yFormat);
      svg.appendChild(label);
    }

    if (minVal < 0) svg.appendChild(svgEl('line', { x1: pad.left, y1: zero, x2: width - pad.right, y2: zero, stroke: 'var(--text-tertiary)' }));
    const groupCount = Math.max(1, labels.length);
    const groupW = plotW / groupCount;
    const barCount = Math.max(1, series.length);
    const barW = Math.max(4, Math.min(36, (groupW * 0.72) / barCount));

    labels.forEach((lbl, gIdx) => {
      const groupStart = pad.left + gIdx * groupW + (groupW - barW * barCount) / 2;
      series.forEach((s, sIdx) => {
        const val = s.values?.[gIdx];
        if (!Number.isFinite(val)) return;
        const h = Math.abs(val) / span * plotH;
        const x = groupStart + sIdx * barW;
        const y = val >= 0 ? zero - h : zero;
        svg.appendChild(svgEl('rect', {
          x: x.toFixed(1),
          y: y.toFixed(1),
          width: Math.max(2, barW - 2).toFixed(1),
          height: Math.max(0, h).toFixed(1),
          rx: 3,
          fill: s.color || SERIES_VARS[sIdx % SERIES_VARS.length],
        }));
      });
      const t = svgEl('text', { x: (pad.left + (gIdx + 0.5) * groupW).toFixed(1), y: height - 6, 'text-anchor': 'middle', fill: 'var(--text-tertiary)', 'font-size': '10.5' });
      t.textContent = String(lbl);
      svg.appendChild(t);
    });

    container.appendChild(svg);
    renderLegend(container, series);
    measureAndReportHeight();
  }

  function renderDonutChart(container, config) {
    if (!container || !config) return;
    container.replaceChildren();
    const items = Array.isArray(config.items) ? config.items.filter((i) => Number(i?.value) > 0) : [];
    const size = Math.max(140, Number(config.size) || 176);
    const total = items.reduce((acc, item) => acc + Number(item.value), 0) || 1;
    const r = size * 0.36;
    const cx = size / 2;
    const cy = size / 2;
    const circumference = 2 * Math.PI * r;

    const wrap = document.createElement('div');
    wrap.className = 'hbs-row';
    const svg = svgEl('svg', { viewBox: '0 0 ' + size + ' ' + size, width: String(size), height: String(size), role: 'img', 'aria-label': config.title || 'Donut chart' });

    let offset = 0;
    items.forEach((item, idx) => {
      const len = (Number(item.value) / total) * circumference;
      const circle = svgEl('circle', {
        cx,
        cy,
        r,
        fill: 'none',
        stroke: item.color || SERIES_VARS[idx % SERIES_VARS.length],
        'stroke-width': Math.max(14, size * 0.13),
        'stroke-dasharray': len.toFixed(2) + ' ' + (circumference - len).toFixed(2),
        'stroke-dashoffset': (-offset).toFixed(2),
        transform: 'rotate(-90 ' + cx + ' ' + cy + ')',
      });
      svg.appendChild(circle);
      offset += len;
    });

    if (config.centerLabel) {
      const center = svgEl('text', { x: cx, y: cy + 4, 'text-anchor': 'middle', fill: 'var(--text-primary)', 'font-size': '13', 'font-weight': '600' });
      center.textContent = String(config.centerLabel);
      svg.appendChild(center);
    }

    wrap.appendChild(svg);
    container.appendChild(wrap);
    renderLegend(container, items);
    measureAndReportHeight();
  }

  function getCarouselSections(root) {
    const list = [];
    const children = root.children || [];
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (ch && ch.nodeType === 1 && ch.hasAttribute('data-variant') && !ch.hasAttribute('data-hbs-carousel-ui')) {
        list.push(ch);
      }
    }
    return list;
  }

  function findCarouselNav(root) {
    const children = root.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      const ch = children[i];
      if (ch && ch.nodeType === 1 && ch.getAttribute('data-hbs-carousel-ui') === 'true') {
        return ch;
      }
    }
    return null;
  }

  function notifyVariantChanged(root, variantName, index, count) {
    const detail = { variant: variantName, index, count };
    for (const fn of variantListeners) {
      try { fn(Object.assign({}, detail)); } catch (err) { console.error(err); }
    }
    try {
      root.dispatchEvent(new CustomEvent('hbs:variantchange', { bubbles: true, detail }));
    } catch (err) { console.error(err); }
  }

  function buildCarouselNav(root, names, variantsKey) {
    const nav = document.createElement('nav');
    nav.className = 'hbs-carousel-nav';
    nav.setAttribute('data-hbs-carousel-ui', 'true');
    nav.dataset.variantsKey = variantsKey;
    nav.setAttribute('aria-label', root.getAttribute('aria-label') || '方案切换');

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'hbs-carousel-step';
    prevBtn.setAttribute('aria-label', root.getAttribute('data-previous-label') || '上一套方案');
    prevBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>';

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'hbs-carousel-step';
    nextBtn.setAttribute('aria-label', root.getAttribute('data-next-label') || '下一套方案');
    nextBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>';

    const details = document.createElement('details');
    details.className = 'hbs-carousel-picker';

    const summary = document.createElement('summary');
    summary.className = 'hbs-carousel-summary';
    const countSpan = document.createElement('span');
    countSpan.className = 'hbs-carousel-count';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'hbs-carousel-label';
    const chevronWrap = document.createElement('span');
    chevronWrap.className = 'hbs-carousel-chevron';
    chevronWrap.setAttribute('aria-hidden', 'true');
    chevronWrap.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>';
    summary.append(countSpan, labelSpan, chevronWrap);

    const menu = document.createElement('div');
    menu.className = 'hbs-carousel-menu';
    menu.setAttribute('role', 'menu');

    names.forEach((name) => {
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'hbs-carousel-option';
      opt.setAttribute('role', 'menuitemradio');
      opt.dataset.variantName = name;
      opt.textContent = name;
      opt.addEventListener('click', () => {
        details.open = false;
        syncSingleCarousel(root, name, true);
        summary.focus();
      });
      menu.appendChild(opt);
    });

    details.append(summary, menu);

    const live = document.createElement('span');
    live.className = 'hbs-sr-only hbs-carousel-live';
    live.setAttribute('aria-live', 'polite');

    function stepVariant(delta) {
      const curSections = getCarouselSections(root);
      if (curSections.length <= 1) return;
      const curNames = curSections.map((s, idx) => {
        const raw = s.getAttribute('data-variant');
        return raw && raw.trim() ? raw.trim() : ('方案 ' + (idx + 1));
      });
      const curIdx = Math.max(0, curNames.indexOf(root.dataset.activeVariant || ''));
      const nextIdx = (curIdx + delta + curNames.length) % curNames.length;
      details.open = false;
      syncSingleCarousel(root, curNames[nextIdx], true);
    }

    prevBtn.addEventListener('click', () => stepVariant(-1));
    nextBtn.addEventListener('click', () => stepVariant(1));

    details.addEventListener('keydown', (e) => {
      const opts = Array.from(menu.querySelectorAll('.hbs-carousel-option'));
      if (!opts.length) return;
      if (e.key === 'Escape' && details.open) {
        e.preventDefault();
        e.stopPropagation();
        details.open = false;
        summary.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        if (!details.open) {
          details.open = true;
          const activeOpt = opts.find((o) => o.getAttribute('aria-current') === 'true') || opts[0];
          activeOpt.focus();
          return;
        }
        const curFocus = opts.indexOf(document.activeElement);
        const nextFocus = curFocus < 0 ? 0 : (curFocus + delta + opts.length) % opts.length;
        opts[nextFocus].focus();
        return;
      }
      if (details.open && (e.key === 'Home' || e.key === 'End')) {
        e.preventDefault();
        opts[e.key === 'Home' ? 0 : opts.length - 1].focus();
      }
    });

    details.addEventListener('toggle', () => {
      if (details.open) {
        const menuH = menu.offsetHeight || Math.min(240, names.length * 34 + 12);
        const navH = nav.offsetHeight || 52;
        root.style.setProperty('--hbs-carousel-min-h', Math.ceil(menuH + navH + 16) + 'px');
      } else {
        root.style.removeProperty('--hbs-carousel-min-h');
      }
      scheduleMeasure(true);
    });

    details.addEventListener('focusout', () => {
      requestAnimationFrame(() => {
        if (details.open && !details.contains(document.activeElement)) {
          details.open = false;
        }
      });
    });

    nav.append(prevBtn, details, nextBtn, live);
    return nav;
  }

  function syncSingleCarousel(root, explicitTargetName, userInitiated) {
    const sections = getCarouselSections(root);
    if (sections.length === 0) return;

    const names = sections.map((sec, idx) => {
      const raw = sec.getAttribute('data-variant');
      return raw && raw.trim() ? raw.trim() : ('方案 ' + (idx + 1));
    });

    let targetName = typeof explicitTargetName === 'string' && explicitTargetName ? explicitTargetName : '';
    if (!targetName && pendingVariantRequest && names.indexOf(pendingVariantRequest) >= 0) {
      targetName = pendingVariantRequest;
      pendingVariantRequest = null;
    }
    let activeIndex = targetName ? names.indexOf(targetName) : -1;
    if (activeIndex < 0 && root.dataset.activeVariant) {
      activeIndex = names.indexOf(root.dataset.activeVariant);
    }
    if (activeIndex < 0) {
      const firstVisible = sections.findIndex((sec) => !sec.hidden);
      activeIndex = firstVisible >= 0 ? firstVisible : 0;
    }

    const activeName = names[activeIndex];
    const previousRecorded = root.__hbsLastNotifiedVariant;
    const wasInitialized = initializedCarousels.has(root);
    initializedCarousels.add(root);

    for (let i = 0; i < sections.length; i++) {
      const shouldHide = i !== activeIndex;
      if (sections[i].hidden !== shouldHide) {
        sections[i].hidden = shouldHide;
      }
      if ('inert' in sections[i] && sections[i].inert !== shouldHide) {
        sections[i].inert = shouldHide;
      }
      if (!sections[i].getAttribute('aria-label')) {
        sections[i].setAttribute('aria-label', names[i]);
      }
    }

    if (root.dataset.activeVariant !== activeName) {
      root.dataset.activeVariant = activeName;
    }

    let nav = findCarouselNav(root);
    if (sections.length <= 1) {
      if (nav) nav.remove();
      root.style.removeProperty('--hbs-carousel-min-h');
      root.__hbsLastNotifiedVariant = activeName;
      return;
    }

    const variantsKey = names.join('\u0000');
    if (!nav || nav.dataset.variantsKey !== variantsKey) {
      if (nav) nav.remove();
      nav = buildCarouselNav(root, names, variantsKey);
      root.appendChild(nav);
    } else if (root.lastElementChild !== nav) {
      root.appendChild(nav);
    }

    const countEl = nav.querySelector('.hbs-carousel-count');
    const labelEl = nav.querySelector('.hbs-carousel-label');
    const liveEl = nav.querySelector('.hbs-carousel-live');
    const countText = (activeIndex + 1) + ' / ' + sections.length;
    if (countEl && countEl.textContent !== countText) countEl.textContent = countText;
    if (labelEl && labelEl.textContent !== activeName) labelEl.textContent = activeName;
    if (userInitiated && liveEl && liveEl.textContent !== activeName) liveEl.textContent = activeName;

    const options = nav.querySelectorAll('.hbs-carousel-option');
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      const isCurrent = i === activeIndex;
      if (isCurrent) {
        if (opt.getAttribute('aria-current') !== 'true') opt.setAttribute('aria-current', 'true');
        if (opt.getAttribute('aria-checked') !== 'true') opt.setAttribute('aria-checked', 'true');
      } else {
        if (opt.hasAttribute('aria-current')) opt.removeAttribute('aria-current');
        if (opt.getAttribute('aria-checked') !== 'false') opt.setAttribute('aria-checked', 'false');
      }
    }

    if (wasInitialized && previousRecorded && previousRecorded !== activeName) {
      root.__hbsLastNotifiedVariant = activeName;
      notifyVariantChanged(root, activeName, activeIndex, sections.length);
      scheduleMeasure(true);
    } else {
      root.__hbsLastNotifiedVariant = activeName;
    }
  }

  function scanAndSyncCarousels() {
    if (!document.body) return;
    const roots = document.querySelectorAll('.hbs-carousel, .viz-carousel');
    for (let i = 0; i < roots.length; i++) {
      syncSingleCarousel(roots[i], '', false);
    }
  }

  function initDomObservers() {
    scanAndSyncCarousels();
    post('ui:ready', {});
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => scheduleMeasure(false));
      if (document.documentElement) ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
      const rootEl = document.getElementById('root');
      if (rootEl) ro.observe(rootEl);
    }
    if (typeof MutationObserver !== 'undefined' && document.body) {
      const mo = new MutationObserver(() => {
        scanAndSyncCarousels();
        scheduleMeasure(false);
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['open', 'hidden', 'style', 'class', 'aria-selected', 'aria-expanded', 'data-active-variant', 'data-variant'],
      });
    }
    document.addEventListener('pointerdown', (e) => {
      const openPickers = document.querySelectorAll('.hbs-carousel-picker[open]');
      for (let i = 0; i < openPickers.length; i++) {
        if (!openPickers[i].contains(e.target)) {
          openPickers[i].open = false;
        }
      }
    });
    window.addEventListener('resize', () => scheduleMeasure(false));
    window.addEventListener('pagehide', flushPendingState);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPendingState();
    });
    scheduleMeasure(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDomObservers, { once: true });
  } else {
    initDomObservers();
  }

  window.hbsUi = Object.freeze({
    runtime,
    onReady(fn) {
      if (typeof fn !== 'function') return () => {};
      readyListeners.add(fn);
      if (readyReceived) {
        queueMicrotask(() => {
          try { fn({ uiState: currentState ? structuredClone(currentState) : null, theme: Object.assign({}, currentTheme) }); } catch (err) { console.error(err); }
        });
      }
      return () => readyListeners.delete(fn);
    },
    onThemeChange(fn) {
      if (typeof fn !== 'function') return () => {};
      themeListeners.add(fn);
      return () => themeListeners.delete(fn);
    },
    onVariantChange(fn) {
      if (typeof fn !== 'function') return () => {};
      variantListeners.add(fn);
      return () => variantListeners.delete(fn);
    },
    getVariant() {
      const root = document.querySelector('.hbs-carousel, .viz-carousel');
      return root && root.dataset.activeVariant ? root.dataset.activeVariant : null;
    },
    setVariant(variantName) {
      if (typeof variantName !== 'string' || !variantName.trim()) return;
      const clean = variantName.trim();
      const roots = document.querySelectorAll('.hbs-carousel, .viz-carousel');
      if (!roots.length) {
        pendingVariantRequest = clean;
        return;
      }
      for (let i = 0; i < roots.length; i++) {
        syncSingleCarousel(roots[i], clean, false);
      }
    },
    getState() {
      return currentState ? structuredClone(currentState) : null;
    },
    setState(uiState, modelSummary) {
      if (uiState !== undefined) {
        currentState = uiState && typeof uiState === 'object' ? structuredClone(uiState) : null;
      }
      pendingPayload = Object.assign(
        {},
        uiState !== undefined ? { uiState: currentState } : {},
        modelSummary !== undefined ? { modelSummary: modelSummary === null ? null : String(modelSummary) } : {}
      );
      if (stateTimer !== null) clearTimeout(stateTimer);
      stateTimer = setTimeout(flushPendingState, 60);
    },
    attachToDraft(options) {
      if (!options || typeof options !== 'object') return;
      flushPendingState();
      post('ui:draft-action', {
        mode: 'attach_quote',
        summaryText: options.summaryText ? String(options.summaryText) : '',
        label: options.label ? String(options.label) : '',
      });
    },
    askWithParams(options) {
      if (!options || typeof options !== 'object') return;
      flushPendingState();
      post('ui:draft-action', {
        mode: 'fill_prompt',
        summaryText: options.summaryText ? String(options.summaryText) : '',
        promptText: options.promptText ? String(options.promptText) : '',
        label: options.label ? String(options.label) : '',
      });
    },
    reportHeight() {
      measureAndReportHeight(true);
    },
    renderLineChart,
    renderBarChart,
    renderDonutChart,
  });
})();
`
