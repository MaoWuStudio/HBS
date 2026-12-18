// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html「主会话选中菜单」. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './ChatSelectionTemplate.css';
export type ChatSelectionTemplateValues = {
  "selRef"?: React.Ref<HTMLDivElement>;
  "selLeft"?: string | number;
  "selTop"?: string | number;
  "selVis"?: string | number;
  "selDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selAddMain"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selAddLabel"?: string | number;
  "selSideOn"?: boolean;
  "selAskSide"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "selSideLabel"?: string | number;
};
export function ChatSelectionTemplate({values}: {values: ChatSelectionTemplateValues}) {
  return <><div ref={values.selRef} onMouseDown={values.selDown} data-screen-label="主会话选中菜单" role="toolbar" style={{
    "position": "fixed",
    "left": values.selLeft,
    "top": values.selTop,
    "visibility": values.selVis,
    "display": "flex",
    "alignItems": "center",
    "gap": "2px",
    "padding": "3px",
    "borderRadius": "9px",
    "background": "var(--surface-elevated)",
    "border": "1px solid var(--border-subtle)",
    "boxShadow": "var(--shadow-pop)",
    "zIndex": "1200"
  } as CSSProperties}>
    <button type="button" onClick={values.selAddMain} className="hbs-chatsel-act" style={{
      "height": "26px",
      "padding": "0 10px",
      "borderRadius": "7px",
      "display": "flex",
      "alignItems": "center",
      "gap": "6px",
      "cursor": "pointer",
      "fontSize": "12px",
      "color": "var(--text-primary)",
      "whiteSpace": "nowrap"
    } as CSSProperties}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <path d="M5 12h14" />
        <path d="M12 5v14" />
      </svg>
      <span>
        {values.selAddLabel}
      </span>
    </button>
    {Boolean(values.selSideOn) && <>
      <div style={{
        "width": "1px",
        "height": "16px",
        "background": "var(--border-subtle)"
      } as CSSProperties} />
      <button type="button" onClick={values.selAskSide} className="hbs-chatsel-act" style={{
        "height": "26px",
        "padding": "0 10px",
        "borderRadius": "7px",
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "cursor": "pointer",
        "fontSize": "12px",
        "color": "var(--text-primary)",
        "whiteSpace": "nowrap"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
        <span>
          {values.selSideLabel}
        </span>
      </button>
    </>}
  </div></> }
