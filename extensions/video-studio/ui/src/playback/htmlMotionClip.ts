// SPDX-License-Identifier: MPL-2.0
import { t } from '../i18n.ts'

export type MotionJsonPrimitive = string | number | boolean | null
export type MotionJsonValue =
  | MotionJsonPrimitive
  | readonly MotionJsonValue[]
  | { readonly [key: string]: MotionJsonValue }

export interface MotionCardViewport {
  readonly width: number
  readonly height: number
  readonly fps: number
  readonly durationSec: number
}

export interface MotionCardDescriptor {
  readonly overlayId: string
  readonly motionCardId: string
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly fadeInUs?: number
  readonly fadeOutUs?: number
  readonly html: string
  readonly params: Readonly<Record<string, MotionJsonValue>>
  readonly tokens?: Readonly<Record<string, string>>
  readonly viewport?: Partial<MotionCardViewport>
  readonly zIndex?: number
}

export interface ActiveMotionCardState {
  readonly card: MotionCardDescriptor
  readonly localSec: number
  readonly opacity: number
}

export interface HtmlMotionOverlayLayerOptions {
  readonly defaultViewport?: Partial<MotionCardViewport>
  readonly defaultTokens?: Readonly<Record<string, string>>
  readonly onCardError?: (overlayId: string, message: string) => void
}

export interface CapturedMotionCardLayer {
  readonly overlayId: string
  readonly zIndex: number
  readonly opacity: number
  readonly svgMarkup: string
}

export interface HtmlMotionOverlayLayer {
  readonly element: HTMLElement
  setCards(cards: readonly MotionCardDescriptor[]): void
  syncPlayhead(playheadUs: number): readonly ActiveMotionCardState[]
  configureCard(
    overlayId: string,
    paramsPatch: Readonly<Record<string, MotionJsonValue>>,
    tokenOverrides?: Readonly<Record<string, string>>,
  ): void
  setGlobalTokens(tokens: Readonly<Record<string, string>>): void
  captureActiveCards(
    width: number,
    height: number,
    playheadUs?: number,
  ): Promise<readonly CapturedMotionCardLayer[]>
  reparentTo(container: HTMLElement): void
  destroy(): void
}

// Mirrors runtime/packages/motion-and-mcp/src/motion/sdkShim.ts so card documents behave 1:1
// between offline headless rasterization and 60fps interactive preview.
export const MOTION_CARD_SDK_SHIM = `(() => {
  if (window.__hbsStudio) return;
  let controller;
  let config = {params: {}, tokens: {}, viewport: {}};
  let time = 0;
  let pending = Promise.resolve();
  function sequence(op) {
    const next = pending.then(op);
    pending = next.catch(() => {});
    return next;
  }
  function applyTokens(tokens) {
    for (const [key, value] of Object.entries(tokens || {})) {
      if (/^--motion-[a-z0-9-]+$/.test(key)) document.documentElement.style.setProperty(key, value);
    }
  }
  function syncCssAnimations(t) {
    for (const animation of document.getAnimations()) {
      animation.pause();
      animation.currentTime = t * 1000;
    }
  }
  function random(seed) {
    let state = Number(seed) >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let n = state;
      n = Math.imul(n ^ (n >>> 15), n | 1);
      n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
      return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
    };
  }
  async function draw(t) {
    if (!Number.isFinite(t) || t < 0) throw Error('无效的播放时间');
    time = t;
    if (!controller) return;
    await controller.seek(t);
    syncCssAnimations(t);
  }
  function seek(t) { return sequence(() => draw(t)); }
  function configure(next) {
    return sequence(async () => {
      config = next;
      applyTokens(next.tokens);
      if (!controller) return;
      await controller.configure(next);
      await draw(time);
    });
  }
  window.__hbsStudio = Object.freeze({
    random, seek, configure, applyTokens, syncCssAnimations,
    get schema() { return controller && controller.schema; },
    register(card) {
      if (controller || !card || typeof card.seek !== 'function' || typeof card.configure !== 'function') throw Error('注册动效卡失败');
      controller = card;
      const defaults = Object.fromEntries((card.schema?.fields || []).map(f => [f.key, f.default ?? f.defaultToken]));
      const merged = { ...config, params: { ...defaults, ...(config.params || {}) } };
      return configure(merged);
    }
  });
})();`

