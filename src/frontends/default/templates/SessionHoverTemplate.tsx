// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionHoverTemplate.css';
export type SessionHoverTemplateValues = {
  "sessCardHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessCardLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessCardLeft"?: string | number;
  "sessCardTop"?: string | number;
  "sessCardTitle"?: React.ReactNode;
  "sessCardPinTitle"?: boolean | string | number | string | number;
  "sessCardPin"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessCardPinColor"?: string | number;
  "sessCardArchive"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessCardTime"?: React.ReactNode;
  "sessCardWs"?: React.ReactNode;
  "sessCardBranch"?: React.ReactNode;
};
export interface SessionHoverTemplateSlots {}
export function SessionHoverTemplate({
  values,
  slots = {}
}: {
  values: SessionHoverTemplateValues;
  slots?: SessionHoverTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div data-screen-label="会话悬停卡" onMouseEnter={values.sessCardHold} onMouseLeave={values.sessCardLeave} style={{
      "position": "fixed",
      "left": values.sessCardLeft,
      "top": values.sessCardTop,
      "width": "274px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "8px 9px 7px",
      "zIndex": "118"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "minHeight": "24px",
        "padding": "0 4px"
      } as CSSProperties}>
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
          {values.sessCardTitle}
        </span>
        <button type="button" aria-label={values.sessCardPinTitle as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.sessCardPinTitle as React.ComponentProps<"button">["title"]} onClick={values.sessCardPin} className={["hbs-sessionhover-1"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "20px",
          "height": "20px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.sessCardPinColor
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 17v5" />
            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
          </svg>
        </button>
        <button type="button" aria-label={uiText("归档会话")} data-hbs-tooltip={uiText("归档会话")} onClick={values.sessCardArchive} className={["hbs-sessionhover-2"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "20px",
          "height": "20px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="4" width="20" height="5" rx="1" />
            <path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4" />
          </svg>
        </button>
        <span style={{
          "flex": "none",
          "fontSize": "11px",
          "color": "var(--text-faint)",
          "whiteSpace": "nowrap",
          "paddingLeft": "1px"
        } as CSSProperties}>
          {values.sessCardTime}
        </span>
      </div>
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
          "fontSize": "11.5px",
          "color": "var(--text-secondary)",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.sessCardWs}
        </span>
      </div>
      {/* 与母版的出入：母版每条会话都带样例分支；会话记录里没有分支时不出这一行，免得只剩一个图标 */}
      {Boolean(values.sessCardBranch) && <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px",
        "minHeight": "23px",
        "padding": "0 4px"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "11px",
          "color": "var(--text-secondary)",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.sessCardBranch}
        </span>
      </div>}
    </div>
  </>;
}
