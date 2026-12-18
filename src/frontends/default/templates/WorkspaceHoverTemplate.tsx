// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './WorkspaceHoverTemplate.css';
export type WorkspaceHoverTemplateValues = {
  "wsCardHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsCardLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsCardLeft"?: string | number;
  "wsCardTop"?: string | number;
  "wsCardBottom"?: string | number;
  "wsCardName"?: React.ReactNode;
  "wsCardPinTitle"?: boolean | string | number | string | number;
  "wsCardPin"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsCardPinColor"?: string | number;
  "wsCardSess"?: React.ReactNode;
  "wsCardPaths"?: readonly {
    "p"?: React.ReactNode;
  }[];
  "wsCardEdit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface WorkspaceHoverTemplateSlots {}
export function WorkspaceHoverTemplate({
  values,
  slots = {}
}: {
  values: WorkspaceHoverTemplateValues;
  slots?: WorkspaceHoverTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="工作区悬停卡" onMouseEnter={values.wsCardHold} onMouseLeave={values.wsCardLeave} style={{
      "position": "fixed",
      "left": values.wsCardLeft,
      "top": values.wsCardTop,
      "bottom": values.wsCardBottom,
      "width": "266px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "8px 9px 6px",
      "zIndex": "118"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "height": "24px",
        "padding": "0 4px"
      } as CSSProperties}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "12.5px",
          "fontWeight": "600",
          "color": "var(--text-primary)",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.wsCardName}
        </span>
        <button type="button" aria-label={values.wsCardPinTitle as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.wsCardPinTitle as React.ComponentProps<"button">["title"]} onClick={values.wsCardPin} className={["hbs-workspacehover-1"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "20px",
          "height": "20px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.wsCardPinColor
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 17v5" />
            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
          </svg>
        </button>
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "height": "22px",
        "padding": "0 4px"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        <span style={{
          "fontSize": "11.5px",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          {values.wsCardSess}
        </span>
      </div>
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "5px -9px"
      } as CSSProperties} />
      {(values.wsCardPaths ?? []).map((wp, index0) => <Fragment key={index0}>
        <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "7px",
          "minHeight": "23px",
          "padding": "0 4px"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
          </svg>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "11px",
            "color": "var(--text-primary)",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap",
            "direction": "rtl",
            "textAlign": "left"
          } as CSSProperties}>
            {wp?.p}
          </span>
        </div>
      </Fragment>)}
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "5px -9px"
      } as CSSProperties} />
      <button type="button" onClick={values.wsCardEdit} className={["hbs-workspacehover-2"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "width": "100%",
        "height": "26px",
        "padding": "0 4px",
        "borderRadius": "7px",
        "cursor": "pointer",
        "color": "var(--text-secondary)"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left",
          "fontSize": "11.5px"
        } as CSSProperties}>
          {uiText("工作区设置")}
        </span>
      </button>
    </div>
  </>;
}
