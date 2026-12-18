// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ContinueMenuTemplate.css';
export type ContinueMenuTemplateValues = {
  "chipRight"?: string | number;
  "chipBottom"?: string | number;
  "popMaxH"?: string | number;
  "destOptions"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "d"?: string | number;
    "d2"?: string | number;
    "name"?: React.ReactNode;
    "sub"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "destQuota"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface ContinueMenuTemplateSlots {}
export function ContinueMenuTemplate({
  values,
  slots = {}
}: {
  values: ContinueMenuTemplateValues;
  slots?: ContinueMenuTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="继续至菜单" style={{
      "position": "fixed",
      "right": values.chipRight,
      "bottom": values.chipBottom,
      "width": "300px",
      "maxHeight": values.popMaxH,
      "overflowY": "auto",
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
        "height": "24px",
        "padding": "0 8px",
        "fontSize": "10.5px",
        "color": "var(--text-faint)"
      } as CSSProperties}>
        {uiText("继续至")}
      </div>
      {(values.destOptions ?? []).map((dt, index0) => <Fragment key={index0}>
        <button type="button" onClick={dt?.click} className={["hbs-continuemenu-1"].filter(Boolean).join(' ')} style={{
          "display": "flex",
          "alignItems": "flex-start",
          "gap": "8px",
          "width": "100%",
          "minHeight": "27px",
          "padding": "5px 8px",
          "borderRadius": "6px",
          "cursor": "pointer"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none",
            "marginTop": "3px"
          } as CSSProperties}>
            <path d={dt?.d as React.ComponentProps<"path">["d"]} />
            <path d={dt?.d2 as React.ComponentProps<"path">["d"]} />
          </svg>
          <div style={{
            "flex": "1",
            "minWidth": "0",
            "display": "flex",
            "flexDirection": "column",
            "gap": "2px"
          } as CSSProperties}>
            <span style={{
              "fontSize": "12px",
              "color": "var(--text-primary)",
              "textAlign": "left",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {dt?.name}
            </span>
            <span style={{
              "fontSize": "10.5px",
              "lineHeight": "1.5",
              "color": "var(--text-faint)",
              "textAlign": "left",
              "textWrap": "pretty"
            } as CSSProperties}>
              {dt?.sub}
            </span>
          </div>
          {Boolean(dt?.active) && <>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none",
              "marginTop": "4px"
            } as CSSProperties}>
              <path d="M20 6 9 17l-5-5" />
            </svg>
          </>}
        </button>
      </Fragment>)}
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "4px 0"
      } as CSSProperties} />
      <button type="button" onClick={values.destQuota} className={["hbs-continuemenu-2"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "width": "100%",
        "height": "27px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-primary)"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {uiText("剩余用量")}
        </span>
        <span style={{
          "flex": "none",
          "fontSize": "11px",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {"›"}
        </span>
      </button>
    </div>
  </>;
}
