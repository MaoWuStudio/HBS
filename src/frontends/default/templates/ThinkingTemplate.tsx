// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react';
import type * as React from 'react';
import { useMessagePresentationSlot } from '@/features/chat/activity/messagePresentationState';
import './ActivityTemplate.css';
import './ThinkingTemplate.css';
export type ThinkingTemplateValues = {
  "toggleThink"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "thinkingTitle"?: React.ReactNode;
  "thinkRot"?: string | number;
  "thinkOpen"?: boolean;
};
export interface ThinkingTemplateSlots {
  Body?: React.ReactNode;
}
export function ThinkingTemplate({
  values,
  slots = {}
}: {
  values: ThinkingTemplateValues;
  slots?: ThinkingTemplateSlots;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const scrollSlot = useMessagePresentationSlot<{ top: number }>('thinking-scroll', true)
  const scrollIdleTimer = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (!values.thinkOpen) return
    const scroller = scrollerRef.current
    if (!scroller) return
    if (scrollSlot?.current) scroller.scrollTop = scrollSlot.current.top
    return () => {
      if (scrollSlot) scrollSlot.current = { top: scroller.scrollTop }
    }
  }, [scrollSlot, values.thinkOpen])
  useEffect(() => () => {
    if (scrollIdleTimer.current !== undefined) window.clearTimeout(scrollIdleTimer.current)
  }, [])
  const onBodyScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const scroller = event.currentTarget
    if (scrollSlot) scrollSlot.current = { top: scroller.scrollTop }
    scroller.dataset.scrolling = 'true'
    if (scrollIdleTimer.current !== undefined) window.clearTimeout(scrollIdleTimer.current)
    scrollIdleTimer.current = window.setTimeout(() => {
      scrollIdleTimer.current = undefined
      delete scroller.dataset.scrolling
    }, 300)
  }
  return <>
    <button type="button" aria-expanded={Boolean(values.thinkOpen)} onClick={values.toggleThink} className={["hbs-thinking-1"].filter(Boolean).join(' ')} style={{
      "display": "inline-flex",
      "alignItems": "center",
      "gap": "7px",
      "height": "26px",
      "padding": "0 8px",
      "marginLeft": "-8px",
      "borderRadius": "7px",
      "cursor": "pointer",
      "color": "var(--text-tertiary)",
      "fontSize": "12px"
    } as CSSProperties}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
        <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
      </svg>
      <span>
        {values.thinkingTitle}
      </span>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "transform": "rotate(" + (values.thinkRot ?? '') + ")",
        "transition": "transform 150ms ease"
      } as CSSProperties}>
        <path d="m9 18 6-6-6-6" />
      </svg>
    </button>
    {Boolean(values.thinkOpen) && <>
      <div className="hbs-activity-panel hbs-thinking-panel" data-hbs-thinking-panel="">
        <div ref={scrollerRef} className="hbs-activity-scroll hbs-thinking-scroll" data-hbs-thinking-scroll="" onScroll={onBodyScroll}>
          {slots.Body}
        </div>
      </div>
    </>}
  </>;
}