const MOTION_CARD_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; script-src &apos;unsafe-inline&apos;; style-src &apos;unsafe-inline&apos;; img-src data:; base-uri &apos;none&apos;; form-action &apos;none&apos;">'

function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function randomChannelToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `mc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function sanitizeMotionTokens(
  tokens: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const safe: Record<string, string> = {}
  if (!tokens) return safe
  for (const [key, value] of Object.entries(tokens)) {
    if (!/^--motion-[a-z0-9-]+$/u.test(key)) continue
    if (typeof value !== 'string') continue
    if (/[;{}<>\\]|url\s*\(|@import|\/\*/iu.test(value)) continue
    safe[key] = value
  }
  return safe
}

/**
 * Computes which motion cards are visible at `playheadUs`, their deterministic local time in seconds,
 * and fade-in/fade-out opacity.
 */
export function computeActiveMotionCards(
  cards: readonly MotionCardDescriptor[],
  playheadUs: number,
): readonly ActiveMotionCardState[] {
  if (!Number.isFinite(playheadUs) || cards.length === 0) return []
  const active: ActiveMotionCardState[] = []
  for (const card of cards) {
    if (card.outputEndUs <= card.outputStartUs) continue
    if (playheadUs < card.outputStartUs || playheadUs >= card.outputEndUs) continue
    const localUs = playheadUs - card.outputStartUs
    const durationUs = card.outputEndUs - card.outputStartUs
    let opacity = 1
    if (card.fadeInUs && card.fadeInUs > 0 && localUs < card.fadeInUs) {
      opacity = Math.min(opacity, clamp(localUs / card.fadeInUs, 0, 1))
    }
    const remainingUs = durationUs - localUs
    if (card.fadeOutUs && card.fadeOutUs > 0 && remainingUs < card.fadeOutUs) {
      opacity = Math.min(opacity, clamp(remainingUs / card.fadeOutUs, 0, 1))
    }
    active.push({
      card,
      localSec: localUs / 1_000_000,
      opacity,
    })
  }
  return active.sort((a, b) => (a.card.zIndex ?? 0) - (b.card.zIndex ?? 0))
}

/**
 * Builds the zero-network sandboxed `srcdoc` HTML string for a motion card iframe:
 * strict CSP + deterministic `window.__hbsStudio` shim + subject CSS tokens + postMessage driver.
 */
export function buildMotionCardSrcdoc(input: {
  readonly html: string
  readonly params: Readonly<Record<string, MotionJsonValue>>
  readonly tokens?: Readonly<Record<string, string>>
  readonly viewport: MotionCardViewport
  readonly initialLocalSec?: number
  readonly channelToken: string
}): string {
  const safeTokens = sanitizeMotionTokens(input.tokens)
  const initialLocalSec = Math.max(0, Number.isFinite(input.initialLocalSec) ? input.initialLocalSec! : 0)
  const dom = input.html.replace(/<!doctype[^>]*>/iu, '')
  const hasExistingShim = dom.includes('window.__hbsStudio') && dom.includes('syncCssAnimations')
  const shimScript = hasExistingShim ? '' : `<script>${MOTION_CARD_SDK_SHIM}</script>`

  const tokenCss = Object.entries(safeTokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  const tokenStyle = tokenCss ? `<style>:root{${tokenCss}}</style>` : ''

  const driverScript = `<script>(() => {
    const TOKEN = ${inlineJson(input.channelToken)};
    const INIT = ${inlineJson({
      params: input.params,
      tokens: safeTokens,
      viewport: input.viewport,
      localSec: initialLocalSec,
    })};
    const resolveVarRefs = (text, tokenMap) => {
      if (!text || typeof text !== 'string') return text;
      return text.replace(/var\\(\\s*(--motion-[a-z0-9-]+)(?:\\s*,\\s*([^)]+))?\\s*\\)/g, (_, name, fb) => {
        if (Object.prototype.hasOwnProperty.call(tokenMap, name) && tokenMap[name]) return tokenMap[name];
        return fb ? fb.trim() : '';
      });
    };
    const collectResolvedTokens = () => {
      const map = Object.assign({}, INIT.tokens || {});
      const cs = getComputedStyle(document.documentElement);
      for (const styleEl of document.querySelectorAll('style')) {
        const matches = (styleEl.textContent || '').match(/--motion-[a-z0-9-]+/g) || [];
        for (const name of matches) {
          const val = cs.getPropertyValue(name).trim();
          if (val) map[name] = val;
        }
      }
      for (let i = 0; i < document.documentElement.style.length; i += 1) {
        const prop = document.documentElement.style[i];
        if (/^--motion-[a-z0-9-]+$/.test(prop)) {
          const val = cs.getPropertyValue(prop).trim();
          if (val) map[prop] = val;
        }
      }
      return map;
    };
    const replaceVarsInSubtree = (rootNode, tokenMap) => {
      const walk = (el) => {
        if (el.nodeType !== 1) return;
        for (const attr of Array.from(el.attributes)) {
          if (attr.value && attr.value.includes('var(--motion-')) {
            el.setAttribute(attr.name, resolveVarRefs(attr.value, tokenMap));
          }
        }
        for (const child of el.children) walk(child);
      };
      walk(rootNode);
    };
    const buildSnapshotSvg = (targetW, targetH) => {
      const w = Math.max(2, Math.round(Number(targetW) || INIT.viewport.width || 960));
      const h = Math.max(2, Math.round(Number(targetH) || INIT.viewport.height || 540));
      const tokenMap = collectResolvedTokens();
      const rootVarsCss = Object.entries(tokenMap).map(([k, v]) => k + ':' + v).join(';');
      const docStylesCss = Array.from(document.querySelectorAll('style'))
        .map(s => resolveVarRefs(s.textContent || '', tokenMap))
        .join('\\n');
      const bodyCs = getComputedStyle(document.body);
      const bodyBg = bodyCs.backgroundColor;
      const hasBodyBg = Boolean(bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' && bodyBg !== 'transparent');

      const visibleChildren = Array.from(document.body.children).filter(
        el => el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE'
      );
      const isPureSvg = visibleChildren.length === 1 && visibleChildren[0].tagName.toLowerCase() === 'svg';
      const svgNs = 'http://www.w3.org/2000/svg';
      const outer = document.createElementNS(svgNs, 'svg');
      outer.setAttribute('xmlns', svgNs);
      outer.setAttribute('width', String(w));
      outer.setAttribute('height', String(h));
      outer.setAttribute('viewBox', '0 0 ' + w + ' ' + h);

      const defs = document.createElementNS(svgNs, 'defs');
      const styleTag = document.createElementNS(svgNs, 'style');
      // Place resolved :root tokens AFTER template defaults so subject/override tokens always win.
      styleTag.textContent = docStylesCss + '\\n:root{' + rootVarsCss + '}';
      defs.appendChild(styleTag);
      outer.appendChild(defs);

      if (hasBodyBg) {
        const bgRect = document.createElementNS(svgNs, 'rect');
        bgRect.setAttribute('x', '0');
        bgRect.setAttribute('y', '0');
        bgRect.setAttribute('width', String(w));
        bgRect.setAttribute('height', String(h));
        bgRect.setAttribute('fill', bodyBg);
        outer.appendChild(bgRect);
      }

      if (isPureSvg) {
        const clonedSvg = visibleChildren[0].cloneNode(true);
        clonedSvg.setAttribute('x', '0');
        clonedSvg.setAttribute('y', '0');
        clonedSvg.setAttribute('width', String(w));
        clonedSvg.setAttribute('height', String(h));
        replaceVarsInSubtree(clonedSvg, tokenMap);
        outer.appendChild(clonedSvg);
      } else {
        const fo = document.createElementNS(svgNs, 'foreignObject');
        fo.setAttribute('x', '0');
        fo.setAttribute('y', '0');
        fo.setAttribute('width', String(w));
        fo.setAttribute('height', String(h));
        const wrapper = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
        wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        wrapper.setAttribute(
          'style',
          'width:' + w + 'px;height:' + h + 'px;margin:0;overflow:hidden;font-family:' +
            (bodyCs.fontFamily || 'sans-serif') + ';color:' + (bodyCs.color || '#ffffff') +
            (hasBodyBg ? ';background:' + bodyBg : '')
        );
        for (const child of visibleChildren) {
          const cloned = child.cloneNode(true);
          replaceVarsInSubtree(cloned, tokenMap);
          wrapper.appendChild(cloned);
        }
        fo.appendChild(wrapper);
        outer.appendChild(fo);
      }

      return new XMLSerializer().serializeToString(outer);
    };
    const post = (payload) => {
      try { parent.postMessage({ channel: 'hbs:motion-card-event', token: TOKEN, ...payload }, '*'); } catch {}
    };
    const runInit = async () => {
      try {
        if (window.__hbsStudio) {
          await window.__hbsStudio.configure({ params: INIT.params, tokens: INIT.tokens, viewport: INIT.viewport });
          await window.__hbsStudio.seek(INIT.localSec);
        }
        post({ type: 'ready' });
      } catch (err) {
        post({ type: 'error', message: err && err.message ? String(err.message) : String(err) });
      }
    };
    window.addEventListener('message', (event) => {
      if (event.source !== parent) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.channel !== 'hbs:motion-card' || msg.token !== TOKEN) return;
      const studio = window.__hbsStudio;
      if (!studio) return;
      if (msg.type === 'seek' && typeof msg.localSec === 'number') {
        void studio.seek(msg.localSec)
          .then(() => post({ type: 'ack', seq: msg.seq }))
          .catch((err) => post({ type: 'error', seq: msg.seq, message: err && err.message ? String(err.message) : String(err) }));
      } else if (msg.type === 'configure' && msg.config && typeof msg.config === 'object') {
        void studio.configure(msg.config)
          .then(() => typeof msg.localSec === 'number' ? studio.seek(msg.localSec) : undefined)
          .then(() => post({ type: 'ack', seq: msg.seq }))
          .catch((err) => post({ type: 'error', seq: msg.seq, message: err && err.message ? String(err.message) : String(err) }));
      } else if (msg.type === 'snapshot') {
        const settle = typeof msg.localSec === 'number' ? studio.seek(msg.localSec) : Promise.resolve();
        void settle
          .then(() => {
            const svgMarkup = buildSnapshotSvg(msg.width, msg.height);
            post({ type: 'snapshot-result', seq: msg.seq, svgMarkup });
          })
          .catch((err) => post({ type: 'error', seq: msg.seq, message: err && err.message ? String(err.message) : String(err) }));
      }
    });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { void runInit(); }, { once: true });
    } else {
      void runInit();
    }
  })();</script>`

  return `<!doctype html>${MOTION_CARD_CSP_META}${shimScript}${dom}${tokenStyle}${driverScript}`
}

interface OriginLike {
  isSameOrigin(other: OriginLike): boolean
}

interface OriginConstructorLike {
  new (): OriginLike
  from(value: unknown): OriginLike
}

function getOriginCtor(): OriginConstructorLike | null {
  if (typeof globalThis !== 'undefined' && 'Origin' in globalThis) {
    const candidate = (globalThis as unknown as { Origin?: OriginConstructorLike }).Origin
    if (candidate && typeof candidate.from === 'function') {
      return candidate
    }
  }
  return null
}

function moveElementPreservingState(targetParent: HTMLElement, node: HTMLElement): void {
  if (node.parentElement === targetParent) return
  if (typeof Element !== 'undefined' && 'moveBefore' in Element.prototype) {
    const parentWithMove = targetParent as HTMLElement & {
      moveBefore?: (child: Node, referenceNode: Node | null) => void
    }
    if (typeof parentWithMove.moveBefore === 'function') {
      try {
        parentWithMove.moveBefore(node, null)
        return
      } catch {
        // Fallback when moving across documents or disconnected trees.
      }
    }
  }
  targetParent.insertBefore(node, null)
}

interface MountedMotionCard {
  descriptor: MotionCardDescriptor
  iframe: HTMLIFrameElement
  token: string
  htmlHash: string
  ready: boolean
  readyWaiters: Array<() => void>
  pinnedOrigin: OriginLike | null
  lastSeekSec: number
  pendingConfigure: {
    params: Readonly<Record<string, MotionJsonValue>>
    tokens: Readonly<Record<string, string>>
    viewport: MotionCardViewport
    localSec: number
  } | null
  pendingSeekSec: number | null
}

/**
 * Manages sandboxed `<iframe sandbox="allow-scripts" srcdoc="...">` motion-card overlays
 * synchronized deterministically to `playheadUs` via `window.__hbsStudio.seek(localSec)`
 * and `configure(mergedParams, tokens)`.
 */
export function createHtmlMotionOverlayLayer(
  container: HTMLElement,
  options?: HtmlMotionOverlayLayerOptions,
): HtmlMotionOverlayLayer {
  const layerRoot = document.createElement('div')
  layerRoot.className = 'vs-motion-overlay-layer'
  layerRoot.style.position = 'absolute'
  layerRoot.style.inset = '0'
  layerRoot.style.pointerEvents = 'none'
  layerRoot.style.overflow = 'hidden'
  container.appendChild(layerRoot)

  const defaultViewport: MotionCardViewport = {
    width: options?.defaultViewport?.width ?? 1920,
    height: options?.defaultViewport?.height ?? 1080,
    fps: options?.defaultViewport?.fps ?? 30,
    durationSec: options?.defaultViewport?.durationSec ?? 4,
  }

  let globalTokens: Record<string, string> = sanitizeMotionTokens(options?.defaultTokens)
  let currentCards: readonly MotionCardDescriptor[] = []
  let lastPlayheadUs = 0
  let seqCounter = 0
  let destroyed = false

  const mounted = new Map<string, MountedMotionCard>()
  const pendingSnapshots = new Map<
    number,
    {
      readonly resolve: (svgMarkup: string) => void
      readonly reject: (error: Error) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  const originCtor = getOriginCtor()

  function resolveViewport(card: MotionCardDescriptor): MotionCardViewport {
    const durationSec = Math.max(0.05, (card.outputEndUs - card.outputStartUs) / 1_000_000)
    return {
      width: card.viewport?.width ?? defaultViewport.width,
      height: card.viewport?.height ?? defaultViewport.height,
      fps: card.viewport?.fps ?? defaultViewport.fps,
      durationSec: card.viewport?.durationSec ?? durationSec,
    }
  }

  function mergedTokensFor(card: MotionCardDescriptor): Record<string, string> {
    return {
      ...globalTokens,
      ...sanitizeMotionTokens(card.tokens),
    }
  }

  function postToCard(entry: MountedMotionCard, payload: Record<string, unknown>): number {
    const win = entry.iframe.contentWindow
    seqCounter += 1
    const seq = seqCounter
    if (!win) return seq
    win.postMessage(
      {
        channel: 'hbs:motion-card',
        token: entry.token,
        seq,
        ...payload,
      },
      '*',
    )
    return seq
  }

  function flushPending(entry: MountedMotionCard): void {
    if (!entry.ready) return
    if (entry.pendingConfigure) {
      const cfg = entry.pendingConfigure
      entry.pendingConfigure = null
      entry.pendingSeekSec = null
      entry.lastSeekSec = cfg.localSec
      postToCard(entry, {
        type: 'configure',
        config: {
          params: cfg.params,
          tokens: cfg.tokens,
          viewport: cfg.viewport,
        },
        localSec: cfg.localSec,
      })
      return
    }
    if (entry.pendingSeekSec !== null) {
      const sec = entry.pendingSeekSec
      entry.pendingSeekSec = null
      entry.lastSeekSec = sec
      postToCard(entry, {
        type: 'seek',
        localSec: sec,
      })
    }
  }

  function mountOrUpdateEntry(card: MotionCardDescriptor, initialLocalSec: number): MountedMotionCard {
    const existing = mounted.get(card.overlayId)
    const tokens = mergedTokensFor(card)
    const viewport = resolveViewport(card)

    if (existing && existing.htmlHash === card.html) {
      existing.descriptor = card
      existing.iframe.style.zIndex = String(card.zIndex ?? 1)
      const configPayload = {
        params: card.params,
        tokens,
        viewport,
        localSec: initialLocalSec,
      }
      if (existing.ready) {
        existing.lastSeekSec = initialLocalSec
        postToCard(existing, {
          type: 'configure',
          config: {
            params: configPayload.params,
            tokens: configPayload.tokens,
            viewport: configPayload.viewport,
          },
          localSec: initialLocalSec,
        })
      } else {
        existing.pendingConfigure = configPayload
      }
      return existing
    }

    if (existing) {
      existing.iframe.remove()
      mounted.delete(card.overlayId)
    }

    const token = randomChannelToken()
    const iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('referrerpolicy', 'no-referrer')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.tabIndex = -1
    iframe.style.position = 'absolute'
    iframe.style.inset = '0'
    iframe.style.width = '100%'
    iframe.style.height = '100%'
    iframe.style.border = '0'
    iframe.style.background = 'transparent'
    iframe.style.pointerEvents = 'none'
    iframe.style.visibility = 'hidden'
    iframe.style.opacity = '0'
    iframe.style.zIndex = String(card.zIndex ?? 1)

    iframe.srcdoc = buildMotionCardSrcdoc({
      html: card.html,
      params: card.params,
      tokens,
      viewport,
      initialLocalSec,
      channelToken: token,
    })

    const entry: MountedMotionCard = {
      descriptor: card,
      iframe,
      token,
      htmlHash: card.html,
      ready: false,
      readyWaiters: [],
      pinnedOrigin: originCtor ? new originCtor() : null,
      lastSeekSec: initialLocalSec,
      pendingConfigure: null,
      pendingSeekSec: null,
    }
    mounted.set(card.overlayId, entry)
    layerRoot.appendChild(iframe)
    return entry
  }

  function onMessage(event: MessageEvent): void {
    if (destroyed) return
    const raw: unknown = event.data
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const msg = raw as Record<string, unknown>
    if (msg.channel !== 'hbs:motion-card-event' || typeof msg.token !== 'string') return

    let matched: MountedMotionCard | undefined
    for (const candidate of mounted.values()) {
      if (candidate.token === msg.token && event.source === candidate.iframe.contentWindow) {
        matched = candidate
        break
      }
    }
    if (!matched) return

    // Pin and validate the sandboxed iframe's unique opaque origin when Origin API is available.
    if (originCtor) {
      try {
        const senderOrigin = originCtor.from(event)
        if (!matched.ready && msg.type === 'ready') {
          matched.pinnedOrigin = senderOrigin
        } else if (matched.pinnedOrigin && !senderOrigin.isSameOrigin(matched.pinnedOrigin)) {
          return
        }
      } catch {
        // Synthetic MessageEvent in tests lacks an internal browser origin; event.source + token already verified.
      }
    }

    if (msg.type === 'ready') {
      matched.ready = true
      const waiters = matched.readyWaiters.splice(0)
      flushPending(matched)
      for (const resolve of waiters) resolve()
    } else if (msg.type === 'snapshot-result' && typeof msg.seq === 'number' && typeof msg.svgMarkup === 'string') {
      const pending = pendingSnapshots.get(msg.seq)
      if (pending) {
        clearTimeout(pending.timer)
        pendingSnapshots.delete(msg.seq)
        pending.resolve(msg.svgMarkup)
      }
    } else if (msg.type === 'error' && typeof msg.message === 'string') {
      const localizedMessage =
        msg.message === '无效的播放时间'
          ? t('无效的播放时间')
          : msg.message === '注册动效卡失败'
            ? t('注册动效卡失败')
            : msg.message
      if (typeof msg.seq === 'number') {
        const pending = pendingSnapshots.get(msg.seq)
        if (pending) {
          clearTimeout(pending.timer)
          pendingSnapshots.delete(msg.seq)
          pending.reject(new Error(localizedMessage))
        }
      }
      options?.onCardError?.(matched.descriptor.overlayId, localizedMessage)
    }
  }

  window.addEventListener('message', onMessage)

  function syncPlayhead(playheadUs: number): readonly ActiveMotionCardState[] {
    if (destroyed) return []
    lastPlayheadUs = playheadUs
    const active = computeActiveMotionCards(currentCards, playheadUs)
    const activeIds = new Set(active.map(item => item.card.overlayId))

    for (const [overlayId, entry] of mounted) {
      if (!activeIds.has(overlayId)) {
        entry.iframe.style.visibility = 'hidden'
        entry.iframe.style.opacity = '0'
      }
    }

    for (const item of active) {
      const entry = mounted.get(item.card.overlayId) ?? mountOrUpdateEntry(item.card, item.localSec)
      entry.iframe.style.visibility = 'visible'
      entry.iframe.style.opacity = item.opacity.toFixed(4)
      if (Math.abs(entry.lastSeekSec - item.localSec) > 1e-4) {
        if (entry.ready) {
          entry.lastSeekSec = item.localSec
          postToCard(entry, { type: 'seek', localSec: item.localSec })
        } else {
          entry.pendingSeekSec = item.localSec
        }
      }
    }

    return active
  }

  function setCards(cards: readonly MotionCardDescriptor[]): void {
    if (destroyed) return
    currentCards = cards
    const nextIds = new Set(cards.map(c => c.overlayId))
    for (const [overlayId, entry] of mounted) {
      if (!nextIds.has(overlayId)) {
        entry.iframe.remove()
        mounted.delete(overlayId)
      }
    }
    for (const card of cards) {
      const localSec = Math.max(0, (lastPlayheadUs - card.outputStartUs) / 1_000_000)
      mountOrUpdateEntry(card, localSec)
    }
    syncPlayhead(lastPlayheadUs)
  }

  function configureCard(
    overlayId: string,
    paramsPatch: Readonly<Record<string, MotionJsonValue>>,
    tokenOverrides?: Readonly<Record<string, string>>,
  ): void {
    if (destroyed) return
    const entry = mounted.get(overlayId)
    if (!entry) return
    const nextParams = { ...entry.descriptor.params, ...paramsPatch }
    const nextTokens = {
      ...sanitizeMotionTokens(entry.descriptor.tokens),
      ...sanitizeMotionTokens(tokenOverrides),
    }
    const updatedCard: MotionCardDescriptor = {
      ...entry.descriptor,
      params: nextParams,
      tokens: nextTokens,
    }
    entry.descriptor = updatedCard
    currentCards = currentCards.map(c => (c.overlayId === overlayId ? updatedCard : c))

    const localSec = Math.max(0, (lastPlayheadUs - updatedCard.outputStartUs) / 1_000_000)
    const mergedTokens = mergedTokensFor(updatedCard)
    const viewport = resolveViewport(updatedCard)

    if (entry.ready) {
      entry.lastSeekSec = localSec
      postToCard(entry, {
        type: 'configure',
        config: { params: nextParams, tokens: mergedTokens, viewport },
        localSec,
      })
    } else {
      entry.pendingConfigure = { params: nextParams, tokens: mergedTokens, viewport, localSec }
    }
  }

  function setGlobalTokens(tokens: Readonly<Record<string, string>>): void {
    if (destroyed) return
    globalTokens = sanitizeMotionTokens(tokens)
    for (const entry of mounted.values()) {
      const localSec = Math.max(0, (lastPlayheadUs - entry.descriptor.outputStartUs) / 1_000_000)
      const mergedTokens = mergedTokensFor(entry.descriptor)
      const viewport = resolveViewport(entry.descriptor)
      if (entry.ready) {
        postToCard(entry, {
          type: 'configure',
          config: { params: entry.descriptor.params, tokens: mergedTokens, viewport },
          localSec,
        })
      } else {
        entry.pendingConfigure = {
          params: entry.descriptor.params,
          tokens: mergedTokens,
          viewport,
          localSec,
        }
      }
    }
  }

  async function waitForEntryReady(entry: MountedMotionCard, timeoutMs = 1800): Promise<boolean> {
    if (entry.ready) return true
    return await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        const idx = entry.readyWaiters.indexOf(onReady)
        if (idx >= 0) entry.readyWaiters.splice(idx, 1)
        resolve(entry.ready)
      }, timeoutMs)
      const onReady = () => {
        clearTimeout(timer)
        resolve(true)
      }
      entry.readyWaiters.push(onReady)
    })
  }

  async function captureActiveCards(
    width: number,
    height: number,
    playheadUs?: number,
  ): Promise<readonly CapturedMotionCardLayer[]> {
    if (destroyed) return []
    const targetUs = playheadUs ?? lastPlayheadUs
    const active = syncPlayhead(targetUs)
    if (active.length === 0) return []

    const results: CapturedMotionCardLayer[] = []
    for (const item of active) {
      if (item.opacity <= 0.001) continue
      const entry = mounted.get(item.card.overlayId)
      if (!entry) continue
      const ready = await waitForEntryReady(entry)
      if (!ready || destroyed || !entry.iframe.contentWindow) continue

      const svgMarkup = await new Promise<string>((resolve, reject) => {
        const seq = postToCard(entry, {
          type: 'snapshot',
          width,
          height,
          localSec: item.localSec,
        })
        const timer = setTimeout(() => {
          pendingSnapshots.delete(seq)
          reject(new Error(t('动效卡 {{overlayId}} 抓帧超时', { overlayId: item.card.overlayId })))
        }, 2000)
        pendingSnapshots.set(seq, { resolve, reject, timer })
      }).catch(() => '')

      if (svgMarkup) {
        results.push({
          overlayId: item.card.overlayId,
          zIndex: item.card.zIndex ?? 0,
          opacity: item.opacity,
          svgMarkup,
        })
      }
    }
    return results.sort((a, b) => a.zIndex - b.zIndex)
  }

  function reparentTo(nextContainer: HTMLElement): void {
    if (destroyed) return
    moveElementPreservingState(nextContainer, layerRoot)
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    window.removeEventListener('message', onMessage)
    for (const pending of pendingSnapshots.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(t('动效卡层已销毁')))
    }
    pendingSnapshots.clear()
    for (const entry of mounted.values()) {
      entry.iframe.remove()
    }
    mounted.clear()
    layerRoot.remove()
  }

  return {
    element: layerRoot,
    setCards,
    syncPlayhead,
    configureCard,
    setGlobalTokens,
    captureActiveCards,
    reparentTo,
    destroy,
  }
}
