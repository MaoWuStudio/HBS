// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionPickerTemplate.css';
export type SessionPickerTemplateValues = {
  "sessPickLeft"?: string | number;
  "sessPickTop"?: string | number;
  "sessPickBottom"?: string | number;
  "sessPickQ"?: string | number;
  "sessPickQInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessPickNew"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessPickRows"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "indent"?: string | number;
    "isSide"?: boolean;
    "weight"?: string | number;
    "title"?: React.ReactNode;
    "isTick"?: boolean;
  }[];
  "sessPickNoHit"?: boolean;
};
export interface SessionPickerTemplateSlots {}
export function SessionPickerTemplate({
  values,
  slots = {}
}: {
  values: SessionPickerTemplateValues;
  slots?: SessionPickerTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="会话选择器" style={{
      "position": "fixed",
      "left": values.sessPickLeft,
      "top": values.sessPickTop,
      "bottom": values.sessPickBottom,
      "width": "274px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "10px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "4px",
      "zIndex": "119"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "height": "26px",
        "padding": "0 8px"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.8" strokeLinecap="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
        <input value={values.sessPickQ as React.ComponentProps<"input">["value"]} onChange={values.sessPickQInput} placeholder={uiText("搜索会话…")} aria-label={uiText("搜索会话")} style={{
          "flex": "1",
          "minWidth": "0",
          "border": "none",
          "outline": "none",
          "background": "transparent",
          "fontSize": "12px",
          "color": "var(--text-primary)",
          "fontFamily": "inherit",
          "padding": "0"
        } as CSSProperties} />
      </div>
      <button type="button" onClick={values.sessPickNew} className={["hbs-sessionpicker-1"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "width": "100%",
        "height": "27px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-primary)"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.8" strokeLinecap="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {uiText("新建会话")}
        </span>
      </button>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "height": "22px",
        "padding": "0 8px",
        "fontSize": "10.5px",
        "color": "var(--text-faint)"
      } as CSSProperties}>
        {uiText("本工作区")}
      </div>
      <div style={{
        "maxHeight": "238px",
        "overflowY": "auto",
        "overflowX": "hidden"
      } as CSSProperties}>
        {(values.sessPickRows ?? []).map((sp, index0) => <Fragment key={index0}>
          <button type="button" onClick={sp?.click} className={["hbs-sessionpicker-2"].filter(Boolean).join(' ')} style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "6px",
            "width": "100%",
            "height": "27px",
            "padding": "0 8px 0 " + (sp?.indent ?? ''),
            "borderRadius": "6px",
            "cursor": "pointer"
          } as CSSProperties}>
            {Boolean(sp?.isSide) && <>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="M6 4v8a3 3 0 0 0 3 3h8" />
                <path d="m14 11 3 4-3 4" />
              </svg>
            </>}
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "textAlign": "left",
              "fontSize": "12px",
              "fontWeight": sp?.weight,
              "color": "var(--text-primary)",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {sp?.title}
            </span>
            {Boolean(sp?.isTick) && <>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </>}
          </button>
        </Fragment>)}
        {Boolean(values.sessPickNoHit) && <>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "height": "42px",
            "padding": "0 8px",
            "fontSize": "11.5px",
            "color": "var(--text-faint)"
          } as CSSProperties}>
            {uiText("没有匹配的会话")}
          </div>
        </>}
      </div>
    </div>
  </>;
}
