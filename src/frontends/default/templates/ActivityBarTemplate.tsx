// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Clock3, Download, RefreshCw, X } from 'lucide-react';
import { AnchoredPopup } from '@/components/ui/AnchoredPopup';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type * as React from 'react';
import './ActivityBarTemplate.css';

const DRAG_THRESHOLD_PX = 5;

export type ActivityBarExtensionEntry = {
  id: string;
  label: string;
  node: React.ReactNode;
};

export type ActivityBarTemplateValues = {
  preparePage?: (page: 'agent' | 'plugins' | 'help' | 'settings') => void;
  "tipChat"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goChat"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railChatColor"?: string | number;
  "railChatBg"?: string | number;
  "railChatOn"?: boolean;
  "showPlan"?: boolean;
  "tipPlan"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goPlan"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railPlanColor"?: string | number;
  "railPlanBg"?: string | number;
  "isPlan"?: boolean;
  "showDocuments"?: boolean;
  "tipDocs"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goDocs"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railDocsColor"?: string | number;
  "railDocsBg"?: string | number;
  "isDocs"?: boolean;
  "tipAgentNav"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goAgent"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "agentButtonRef"?: React.Ref<HTMLButtonElement>;
  "railAgentColor"?: string | number;
  "railAgentBg"?: string | number;
  "isAgent"?: boolean;
  "tipPluginsNav"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goPlugins"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railPluginsColor"?: string | number;
  "railPluginsBg"?: string | number;
  "isPlugins"?: boolean;
  goHelp?: () => void;
  helpActive?: boolean;
  "updOn"?: boolean;
  "updAria"?: boolean | string | number;
  "tipUpd"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "toggleUpdMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "updColor"?: string | number;
  "updBtnBg"?: string | number;
  "updDownloading"?: boolean;
  "updArc"?: string | number;
  "updPct"?: React.ReactNode;
  "updReady"?: boolean;
  updWaiting?: boolean;
  updClose?: () => void;
  updChange?: () => void;
  updCancel?: () => void;
  "updMenuOpen"?: boolean;
  "updTitle"?: React.ReactNode;
  "updNote"?: React.ReactNode;
  "updRestart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipSetNav"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "goSettings"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railSetColor"?: string | number;
  "railSetBg"?: string | number;
  "isSettings"?: boolean;
  "side"?: 'left' | 'right';
  "primaryOrder"?: readonly string[];
  "onReorderPrimary"?: (orderedIds: string[]) => void;
};

export interface ActivityBarTemplateSlots {
  ExtensionActions?: React.ReactNode;
  ExtensionEntries?: readonly ActivityBarExtensionEntry[];
}

interface ActivePointerDrag {
  pointerId: number;
  itemId: string;
  label: string;
  fromIndex: number;
  startY: number;
  latestClientY: number;
  lastDy: number;
  moved: boolean;
  insertSlot: number;
  orderedIds: readonly string[];
  captureEl: HTMLElement;
}

