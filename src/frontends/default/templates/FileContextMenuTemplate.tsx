// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './FileContextMenuTemplate.css';
export type FileContextMenuTemplateValues = {
  "fmenuLeft"?: string | number;
  "fmenuTop"?: string | number;
  "fmenuZIndex"?: number;
  "fmenuName"?: React.ReactNode;
  "fmenuItems"?: readonly {
    "sep"?: boolean;
    "disabled"?: boolean;
    "label"?: React.ReactNode;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
};
export interface FileContextMenuTemplateSlots {}
export function FileContextMenuTemplate({
  values,
  slots = {}
}: {
  values: FileContextMenuTemplateValues;
  slots?: FileContextMenuTemplateSlots;
}) {
  return <>
    <div data-screen-label="文件右键菜单" role="menu" style={{
      "position": "fixed",
      "left": values.fmenuLeft,
      "top": values.fmenuTop,
      "width": "max-content",
      "minWidth": "132px",
      "maxWidth": "206px",
      "maxHeight": typeof values.fmenuTop === 'number' ? `calc(100vh - ${values.fmenuTop + 8}px)` : 'calc(100vh - 16px)',
      "overflowY": "auto",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "5px",
      "zIndex": values.fmenuZIndex ?? 126
    } as CSSProperties}>
      <div style={{
        "padding": "4px 9px 4px",
        "fontSize": "11px",
        "color": "var(--text-faint)",
        "overflow": "hidden",
        "textOverflow": "ellipsis",
        "whiteSpace": "nowrap"
      } as CSSProperties}>
        {values.fmenuName}
      </div>
      {(values.fmenuItems ?? []).map((mi, index0) => <Fragment key={index0}>
        <div>
          {Boolean(mi?.sep) && <>
            <div style={{
              "height": "1px",
              "background": "var(--border-subtle)",
              "margin": "3px 6px"
            } as CSSProperties} />
          </>}
          {Boolean(mi?.label) && <>
            <button type="button" role="menuitem" disabled={mi?.disabled} onClick={mi?.click} className={["hbs-filecontextmenu-1"].filter(Boolean).join(' ')} style={{
              "display": "flex",
              "alignItems": "center",
              "width": "100%",
              "height": "26px",
              "padding": "0 9px",
              "borderRadius": "7px",
              "cursor": "pointer",
              "fontSize": "12.5px",
              "color": "var(--text-primary)",
              "textAlign": "left",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {mi?.label}
            </button>
          </>}
        </div>
      </Fragment>)}
    </div>
  </>;
}
