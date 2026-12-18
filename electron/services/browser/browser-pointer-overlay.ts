// SPDX-License-Identifier: MPL-2.0
import type { BrowserDebugger, BrowserDebuggerLease } from './browser-debugger'
import type { BrowserPointerState } from '@shared/browser/browserPresentation'
import {
  BUILTIN_CONTROL_OVERLAY_PRESETS,
  type ResolvedControlOverlayConfig,
} from '@shared/computer-use/controlOverlayTheme'

const DEFAULT_OVERLAY_CONFIG: ResolvedControlOverlayConfig = Object.freeze({
  enabled: true,
  lockInput: true,
  shieldStyle: 'warm-veil',
  theme: BUILTIN_CONTROL_OVERLAY_PRESETS['hbs-aurora'],
})

const RENDER_POINTER = `(payload) => {
  const size = 32;
  let state = globalThis.__hbsPointer;
  if (!payload) {
    if (state) {
      state.dispose?.();
      state.root.remove();
    }
    delete globalThis.__hbsPointer;
    return;
  }
  if (payload.kind === 'hint') {
    state?.showHint?.();
    return;
  }
  if (payload.kind === 'agent_window') {
    if (state) {
      state.agentInputUntil = performance.now() + payload.durationMs;
    }
    return;
  }
  if (payload.kind === 'config') {
    if (state) {
      state.overlay = payload.overlay;
      state.userWaiting = Boolean(payload.userWaiting);
      state.applyTheme();
    }
    return;
  }
  const value = payload.pointer;
  if (!state || !state.root.isConnected) {
    state?.dispose?.();
    const root = document.createElement('div');
    root.setAttribute('data-hbs-agent-pointer', '');
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict;';
    const shadow = root.attachShadow({ mode: 'closed' });

    const veil = document.createElement('div');
    veil.style.cssText = 'position:absolute;inset:0;pointer-events:none;opacity:0;transition:opacity 180ms ease;';

    const frame = document.createElement('div');
    frame.style.cssText = 'position:absolute;inset:0;pointer-events:none;box-sizing:border-box;border:2.4px solid #bc562f;';

    const shimmerWrap = document.createElement('div');
    shimmerWrap.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    const shimmerHost = document.createElement('div');
    shimmerHost.style.cssText = 'position:absolute;inset:0;pointer-events:none;box-sizing:border-box;padding:3.4px;overflow:hidden;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;';
    const shimmerBeam = document.createElement('div');
    shimmerBeam.style.cssText = 'position:absolute;left:50%;top:50%;width:220vmax;height:220vmax;margin-left:-110vmax;margin-top:-110vmax;will-change:transform;';
    shimmerHost.append(shimmerBeam);
    shimmerWrap.append(shimmerHost);

    const pill = document.createElement('div');
    pill.style.cssText = 'position:absolute;left:50%;top:16px;transform:translateX(-50%) translateY(-6px);opacity:0;pointer-events:none;display:flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;background:rgba(24,22,20,0.88);color:rgba(252,249,245,0.96);border:1px solid rgba(188,86,47,0.45);box-shadow:0 6px 20px rgba(0,0,0,0.24);font:500 12.5px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;letter-spacing:0.01em;white-space:nowrap;';
    const pillDot = document.createElement('span');
    pillDot.style.cssText = 'width:7px;height:7px;border-radius:50%;background:#bc562f;box-shadow:0 0 8px #bc562f;flex:none;';
    const pillText = document.createElement('span');
    pillText.textContent = '智能体正在操控此页面 · 按 Esc 或在顶栏暂停接管';
    pill.append(pillDot, pillText);

    const cursor = document.createElement('div');
    const body = document.createElement('div');
    cursor.style.cssText = 'position:absolute;left:0;top:0;width:' + size + 'px;height:' + size + 'px;will-change:transform;';
    body.style.cssText = 'width:' + size + 'px;height:' + size + 'px;transform-origin:16.666667% 12.5%;';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    for (const [attr, attrVal] of Object.entries({ width: String(size), height: String(size), viewBox: '0 0 24 24' })) {
      svg.setAttribute(attr, attrVal);
    }
    svg.style.cssText = 'display:block;overflow:visible;filter:drop-shadow(0 0 5px #bc562f70)';
    for (const [attr, attrVal] of Object.entries({ d: 'M4 3l15 7-6.5 1.8L10.7 18z', fill: '#bc562f', stroke: '#fff', 'stroke-width': '1.3', 'stroke-linejoin': 'round' })) {
      path.setAttribute(attr, attrVal);
    }
    svg.append(path);
    body.append(svg);
    cursor.append(body);
    shadow.append(veil, frame, shimmerWrap, pill, cursor);
    document.documentElement.append(root);

    const guardedEvents = ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'wheel', 'touchstart'];
    const onHumanInput = (event) => {
      if (!event.isTrusted) return;
      const cur = globalThis.__hbsPointer;
      if (!cur || !cur.overlay || !cur.overlay.lockInput || cur.userWaiting) return;
      if (performance.now() <= cur.agentInputUntil) return;
      if (event.cancelable) event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'pointerdown' || event.type === 'mousedown' || event.type === 'wheel' || event.type === 'touchstart' || event.type === 'contextmenu') {
        cur.showHint();
      }
    };
    for (const type of guardedEvents) {
      window.addEventListener(type, onHumanInput, { capture: true, passive: false });
    }

    state = globalThis.__hbsPointer = {
      root, shadow, veil, frame, shimmerWrap, shimmerHost, shimmerBeam, pill, pillDot, cursor, body, svg, path,
      point: null, sequence: -1, agentInputUntil: 0, lastHintAt: 0,
      overlay: payload.overlay, userWaiting: Boolean(payload.userWaiting),
      frameKey: '', shimmerKey: '', frameAnim: null, shimmerAnim: null, hintAnim: null,
      showHint() {
        const now = performance.now();
        if (now - this.lastHintAt < 280) return;
        this.lastHintAt = now;
        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        this.hintAnim?.cancel();
        this.hintAnim = this.pill.animate(
          reducedMotion
            ? [{ opacity: 0 }, { opacity: 1, offset: 0.06 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }]
            : [
                { opacity: 0, transform: 'translateX(-50%) translateY(-6px)' },
                { opacity: 1, transform: 'translateX(-50%) translateY(0px)', offset: 0.08 },
                { opacity: 1, transform: 'translateX(-50%) translateY(0px)', offset: 0.82 },
                { opacity: 0, transform: 'translateX(-50%) translateY(-4px)' },
              ],
          { duration: 2400, easing: 'ease-out', fill: 'forwards' },
        );
      },
      applyTheme() {
        const ov = this.overlay;
        if (!ov || !ov.theme) return;
        const th = ov.theme;
        const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const visualEnabled = Boolean(ov.enabled);
        const veilVisible = Boolean(ov.lockInput && !this.userWaiting && ov.shieldStyle === 'warm-veil' && th.veilOpacity > 0.001);
        this.veil.style.backgroundColor = th.veilColor;
        this.veil.style.opacity = veilVisible ? String(th.veilOpacity) : '0';

        const isStaticMinimal = th.shimmerIntensity <= 0.01 && th.breathingPeriodMs <= 0;
        this.frame.style.display = visualEnabled ? 'block' : 'none';
        this.frame.style.borderWidth = isStaticMinimal ? '1.6px' : '2.4px';
        this.frame.style.borderColor = th.primaryColor;
        this.frame.style.borderImage = isStaticMinimal
          ? 'none'
          : 'linear-gradient(135deg, ' + th.primaryColor + 'd8 0%, ' + th.activeColor + 'f0 32%, ' + th.primaryColor + 'e6 68%, ' + th.activeColor + 'dc 100%) 1';
        this.frame.style.boxShadow = 'inset 0 0 ' + th.glowRadiusPx + 'px ' + th.primaryColor + '6b, inset 0 0 ' + Math.max(3, Math.round(th.glowRadiusPx * 0.42)) + 'px ' + th.activeColor + '48';
        const nextFrameKey = visualEnabled && !reducedMotion && th.breathingPeriodMs > 0
          ? String(th.breathingPeriodMs)
          : '';
        if (this.frameKey !== nextFrameKey) {
          this.frameKey = nextFrameKey;
          this.frameAnim?.cancel();
          this.frameAnim = nextFrameKey
            ? this.frame.animate(
                [{ opacity: 0.68 }, { opacity: 0.98 }, { opacity: 0.68 }],
                { duration: th.breathingPeriodMs, iterations: Infinity, easing: 'ease-in-out' },
              )
            : null;
        }

        const shimmerActive = visualEnabled && !reducedMotion && th.shimmerIntensity > 0.01 && th.shimmerPeriodMs > 0;
        this.shimmerWrap.style.display = shimmerActive ? 'block' : 'none';
        this.shimmerWrap.style.opacity = String(Math.min(1, Math.max(0, th.shimmerIntensity)));
        this.shimmerWrap.style.filter = 'drop-shadow(0 0 ' + Math.max(6, Math.round(th.glowRadiusPx * 0.55)) + 'px ' + th.activeColor + 'cc)';
        this.shimmerBeam.style.background = 'conic-gradient(from 0deg, transparent 0deg, ' + th.primaryColor + ' 18deg, ' + th.activeColor + ' 42deg, #fffaf0f5 58deg, ' + th.activeColor + ' 72deg, transparent 102deg, transparent 180deg, ' + th.primaryColor + ' 198deg, ' + th.activeColor + ' 222deg, #fffaf0e0 238deg, ' + th.activeColor + ' 252deg, transparent 282deg)';
        const nextShimmerKey = shimmerActive ? String(th.shimmerPeriodMs) : '';
        if (this.shimmerKey !== nextShimmerKey) {
          this.shimmerKey = nextShimmerKey;
          this.shimmerAnim?.cancel();
          this.shimmerAnim = nextShimmerKey
            ? this.shimmerBeam.animate(
                [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
                { duration: th.shimmerPeriodMs, iterations: Infinity, easing: 'linear' },
              )
            : null;
        }

        this.cursor.style.display = visualEnabled ? 'block' : 'none';
        this.svg.style.filter = 'drop-shadow(0 0 5px ' + th.cursorColor + '70)';
        this.path.setAttribute('fill', th.cursorColor);
        this.pillDot.style.backgroundColor = th.primaryColor;
        this.pillDot.style.boxShadow = '0 0 8px ' + th.primaryColor;
        this.pill.style.borderColor = th.primaryColor + '66';
      },
      dispose() {
        for (const type of guardedEvents) {
          window.removeEventListener(type, onHumanInput, true);
        }
        this.frameAnim?.cancel();
        this.shimmerAnim?.cancel();
        this.hintAnim?.cancel();
      },
    };
  }
  state.overlay = payload.overlay;
  state.userWaiting = Boolean(payload.userWaiting);
  state.applyTheme();
  if (payload.grantAgentWindowMs > 0) {
    state.agentInputUntil = Math.max(state.agentInputUntil, performance.now() + payload.grantAgentWindowMs);
  }
  if (!value || value.sequence <= state.sequence) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const previous = state.point;
  const next = { x: value.x - size / 6, y: value.y - size / 8 };
  state.cursor.style.transform = 'translate(' + next.x + 'px,' + next.y + 'px)';
  const cursorHex = state.overlay?.theme?.cursorColor || '#bc562f';
  if (!reduced && previous && state.overlay?.enabled !== false) {
    state.move?.cancel();
    state.move = state.cursor.animate(
      [{ transform: 'translate(' + previous.x + 'px,' + previous.y + 'px)' }, { transform: state.cursor.style.transform }],
      { duration: 110, easing: 'ease-out' },
    );
    const dx = next.x - previous.x, dy = next.y - previous.y, distance = Math.hypot(dx, dy);
    if (distance > 12) {
      const trail = document.createElement('div');
      trail.style.cssText = 'position:absolute;pointer-events:none;left:' + previous.x + 'px;top:' + previous.y + 'px;width:' + distance + 'px;height:6px;border-radius:3px;transform-origin:0 50%;transform:rotate(' + Math.atan2(dy, dx) + 'rad);background:linear-gradient(90deg,transparent,' + cursorHex + '60);filter:blur(1.5px);';
      state.shadow.insertBefore(trail, state.cursor);
      const animation = trail.animate([{ opacity: 0.6 }, { opacity: 0 }], { duration: 240 });
      animation.onfinish = () => trail.remove();
    }
  }
  if (!reduced && state.overlay?.enabled !== false && (value.action === 'click' || value.action === 'double_click')) {
    state.sway?.cancel();
    state.sway = state.body.animate(
      [{ transform: 'rotate(0deg)' }, { transform: 'rotate(-6deg)', offset: 0.4 }, { transform: 'rotate(3deg)', offset: 0.75 }, { transform: 'rotate(0deg)' }],
      { duration: 220, easing: 'ease-in-out' },
    );
  }
  state.point = next;
  state.sequence = value.sequence;
}`

