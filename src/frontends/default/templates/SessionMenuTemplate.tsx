// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionMenuTemplate.css';
export type SessionMenuTemplateValues = {
  "sessMenuLeft"?: string | number;
  "sessMenuTop"?: string | number;
  "sessMenuItems"?: readonly {
    "sep"?: boolean;
    "label"?: React.ReactNode;
    "hover"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "bg"?: string | number;
    "icoColor"?: string | number;
    "p1"?: string | number;
    "p2"?: string | number;
    "key"?: React.ReactNode;
    "hasSub"?: boolean;
    "subOpen"?: boolean;
    "sub"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "p1"?: string | number;
      "p2"?: string | number;
      "label"?: React.ReactNode;
    }[];
  }[];
};
export interface SessionMenuTemplateSlots {}
export function SessionMenuTemplate({
  values,
  slots = {}
}: {
  values: SessionMenuTemplateValues;
  slots?: SessionMenuTemplateSlots;
}) {
  return <>
    <div data-screen-label="会话菜单" role="menu" style={{
      "position": "fixed",
      "left": values.sessMenuLeft,
      "top": values.sessMenuTop,
      "width": "226px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "5px",
      "zIndex": "126"
    } as CSSProperties}>
      {(values.sessMenuItems ?? []).map((sm, index0) => <Fragment key={index0}>
        <div style={{
          "position": "relative"
        } as CSSProperties}>
          {Boolean(sm?.sep) && <>
            <div style={{
              "height": "1px",
              "background": "var(--border-subtle)",
              "margin": "4px 6px"
            } as CSSProperties} />
          </>}
          {Boolean(sm?.label) && <>
            <button type="button" role="menuitem" onMouseEnter={sm?.hover} onClick={sm?.click} className={["hbs-sessionmenu-1"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "9px",
              "width": "100%",
              "height": "28px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "cursor": "pointer",
              "fontSize": "12.5px",
              "color": sm?.color,
              "textAlign": "left",
              "background": sm?.bg
            } as CSSProperties}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={sm?.icoColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d={sm?.p1 as React.ComponentProps<"path">["d"]} />
                <path d={sm?.p2 as React.ComponentProps<"path">["d"]} />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {sm?.label}
              </span>
              {Boolean(sm?.key) && <>
                <span style={{
                  "flex": "none",
                  "fontSize": "10.5px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {sm?.key}
                </span>
              </>}
              {Boolean(sm?.hasSub) && <>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </>}
            </button>
          </>}
          {Boolean(sm?.subOpen) && <>
            <div role="menu" style={{
              "position": "absolute",
              "left": "100%",
              "top": "-5px",
              "marginLeft": "3px",
              "width": "206px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "borderRadius": "11px",
              "boxShadow": "var(--shadow-pop)",
              "padding": "5px"
            } as CSSProperties}>
              {(sm?.sub ?? []).map((sb, index1) => <Fragment key={index1}>
                <button type="button" role="menuitem" onClick={sb?.click} className={["hbs-sessionmenu-2"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "9px",
                  "width": "100%",
                  "height": "28px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "fontSize": "12.5px",
                  "color": "var(--text-primary)",
                  "textAlign": "left"
                } as CSSProperties}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d={sb?.p1 as React.ComponentProps<"path">["d"]} />
                    <path d={sb?.p2 as React.ComponentProps<"path">["d"]} />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {sb?.label}
                  </span>
                </button>
              </Fragment>)}
            </div>
          </>}
        </div>
      </Fragment>)}
    </div>
  </>;
}
