// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './MessageNavigationTemplate.css';
export type MessageNavigationTemplateValues = {
  "sessionId"?: string;
  "railStyle"?: 'capsules' | 'fisheye';
  "railLeft"?: string | number;
  "railTop"?: string | number;
  "railW"?: string | number;
  "railH"?: string | number;
  "railVis"?: string | number;
  "railFade"?: string | number;
  "railBoxRef"?: React.Ref<HTMLElement>;
  "railScroll"?: React.UIEventHandler<HTMLElement>;
  "railMove"?: React.MouseEventHandler<HTMLElement>;
  "railContentHeight"?: number;
  "railShowRows"?: boolean;
  "railTickHeight"?: number;
  "railBarHeight"?: number;
  "railTickAlign"?: 'flex-start' | 'flex-end' | 'center';
  "railMoreAbove"?: boolean;
  "railMoreBelow"?: boolean;
  "railLoading"?: boolean;
  "railEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railBoxLeft"?: string | number;
  "railBoxRight"?: string | number;
  "railBoxTop"?: string | number;
  "railBoxW"?: string | number;
  "railBoxH"?: string | number;
  "railBoxOverflow"?: string | number;
  "railBoxBg"?: string | number;
  "railBoxRadius"?: string | number;
  "railBoxShadow"?: string;
  "railMask"?: string | number;
  "railBoxTrans"?: string | number;
  "railTicks"?: readonly {
    "id"?: string;
    "navKind"?: 'dot' | 'capsule' | 'tick';
    "capsuleCount"?: number;
    "itemH"?: number;
    "barH"?: number;
    "expanded"?: boolean;
    "describedBy"?: string;
    "keyDown"?: React.KeyboardEventHandler<HTMLButtonElement>;
    "current"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "aria"?: boolean | string | number;
    "tickTab"?: string | number;
    "tickAria"?: boolean | string | number;
    "left"?: string | number;
    "tickTop"?: string | number;
    "w"?: string | number;
    "hitW"?: number;
    "tickOp"?: string | number;
    "tickVis"?: string | number;
    "tickPe"?: string | number;
    "bg"?: string | number;
    "rowTab"?: string | number;
    "rowAria"?: boolean | string | number;
    "rowTop"?: string | number;
    "padL"?: string | number;
    "padR"?: string | number;
    "rowColor"?: string | number;
    "rowOp"?: string | number;
    "rowVis"?: string | number;
    "rowPe"?: string | number;
    "label"?: React.ReactNode;
  }[];
  "railFocus"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railBlur"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "railTickTrans"?: string | number;
  "railBarTrans"?: string | number;
  "railRowAlign"?: string | number;
  "railRowTrans"?: string | number;
};
export interface MessageNavigationTemplateSlots {
  Card?: React.ReactNode;
}
export function MessageNavigationTemplate({
  values,
  slots = {}
}: {
  values: MessageNavigationTemplateValues;
  slots?: MessageNavigationTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="消息节点" data-session-id={values.sessionId} data-hbs-nav-style={values.railStyle} role="navigation" aria-label={uiText("消息导航")} style={{
      "position": "fixed",
      "left": values.railLeft,
      "top": values.railTop,
      "width": values.railW,
      "height": values.railH,
      "zIndex": "55",
      "pointerEvents": "none",
      "opacity": values.railVis,
      "transition": values.railFade
    } as CSSProperties}>
      <div data-hbs-nav-scroll="" data-more-above={values.railMoreAbove || undefined} data-more-below={values.railMoreBelow || undefined} aria-busy={values.railLoading || undefined} ref={values.railBoxRef as React.ComponentProps<"div">["ref"]} onScroll={values.railScroll} onMouseMove={values.railMove} onMouseEnter={values.railEnter} onMouseLeave={values.railLeave} style={{
        "position": "absolute",
        "left": values.railBoxLeft,
        "right": values.railBoxRight,
        "top": values.railBoxTop,
        "width": values.railBoxW,
        "height": values.railBoxH,
        "overflowY": values.railBoxOverflow,
        "overflowX": "clip",
        "scrollbarWidth": "none",
        "overscrollBehaviorY": "contain",
        "overflowAnchor": "none",
        "background": values.railBoxBg,
        "borderRadius": values.railBoxRadius,
        "boxShadow": values.railBoxShadow,
        "WebkitMaskImage": values.railMask,
        "maskImage": values.railMask,
        "pointerEvents": "auto",
        "transition": values.railBoxTrans
      } as CSSProperties}>
        {values.railContentHeight !== undefined && <div aria-hidden="true" style={{ height: values.railContentHeight, width: 1, pointerEvents: 'none' }} />}
        {(values.railTicks ?? []).map((rt, index0) => {
          const itemHeight = rt?.itemH ?? values.railTickHeight ?? 11;
          const barHeight = rt?.barH ?? values.railBarHeight ?? 2;
          return <Fragment key={rt.id ?? index0}>
            <button type="button" className="hbs-message-navigation-tick" data-hbs-turn-nav={rt.id} data-hbs-nav-kind={rt?.navKind} data-hbs-capsule-count={rt?.capsuleCount} onKeyDown={rt.keyDown} onClick={rt?.click} onMouseEnter={rt?.enter} onMouseLeave={rt?.leave} onFocus={values.railFocus} onBlur={values.railBlur} aria-current={rt?.current ? 'step' : undefined} aria-expanded={rt?.expanded} aria-describedby={rt?.describedBy} aria-label={rt?.aria as React.AriaAttributes["aria-label"]} tabIndex={rt?.tickTab as React.ComponentProps<"button">["tabIndex"]} aria-hidden={rt?.tickAria as React.AriaAttributes["aria-hidden"]} style={{
              "position": "absolute",
              "left": rt?.left,
              "top": rt?.tickTop,
              "width": rt?.hitW ?? rt?.w,
              "height": itemHeight,
              "marginTop": -itemHeight / 2,
              "display": "flex",
              "alignItems": "center",
              "justifyContent": values.railTickAlign,
              "cursor": "pointer",
              "opacity": rt?.tickOp,
              "visibility": rt?.tickVis,
              "pointerEvents": rt?.tickPe,
              "transition": values.railTickTrans
            } as CSSProperties}>
              <span style={{
                "display": "block",
                "width": rt?.hitW ? rt.w : '100%',
                "height": barHeight,
                "borderRadius": "999px",
                "background": rt?.bg,
                "transition": values.railBarTrans
              } as CSSProperties} />
            </button>
            {values.railShowRows !== false && <button type="button" onClick={rt?.click} onMouseEnter={rt?.enter} onFocus={values.railFocus} onBlur={values.railBlur} aria-label={rt?.aria as React.AriaAttributes["aria-label"]} tabIndex={rt?.rowTab as React.ComponentProps<"button">["tabIndex"]} aria-hidden={rt?.rowAria as React.AriaAttributes["aria-hidden"]} style={{
              "position": "absolute",
              "left": "0",
              "right": "0",
              "top": rt?.rowTop,
              "height": "24px",
              "lineHeight": "24px",
              "paddingLeft": rt?.padL,
              "paddingRight": rt?.padR,
              "textAlign": values.railRowAlign,
              "cursor": "pointer",
              "fontSize": "12.5px",
              "color": rt?.rowColor,
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "opacity": rt?.rowOp,
              "visibility": rt?.rowVis,
              "pointerEvents": rt?.rowPe,
              "transition": values.railRowTrans
            } as CSSProperties}>
              {rt?.label}
            </button>}
          </Fragment>;
        })}
      </div>
      {slots.Card}
    </div>
  </>;
}