/** A document-scoped CDP world prevents a late coordinate from painting in a new document. */
export class BrowserPointerOverlay {
  private lease: BrowserDebuggerLease | null = null
  private contextId: number | undefined
  private pending: { pointer: BrowserPointerState; paint: boolean; grantAgentInputMs: number } | null = null
  private flushing: Promise<void> | undefined
  private closed = false
  private overlayConfig: ResolvedControlOverlayConfig = DEFAULT_OVERLAY_CONFIG
  private userWaiting = false
  private agentWindowExpiresAt = 0

  constructor(
    private readonly debuggerOwner: BrowserDebugger,
    private readonly current: (revision: number) => boolean,
    initialOverlay?: ResolvedControlOverlayConfig,
    initialUserWaiting = false,
  ) {
    if (initialOverlay) this.overlayConfig = initialOverlay
    this.userWaiting = initialUserWaiting
  }

  show(pointer: BrowserPointerState, paint = false, grantAgentInputMs = 0): Promise<void> {
    if (this.closed) return Promise.resolve()
    const mergedGrant = Math.max(this.pending?.grantAgentInputMs ?? 0, grantAgentInputMs)
    this.pending = { pointer, paint, grantAgentInputMs: mergedGrant }
    if (mergedGrant > 0) {
      this.agentWindowExpiresAt = Math.max(this.agentWindowExpiresAt, Date.now() + mergedGrant - 200)
    }
    this.flushing ??= this.flush().finally(() => {
      this.flushing = undefined
      if (this.pending && !this.closed) {
        void this.show(this.pending.pointer, this.pending.paint, this.pending.grantAgentInputMs)
      }
    })
    return this.flushing
  }

