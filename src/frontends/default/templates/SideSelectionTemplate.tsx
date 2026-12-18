// SPDX-License-Identifier: MPL-2.0
/** Direct source subtree from 鸿宝书 面板内容.dc.html「侧边会话选中菜单」; positioned the way 主会话选中菜单 is (fixed, measured by the host). Baseline SHA-256: 0095b1fece7915d4f1da6f4d4bb8392a29f46975d3ef1e8ee5bb7d99b7b9ed36. */
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './SideSelectionTemplate.css';
export type SideSelectionTemplateValues = {
  "selRef"?: React.Ref<HTMLDivElement>;
  "selLeft"?: string | number;
  "selTop"?: string | number;
  "selVis"?: string | number;
  "selDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sideAddSelf"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sideAddLabel"?: string | number;
  "sideCross"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sideCrossLabel"?: string | number;
};
export function SideSelectionTemplate({values}: {values: SideSelectionTemplateValues}) {
  return <><div ref={values.selRef} onMouseDown={values.selDown} data-screen-label="侧边会话选中菜单" role="toolbar" style={{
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
    <button type="button" onClick={values.sideAddSelf} className="hbs-sidesel-act" style={{
      "height": "26px",
      "padding": "0 9px",
      "borderRadius": "7px",
      "display": "flex",
      "alignItems": "center",
      "gap": "6px",
      "cursor": "pointer",
      "fontSize": "11.5px",
      "color": "var(--text-primary)",
      "whiteSpace": "nowrap"
    } as CSSProperties}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <path d="M5 12h14" />
        <path d="M12 5v14" />
      </svg>
      <span>
        {values.sideAddLabel}
      </span>
    </button>
    <div style={{
      "width": "1px",
      "height": "16px",
      "background": "var(--border-subtle)"
    } as CSSProperties} />
    <button type="button" onClick={values.sideCross} className="hbs-sidesel-act" style={{
      "height": "26px",
      "padding": "0 9px",
      "borderRadius": "7px",
      "display": "flex",
      "alignItems": "center",
      "gap": "6px",
      "cursor": "pointer",
      "fontSize": "11.5px",
      "color": "var(--text-primary)",
      "whiteSpace": "nowrap"
    } as CSSProperties}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 17H5a2 2 0 0 1-2-2V5" />
        <path d="m14 7 4 4-4 4" />
        <path d="M18 11H8" />
      </svg>
      <span>
        {values.sideCrossLabel}
      </span>
    </button>
  </div></>;
}
