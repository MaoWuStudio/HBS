// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react';
import type * as React from 'react';
import { useMessagePresentationSlot } from '@/features/chat/activity/messagePresentationState';
import './ActivityTemplate.css';
export type ActivityTemplateValues = {
  "toggleRunAgg"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "runAggTitle"?: string;
  "activityIcon1"?: string | number;
  "activityIcon2"?: string | number;
  "runAggText"?: React.ReactNode;
  "runAggMono"?: React.ReactNode;
  "runAggMeta"?: React.ReactNode;
  "runSweepOn"?: boolean;
  "runAggRot"?: string | number;
  "runAggOpen"?: boolean;
  "hideChevron"?: boolean;
  "defaultScrollBottom"?: boolean;
};
export interface ActivityTemplateSlots {
  Body?: React.ReactNode;
  /** 紧跟短行标题之后、同一行内的附件（来源堆叠等）。 */
  Trailing?: React.ReactNode;
}
export function ActivityTemplate({
  values,
  slots = {}
}: {
  values: ActivityTemplateValues;
  slots?: ActivityTemplateSlots;
}) {
  const icon = useRef<SVGSVGElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const programmedTopRef = useRef<number | null>(null)
  const scrollSlot = useMessagePresentationSlot<{ top: number; pinnedToBottom: boolean }>('activity-scroll', true)
  const scrollIdleTimer = useRef<number | undefined>(undefined)
  const identity = `${values.activityIcon1}|${values.activityIcon2}`
  const previous = useRef(identity)
  useLayoutEffect(() => {
    icon.current?.classList.toggle('hbs-activity-icon-enter', Boolean(values.runSweepOn && previous.current !== identity))
    previous.current = identity
  }, [identity, values.runSweepOn])
  useLayoutEffect(() => {
    if (!values.runAggOpen) return
    const scroller = scrollerRef.current
    if (!scroller) return
    const saved = scrollSlot?.current
    const shouldPinBottom = saved ? saved.pinnedToBottom : Boolean(values.defaultScrollBottom)
    if (shouldPinBottom) {
      scroller.dataset.hbsPinnedBottom = '1'
      const target = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      programmedTopRef.current = target
      scroller.scrollTop = target
    } else if (saved) {
      delete scroller.dataset.hbsPinnedBottom
      programmedTopRef.current = saved.top
      scroller.scrollTop = saved.top
    } else {
      delete scroller.dataset.hbsPinnedBottom
    }
    return () => {
      if (scrollSlot) {
        scrollSlot.current = {
          top: scroller.scrollTop,
          pinnedToBottom: scroller.dataset.hbsPinnedBottom === '1',
        }
      }
    }
  }, [scrollSlot, values.defaultScrollBottom, values.runAggOpen])
  useEffect(() => () => {
    if (scrollIdleTimer.current !== undefined) window.clearTimeout(scrollIdleTimer.current)
  }, [])
  const onBodyScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const scroller = event.currentTarget
    const programmed = programmedTopRef.current !== null && Math.abs(scroller.scrollTop - programmedTopRef.current) <= 2
    if (programmed) {
      programmedTopRef.current = null
    } else {
      programmedTopRef.current = null
      const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 16
      if (pinned) scroller.dataset.hbsPinnedBottom = '1'
      else delete scroller.dataset.hbsPinnedBottom
      if (scrollSlot) {
        scrollSlot.current = { top: scroller.scrollTop, pinnedToBottom: pinned }
      }
    }
    scroller.dataset.scrolling = 'true'
    if (scrollIdleTimer.current !== undefined) window.clearTimeout(scrollIdleTimer.current)
    scrollIdleTimer.current = window.setTimeout(() => {
      scrollIdleTimer.current = undefined
      delete scroller.dataset.scrolling
    }, 300)
  }
  return <>
    <div style={{
      "margin": "2px 0 12px"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "minWidth": "0",
        "flexWrap": "nowrap"
      } as CSSProperties}>
        <button type="button" aria-expanded={Boolean(values.runAggOpen)} onClick={values.toggleRunAgg} data-hbs-tooltip={values.runAggTitle} className={["hbs-activity-1"].filter(Boolean).join(' ')} style={{
          "display": "flex",
          "flex": "0 1 auto",
          "minWidth": "0",
          "alignItems": "center",
          "gap": "7px",
          "maxWidth": "100%",
          "height": "26px",
          "padding": "0 8px",
          "margin": "2px 0 0 -8px",
          "borderRadius": "7px",
          "cursor": "pointer",
          "color": "var(--text-tertiary)",
          "fontSize": "12px"
        } as CSSProperties}>
          <svg key={identity} ref={icon} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <g className={values.runSweepOn ? "hbs-activity-icon-breathe" : undefined}>
              <path d={values.activityIcon1 as React.ComponentProps<"path">["d"]} />
              <path d={values.activityIcon2 as React.ComponentProps<"path">["d"]} />
            </g>
          </svg>
          {Boolean(values.runSweepOn) && <>
            <span className="hbs-activity-sweep" style={{
              "flex": "1",
              "minWidth": "0",
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "overflow": "hidden",
              "--sweep-rest": "var(--text-tertiary)",
              "--sweep-peak": "var(--text-secondary)"
            } as CSSProperties}>
              <span style={{
                "flex": values.runAggMono ? "none" : "1 1 0",
                "minWidth": "0",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.runAggText}
              </span>
              {Boolean(values.runAggMono) && <>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                  "fontSize": "11.5px"
                } as CSSProperties}>
                  {values.runAggMono}
                </span>
              </>}
              {Boolean(values.runAggMeta) && <>
                <span style={{
                  "flex": "0 1 auto",
                  "maxWidth": "65%",
                  "minWidth": "0",
                  "overflow": "hidden",
                  "textOverflow": "ellipsis",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {' · '}<span data-tool-progress>{values.runAggMeta}</span>
                </span>
              </>}
            </span>
          </>}
          {!values.runSweepOn && <>
            <span style={{
              "flex": "1 1 0",
              "minWidth": "0",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap",
              "textAlign": "left"
            } as CSSProperties}>
              {values.runAggText}
            </span>
            {Boolean(values.runAggMeta) && <>
              <span style={{
                "flex": "0 1 auto",
                "maxWidth": "65%",
                "minWidth": "0",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {' · '}<span data-tool-progress>{values.runAggMeta}</span>
              </span>
            </>}
          </>}
          {!values.hideChevron && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none",
            "transform": "rotate(" + (values.runAggRot ?? '') + ")",
            "transition": "transform 150ms ease"
          } as CSSProperties}>
            <path d="m9 18 6-6-6-6" />
          </svg>}
        </button>
        {slots.Trailing}
      </div>
      {Boolean(values.runAggOpen) && <>
        <div className="hbs-activity-panel" data-hbs-activity-panel="">
          <div ref={scrollerRef} className="hbs-activity-scroll" data-hbs-activity-scroll="" onScroll={onBodyScroll}>
            {slots.Body}
          </div>
        </div>
      </>}
    </div>
  </>;
}
