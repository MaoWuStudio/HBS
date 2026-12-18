// SPDX-License-Identifier: MPL-2.0
/** Direct source subtree from 鸿宝书 全功能母版.dc.html「运行位置菜单」. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './RunLocationMenuTemplate.css';
export type RunLocationMenuTemplateValues = {
  "chipRight"?: string | number;
  "chipBottom"?: string | number;
  "ctxHostOptions"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "meta"?: React.ReactNode;
    "active"?: boolean;
    "disabled"?: boolean;
    "tooltip"?: string;
  }[];
};
export function RunLocationMenuTemplate({values}: {values: RunLocationMenuTemplateValues}) {
  return <><div data-screen-label="运行位置菜单" style={{
    "position": "fixed",
    "right": values.chipRight,
    "bottom": values.chipBottom,
    "width": "190px",
    "background": "var(--surface-elevated)",
    "border": "1px solid var(--border-subtle)",
    "borderRadius": "10px",
    "boxShadow": "var(--shadow-pop)",
    "padding": "4px",
    "zIndex": "119"
  } as CSSProperties}>
    {(values.ctxHostOptions ?? []).map((ch, index0) => <Fragment key={index0}>
      <button type="button" onClick={ch?.disabled ? undefined : ch?.click} aria-disabled={ch?.disabled || undefined} data-hbs-tooltip={ch?.tooltip} className={[ch?.disabled ? '' : "hbs-runlocation-1"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "width": "100%",
        "height": "27px",
        "padding": "0 8px",
        "borderRadius": "6px",
        "cursor": ch?.disabled ? "default" : "pointer",
        "fontSize": "12px",
        "color": ch?.disabled ? "var(--text-tertiary)" : "var(--text-primary)"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "textAlign": "left"
        } as CSSProperties}>
          {ch?.name}
        </span>
        <span style={{
          "flex": "none",
          "fontSize": "11px",
          "color": "var(--text-faint)",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {ch?.meta}
        </span>
        {Boolean(ch?.active) && <>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </>}
      </button>
    </Fragment>)}
  </div></>;
}