  async syncOverlayState(config: ResolvedControlOverlayConfig, userWaiting: boolean): Promise<void> {
    this.overlayConfig = config
    this.userWaiting = userWaiting
    if (this.closed || !this.lease || this.contextId === undefined) return
    const payload = { kind: 'config' as const, overlay: config, userWaiting }
    await this.lease.send('Runtime.evaluate', {
      expression: '(' + RENDER_POINTER + ')(' + JSON.stringify(payload) + ')',
      contextId: this.contextId,
      silent: true,
    }).catch(() => {})
  }

  async ensureAgentInputWindow(durationMs = 1_200): Promise<void> {
    if (this.closed || !this.overlayConfig.lockInput || this.userWaiting) return
    if (this.flushing) {
      await this.flushing.catch(() => {})
    }
    if (Date.now() + 280 < this.agentWindowExpiresAt) return
    if (!this.lease || this.contextId === undefined) return
    this.agentWindowExpiresAt = Date.now() + Math.max(0, durationMs - 200)
    const payload = { kind: 'agent_window' as const, durationMs }
    await this.lease.send('Runtime.evaluate', {
      expression: '(' + RENDER_POINTER + ')(' + JSON.stringify(payload) + ')',
      contextId: this.contextId,
      silent: true,
    }).catch(() => {})
  }