function isReducedMotionPreferred(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.hbsReducedMotion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

function moveArrayItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

function sortPrimaryEntries(
  items: readonly ActivityBarExtensionEntry[],
  savedOrder?: readonly string[],
): ActivityBarExtensionEntry[] {
  if (items.length <= 1 || !savedOrder?.length) return [...items];
  const byId = new Map<string, ActivityBarExtensionEntry>();
  for (const item of items) {
    byId.set(item.id, item);
  }
  const ordered: ActivityBarExtensionEntry[] = [];
  const placed = new Set<string>();
  for (const rawId of savedOrder) {
    const id = rawId.trim();
    if (!id || placed.has(id)) continue;
    const found = byId.get(id);
    if (!found) continue;
    placed.add(id);
    ordered.push(found);
  }
  for (const item of items) {
    if (placed.has(item.id)) continue;
    placed.add(item.id);
    ordered.push(item);
  }
  return ordered;
}

export function ActivityBarTemplate({
  values,
  slots = {}
}: {
  values: ActivityBarTemplateValues;
  slots?: ActivityBarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const updateButtonRef = useRef<HTMLButtonElement | null>(null);
  const primaryListRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActivePointerDrag | null>(null);
  const suppressClickIdRef = useRef<string | null>(null);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFlipRectsRef = useRef<Map<string, number> | null>(null);
  const focusFrameRef = useRef<number | null>(null);

  const [lifted, setLifted] = useState<{ id: string; dy: number } | null>(null);
  const [dropMarker, setDropMarker] = useState<{ left: number; top: number } | null>(null);
  const [liveStatus, setLiveStatus] = useState('');

  const pluginsLabel = uiText('插件');

  const builtinEntries: ActivityBarExtensionEntry[] = [
    {
      id: 'builtin:chat',
      label: 'Chat',
      node: (
        <button type="button" aria-label="Chat" onMouseEnter={values.tipChat?.enter} onMouseLeave={values.tipChat?.leave} onClick={values.goChat} className={["hbs-activitybar-1"].filter(Boolean).join(' ')} style={{
          "position": "relative",
          "width": "34px",
          "height": "34px",
          "borderRadius": "8px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.railChatColor,
          "background": values.railChatBg
        } as CSSProperties}>
          {Boolean(values.railChatOn) && <>
            <div style={{
              "position": "absolute",
              ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
              "top": "9px",
              "width": "2.5px",
              "height": "16px",
              "borderRadius": "2px",
              "background": "var(--accent)"
            } as CSSProperties} />
          </>}
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </button>
      ),
    },
    ...(Boolean(values.showPlan)
      ? [{
          id: 'builtin:plan',
          label: 'Plan',
          node: (
            <button type="button" aria-label="Plan" onMouseEnter={values.tipPlan?.enter} onMouseLeave={values.tipPlan?.leave} onClick={values.goPlan} className={["hbs-activitybar-2"].filter(Boolean).join(' ')} style={{
              "position": "relative",
              "width": "34px",
              "height": "34px",
              "borderRadius": "8px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": values.railPlanColor,
              "background": values.railPlanBg
            } as CSSProperties}>
              {Boolean(values.isPlan) && <>
                <div style={{
                  "position": "absolute",
                  ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
                  "top": "9px",
                  "width": "2.5px",
                  "height": "16px",
                  "borderRadius": "2px",
                  "background": "var(--accent)"
                } as CSSProperties} />
              </>}
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <rect x="8" y="2" width="8" height="4" rx="1" />
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                <path d="M12 11h4" />
                <path d="M12 16h4" />
                <path d="M8 11h.01" />
                <path d="M8 16h.01" />
              </svg>
            </button>
          ),
        }]
      : []),
    ...(Boolean(values.showDocuments)
      ? [{
          id: 'builtin:docs',
          label: 'Documents',
          node: (
            <button type="button" aria-label="Documents" onMouseEnter={values.tipDocs?.enter} onMouseLeave={values.tipDocs?.leave} onClick={values.goDocs} className={["hbs-activitybar-3"].filter(Boolean).join(' ')} style={{
              "position": "relative",
              "width": "34px",
              "height": "34px",
              "borderRadius": "8px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": values.railDocsColor,
              "background": values.railDocsBg
            } as CSSProperties}>
              {Boolean(values.isDocs) && <>
                <div style={{
                  "position": "absolute",
                  ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
                  "top": "9px",
                  "width": "2.5px",
                  "height": "16px",
                  "borderRadius": "2px",
                  "background": "var(--accent)"
                } as CSSProperties} />
              </>}
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
                <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
              </svg>
            </button>
          ),
        }]
      : []),
    {
      id: 'builtin:agent',
      label: 'Agent',
      node: (
        <button ref={values.agentButtonRef} type="button" aria-label="Agent" onPointerEnter={() => values.preparePage?.('agent')} onFocus={() => values.preparePage?.('agent')}
          onMouseEnter={values.tipAgentNav?.enter} onMouseLeave={values.tipAgentNav?.leave} onClick={values.goAgent} className={["hbs-activitybar-4"].filter(Boolean).join(' ')} style={{
          "position": "relative",
          "width": "34px",
          "height": "34px",
          "borderRadius": "8px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.railAgentColor,
          "background": values.railAgentBg
        } as CSSProperties}>
          {Boolean(values.isAgent) && <>
            <div style={{
              "position": "absolute",
              ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
              "top": "9px",
              "width": "2.5px",
              "height": "16px",
              "borderRadius": "2px",
              "background": "var(--accent)"
            } as CSSProperties} />
          </>}
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 7V4.5" />
            <circle cx="12" cy="3.5" r="1" />
            <rect x="4" y="7" width="16" height="13" rx="4" />
            <path d="M2 12.5v2.5" />
            <path d="M22 12.5v2.5" />
            <path d="M9.2 12.5v2" />
            <path d="M14.8 12.5v2" />
          </svg>
        </button>
      ),
    },
    {
      id: 'builtin:plugins',
      label: pluginsLabel,
      node: (
        <button type="button" aria-label={pluginsLabel} onPointerEnter={() => values.preparePage?.('plugins')} onFocus={() => values.preparePage?.('plugins')}
          onMouseEnter={values.tipPluginsNav?.enter} onMouseLeave={values.tipPluginsNav?.leave} onClick={values.goPlugins} className={["hbs-activitybar-plugins"].filter(Boolean).join(' ')} style={{
          "position": "relative",
          "width": "34px",
          "height": "34px",
          "borderRadius": "8px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.railPluginsColor ?? "var(--text-tertiary)",
          "background": values.railPluginsBg ?? "transparent"
        } as CSSProperties}>
          {Boolean(values.isPlugins) && <>
            <div style={{
              "position": "absolute",
              ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
              "top": "9px",
              "width": "2.5px",
              "height": "16px",
              "borderRadius": "2px",
              "background": "var(--accent)"
            } as CSSProperties} />
          </>}
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.5 6.5v-1a2 2 0 1 1 4 0v1h3a2 2 0 0 1 2 2V11h1a2 2 0 1 1 0 4h-1v3.5a2 2 0 0 1-2 2h-10a2 2 0 0 1-2-2V15a2 2 0 1 0 0-4V8.5a2 2 0 0 1 2-2h3z" />
          </svg>
        </button>
      ),
    },
  ];

  const allPrimaryEntries = [...builtinEntries, ...(slots.ExtensionEntries ?? [])];
  const orderedEntries = sortPrimaryEntries(allPrimaryEntries, values.primaryOrder);
  const orderedIds = orderedEntries.map((entry) => entry.id);
  const orderedSignature = orderedIds.join('|');
  const canReorder = Boolean(values.onReorderPrimary) && orderedEntries.length > 1;

  const announceOnce = useCallback((message: string) => {
    if (announceTimerRef.current !== null) {
      clearTimeout(announceTimerRef.current);
      announceTimerRef.current = null;
    }
    setLiveStatus('');
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      setLiveStatus(message);
    }, 30);
  }, []);

  const stopDragVisuals = useCallback(() => {
    if (typeof document !== 'undefined') {
      delete document.documentElement.dataset.hbsActivityBarReordering;
    }
    setLifted(null);
    setDropMarker(null);
  }, []);

  const recordPreMoveRects = useCallback(() => {
    if (isReducedMotionPreferred()) {
      pendingFlipRectsRef.current = null;
      return;
    }
    const container = primaryListRef.current;
    if (!container) return;
    const rects = new Map<string, number>();
    for (const child of Array.from(container.children)) {
      if (!(child instanceof HTMLElement)) continue;
      const id = child.dataset.reorderId;
      if (!id) continue;
      rects.set(id, child.getBoundingClientRect().top);
    }
    pendingFlipRectsRef.current = rects;
  }, []);

  useLayoutEffect(() => {
    const previousRects = pendingFlipRectsRef.current;
    pendingFlipRectsRef.current = null;
    if (!previousRects || isReducedMotionPreferred()) return;
    const container = primaryListRef.current;
    if (!container) return;
    for (const child of Array.from(container.children)) {
      if (!(child instanceof HTMLElement)) continue;
      const id = child.dataset.reorderId;
      if (!id) continue;
      const oldTop = previousRects.get(id);
      if (oldTop === undefined) continue;
      const deltaY = oldTop - child.getBoundingClientRect().top;
      if (Math.abs(deltaY) < 1 || typeof child.animate !== 'function') continue;
      child.animate(
        [{ translate: `0 ${deltaY}px` }, { translate: '0 0' }],
        { duration: 170, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }
  }, [orderedSignature]);

  const suppressTrailingClick = useCallback((itemId: string) => {
    suppressClickIdRef.current = itemId;
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickTimerRef.current = null;
      if (suppressClickIdRef.current === itemId) {
        suppressClickIdRef.current = null;
      }
    }, 80);
  }, []);

  const cancelActiveDrag = useCallback((announceCancel: boolean) => {
    const session = dragRef.current;
    if (!session) return;
    dragRef.current = null;
    try { session.captureEl.releasePointerCapture?.(session.pointerId); } catch { /* noop */ }
    stopDragVisuals();
    if (session.moved) {
      suppressTrailingClick(session.itemId);
      if (announceCancel) {
        announceOnce(uiText('已取消顺序调整'));
      }
    }
  }, [announceOnce, stopDragVisuals, suppressTrailingClick, uiText]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const session = dragRef.current;
      if (!session || event.key !== 'Escape') return;
      if (!session.moved) {
        dragRef.current = null;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      cancelActiveDrag(true);
    };
    const onBlur = () => {
      if (dragRef.current) cancelActiveDrag(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [cancelActiveDrag]);

  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) clearTimeout(suppressClickTimerRef.current);
    if (announceTimerRef.current !== null) clearTimeout(announceTimerRef.current);
    if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
    dragRef.current = null;
    stopDragVisuals();
  }, [stopDragVisuals]);

  const evaluateDropSpot = useCallback((session: ActivePointerDrag) => {
    const container = primaryListRef.current;
    if (!container) return;
    const children = Array.from(container.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.reorderId),
    );
    if (children.length <= 1) {
      session.insertSlot = session.fromIndex;
      setDropMarker(null);
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const layoutRects = children.map((child, idx) => {
      const rect = child.getBoundingClientRect();
      if (idx === session.fromIndex) {
        const top = rect.top - session.lastDy;
        const bottom = rect.bottom - session.lastDy;
        return {
          top,
          bottom,
          height: rect.height,
          midY: top + rect.height / 2,
        };
      }
      return {
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        midY: rect.top + rect.height / 2,
      };
    });

    const rawDy = session.latestClientY - session.startY;
    const originRect = layoutRects[session.fromIndex];
    const clampedDy = originRect && containerRect.height > 0 && originRect.height > 0
      ? Math.max(containerRect.top - originRect.top - 6, Math.min(rawDy, containerRect.bottom - originRect.bottom + 6))
      : rawDy;
    session.lastDy = clampedDy;
    setLifted({ id: session.itemId, dy: clampedDy });

    const clampedY = containerRect.height > 0
      ? Math.max(containerRect.top - 8, Math.min(session.latestClientY, containerRect.bottom + 8))
      : session.latestClientY;

    let slot = layoutRects.length;
    for (let idx = 0; idx < layoutRects.length; idx += 1) {
      if (clampedY < layoutRects[idx]!.midY) {
        slot = idx;
        break;
      }
    }
    session.insertSlot = slot;

    if (slot === session.fromIndex || slot === session.fromIndex + 1) {
      setDropMarker(null);
      return;
    }

    const prevRect = slot > 0 ? layoutRects[slot - 1] : undefined;
    const nextRect = slot < layoutRects.length ? layoutRects[slot] : undefined;
    const markerY = prevRect && nextRect
      ? (prevRect.bottom + nextRect.top) / 2
      : prevRect
        ? prevRect.bottom + 2
        : (nextRect?.top ?? containerRect.top) - 2;
    const markerLeft = Math.round(containerRect.left + Math.max(0, (containerRect.width - 26) / 2));
    setDropMarker({ left: markerLeft, top: Math.round(markerY) });
  }, []);

  const handleSlotPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    entry: ActivityBarExtensionEntry,
    index: number,
  ) => {
    if (!canReorder || event.button !== 0 || dragRef.current) return;
    dragRef.current = {
      pointerId: event.pointerId,
      itemId: entry.id,
      label: entry.label,
      fromIndex: index,
      startY: event.clientY,
      latestClientY: event.clientY,
      lastDy: 0,
      moved: false,
      insertSlot: index,
      orderedIds,
      captureEl: event.currentTarget,
    };
  };

  const handleSlotPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    session.latestClientY = event.clientY;
    if (!session.moved) {
      if (Math.abs(event.clientY - session.startY) < DRAG_THRESHOLD_PX) return;
      session.moved = true;
      try { session.captureEl.setPointerCapture?.(event.pointerId); } catch { /* noop */ }
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.hbsActivityBarReordering = '1';
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('hbs:activity-bar-drag-start'));
      }
    }
    evaluateDropSpot(session);
  };

  const finishPointerDrag = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try { session.captureEl.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
    stopDragVisuals();
    if (!session.moved) return;

    suppressTrailingClick(session.itemId);
    if (!commit || !values.onReorderPrimary) return;

    const targetIndex = session.insertSlot > session.fromIndex ? session.insertSlot - 1 : session.insertSlot;
    if (targetIndex === session.fromIndex || targetIndex < 0 || targetIndex >= session.orderedIds.length) return;

    const reordered = moveArrayItem(session.orderedIds, session.fromIndex, targetIndex);
    recordPreMoveRects();
    values.onReorderPrimary(reordered);
    announceOnce(
      uiText('已将 {{name}} 移至第 {{pos}} 位（共 {{total}} 项）', {
        name: session.label,
        pos: targetIndex + 1,
        total: reordered.length,
      }),
    );
  };

  const handleSlotClickCapture = (event: ReactMouseEvent<HTMLDivElement>, itemId: string) => {
    if (suppressClickIdRef.current !== itemId) return;
    suppressClickIdRef.current = null;
    event.preventDefault();
    event.stopPropagation();
  };

  const commitKeyboardMove = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    entry: ActivityBarExtensionEntry,
    index: number,
  ) => {
    if (!canReorder || !values.onReorderPrimary) return;
    const delta = event.key === 'ArrowUp' ? -1 : 1;
    const targetIndex = index + delta;
    event.preventDefault();
    event.stopPropagation();
    if (targetIndex < 0 || targetIndex >= orderedIds.length) return;

    const focusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const reordered = moveArrayItem(orderedIds, index, targetIndex);
    recordPreMoveRects();
    values.onReorderPrimary(reordered);
    announceOnce(
      uiText('已将 {{name}} 移至第 {{pos}} 位（共 {{total}} 项）', {
        name: entry.label,
        pos: targetIndex + 1,
        total: reordered.length,
      }),
    );
    if (focusedEl) {
      if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = requestAnimationFrame(() => {
        focusFrameRef.current = null;
        if (focusedEl.isConnected) {
          focusedEl.focus({ preventScroll: true });
        }
      });
    }
  };

  const handleSlotKeyDownCapture = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    entry: ActivityBarExtensionEntry,
    index: number,
  ) => {
    if (!canReorder || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const isExplicitChord = (event.altKey && event.shiftKey) || (event.ctrlKey && event.shiftKey);
    if (!isExplicitChord) return;
    commitKeyboardMove(event, entry, index);
  };

  const handleSlotKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    entry: ActivityBarExtensionEntry,
    index: number,
  ) => {
    if (!canReorder || event.defaultPrevented || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const isPlainAltChord = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (!isPlainAltChord) return;
    commitKeyboardMove(event, entry, index);
  };

  const reduceMotion = isReducedMotionPreferred();

  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：母版 Q2 起功能轨多一颗 Design（railDesignOn / goDesign），C4 定了基础版不做，这里不转。 */}
    <div data-screen-label="功能轨" style={{
      "width": "46px",
      "flex": "none",
      "display": "flex",
      "flexDirection": "column",
      "alignItems": "center",
      "padding": "4px 0 8px",
      "gap": "2px"
    } as CSSProperties}>
      <div
        ref={primaryListRef}
        data-hbs-activitybar-primary="true"
        className="hbs-activitybar-primary-list"
      >
        {orderedEntries.map((entry, index) => {
          const isLifted = lifted?.id === entry.id;
          return (
            <div
              key={entry.id}
              data-reorder-id={entry.id}
              data-lifted={isLifted ? 'true' : undefined}
              className="hbs-activitybar-item-slot"
              style={isLifted ? {
                translate: `0 ${lifted.dy}px`,
                scale: reduceMotion ? undefined : '1.04',
              } : undefined}
              onPointerDown={(event) => handleSlotPointerDown(event, entry, index)}
              onPointerMove={handleSlotPointerMove}
              onPointerUp={(event) => finishPointerDrag(event, true)}
              onPointerCancel={(event) => finishPointerDrag(event, false)}
              onLostPointerCapture={(event) => finishPointerDrag(event, false)}
              onClickCapture={(event) => handleSlotClickCapture(event, entry.id)}
              onKeyDownCapture={(event) => handleSlotKeyDownCapture(event, entry, index)}
              onKeyDown={(event) => handleSlotKeyDown(event, entry, index)}
            >
              {entry.node}
            </div>
          );
        })}
      </div>
      {!slots.ExtensionEntries && slots.ExtensionActions}
      {dropMarker && (
        <div
          aria-hidden="true"
          data-hbs-activitybar-drop-marker="true"
          className="hbs-activitybar-drop-marker"
          style={{ left: `${dropMarker.left}px`, top: `${dropMarker.top}px` }}
        />
      )}
      <p role="status" aria-live="polite" className="hbs-activitybar-sr-status">
        {liveStatus}
      </p>
      <div style={{
        "flex": "1"
      } as CSSProperties} />
      {values.updOn && <div data-hbs-upd-menu-root="true">
        <button ref={updateButtonRef} type="button" aria-label={String(values.updAria ?? uiText("软件更新"))} aria-expanded={!!values.updMenuOpen}
          onMouseEnter={values.tipUpd?.enter} onMouseLeave={values.tipUpd?.leave} onClick={values.toggleUpdMenu}
          className="hbs-activitybar-5 hbs-update-icon" style={{ color: values.updColor, background: values.updBtnBg } as CSSProperties}>
          {values.updDownloading && (values.updPct ? <>
            <svg aria-hidden="true" width="22" height="22" viewBox="0 0 22 22" fill="none">
              <circle cx="11" cy="11" r="9" stroke="var(--border-strong)" strokeWidth="2" />
              <circle cx="11" cy="11" r="9" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" transform="rotate(-90 11 11)" strokeDasharray={values.updArc} />
            </svg>
            <span>{values.updPct}</span>
          </> : <Download size={18} strokeWidth={1.6} aria-hidden="true" />)}
          {values.updReady && <RefreshCw size={18} strokeWidth={1.6} aria-hidden="true" />}
          {values.updWaiting && <Clock3 size={18} strokeWidth={1.7} aria-hidden="true" />}
          {(values.updReady || values.updWaiting) && <i aria-hidden="true" data-waiting={values.updWaiting} />}
        </button>
        {values.updMenuOpen && <AnchoredPopup className="hbs-update-popup" role="region" aria-label={String(values.updTitle ?? uiText("软件更新"))}
          onDismiss={values.updClose} side="top" style={{ width: 260, ...(values.side === 'right' ? { right: 40 } : { left: 40 }) }}>
          <div className="hbs-update-header">
            <strong>{values.updTitle}</strong>
            <button type="button" aria-label={uiText("收起")} onClick={() => {
              values.updClose?.(); updateButtonRef.current?.focus({ preventScroll: true });
            }}><X size={15} aria-hidden="true" /></button>
          </div>
          {values.updNote && <p role="status">{values.updNote}</p>}
          {values.updDownloading && values.updPct && <div className="hbs-update-progress" role="progressbar"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number.parseInt(String(values.updPct), 10)}
            aria-label={String(values.updTitle)}>
            <div style={{ width: String(values.updPct) }} />
          </div>}
          {values.updReady && <button type="button" className="hbs-activitybar-6" onClick={event => {
            updateButtonRef.current?.focus({ preventScroll: true }); values.updRestart?.(event);
          }}>
            {uiText("重启并更新")}
          </button>}
          {values.updWaiting && <div className="hbs-update-actions">
            <button type="button" onClick={() => {
              updateButtonRef.current?.focus({ preventScroll: true }); values.updCancel?.();
            }}>{uiText("撤销安排")}</button>
            <button type="button" onClick={() => {
              updateButtonRef.current?.focus({ preventScroll: true }); values.updChange?.();
            }}>{uiText("更改")}</button>
          </div>}
        </AnchoredPopup>}
      </div>}
      {values.goHelp && <button type="button" className="hbs-rail-help" data-side={values.side} aria-current={values.helpActive ? 'page' : undefined}
        onPointerEnter={() => values.preparePage?.('help')} onFocus={() => values.preparePage?.('help')}
        aria-label={uiText('帮助与说明')} data-hbs-tooltip={uiText('帮助与说明')} onClick={values.goHelp}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 7v13" />
          <path d="M3 17.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v11.5a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
        </svg>
      </button>}
      <button type="button" aria-label={uiText("设置")} onPointerEnter={() => values.preparePage?.('settings')} onFocus={() => values.preparePage?.('settings')}
        onMouseEnter={values.tipSetNav?.enter} onMouseLeave={values.tipSetNav?.leave} onClick={values.goSettings} className={["hbs-activitybar-7"].filter(Boolean).join(' ')} style={{
        "position": "relative",
        "width": "34px",
        "height": "34px",
        "borderRadius": "8px",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "center",
        "cursor": "pointer",
        "color": values.railSetColor,
        "background": values.railSetBg
      } as CSSProperties}>
        {Boolean(values.isSettings) && <>
          <div style={{
            "position": "absolute",
            ...(values.side === 'right' ? { "right": "-6px" } : { "left": "-6px" }),
            "top": "9px",
            "width": "2.5px",
            "height": "16px",
            "borderRadius": "2px",
            "background": "var(--accent)"
          } as CSSProperties} />
        </>}
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
    </div>
  </>;
}