  async expireAgentInputWindow(): Promise<void> {
    this.agentWindowExpiresAt = 0
    if (this.closed || !this.lease || this.contextId === undefined) return
    const payload = { kind: 'agent_window' as const, durationMs: 45 }
    await this.lease.send('Runtime.evaluate', {
      expression: '(' + RENDER_POINTER + ')(' + JSON.stringify(payload) + ')',
      contextId: this.contextId,
      silent: true,
    }).catch(() => {})
  }

  async notifyBlockedInput(): Promise<void> {
    if (this.closed || !this.lease || this.contextId === undefined) return
    const payload = { kind: 'hint' as const }
    await this.lease.send('Runtime.evaluate', {
      expression: '(' + RENDER_POINTER + ')(' + JSON.stringify(payload) + ')',
      contextId: this.contextId,
      silent: true,
    }).catch(() => {})
  }

  private async flush() {
    try {
      this.lease ??= await this.debuggerOwner.acquire(undefined, () => {
        this.contextId = undefined
        this.lease = null
        this.agentWindowExpiresAt = 0
      })
      if (this.closed) {
        await this.lease.release()
        this.lease = null
        return
      }
      while (this.pending && !this.closed) {
        const { pointer: value, paint, grantAgentInputMs } = this.pending
        this.pending = null
        if (!this.current(value.documentRevision)) continue
        if (this.contextId === undefined) {
          const tree = await this.lease.send('Page.getFrameTree') as { frameTree: { frame: { id: string } } }
          const world = await this.lease.send('Page.createIsolatedWorld', {
            frameId: tree.frameTree.frame.id,
            worldName: 'hbs-agent-pointer',
          }) as { executionContextId: number }
          if (!this.current(value.documentRevision)) continue
          this.contextId = world.executionContextId
        }
        const payload = {
          kind: 'pointer' as const,
          pointer: value,
          overlay: this.overlayConfig,
          userWaiting: this.userWaiting,
          grantAgentWindowMs: grantAgentInputMs,
        }
        // Give a visible native page one painted frame before dispatching input
        // that may replace its document. Hidden work never waits on animation.
        const expression = '(' + RENDER_POINTER + ')(' + JSON.stringify(payload) + ');'
          + (paint ? 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))' : 'undefined')
        await this.lease.send('Runtime.evaluate', {
          expression,
          contextId: this.contextId,
          silent: true,
          awaitPromise: paint,
        })
      }
    } catch {
      this.contextId = undefined
      this.pending = null
      this.agentWindowExpiresAt = 0
      /* A navigation or closed debugger must not block the real action. */
    }
  }

  /** Keep the input listeners and the control lease in place during model capture. */
  async setCaptureHidden(hidden: boolean) {
    if (hidden) await this.flushing
    if (!this.lease || this.contextId === undefined) return
    await this.lease.send('Runtime.evaluate', {
      contextId: this.contextId, silent: true,
      expression: `globalThis.__hbsPointer?.root.style.setProperty('visibility', '${hidden ? 'hidden' : ''}')`,
    })
  }

  async hide() {
    this.pending = null
    this.agentWindowExpiresAt = 0
    const lease = this.lease, contextId = this.contextId
    this.contextId = undefined
    if (lease && contextId !== undefined) {
      await lease.send('Runtime.evaluate', {
        expression: '(' + RENDER_POINTER + ')(null)',
        contextId,
        silent: true,
      }).catch(() => {})
    }
  }

  async close() {
    this.closed = true
    await this.hide()
    const lease = this.lease
    this.lease = null
    await lease?.release()
  }
}
