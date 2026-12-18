// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './PermissionMenuTemplate.css';
export type PermissionMenuTemplateValues = {
  "chipLeft"?: string | number;
  "chipBottom"?: string | number;
  "transferLabel"?: string;
  "permMenuLink"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "permOptions"?: readonly {
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: React.ReactNode;
    "subColor"?: string | number;
    "desc"?: React.ReactNode;
    "active"?: boolean;
  }[];
};
export interface PermissionMenuTemplateSlots {}
export function PermissionMenuTemplate({
  values,
  slots = {}
}: {
  values: PermissionMenuTemplateValues;
  slots?: PermissionMenuTemplateSlots;
}) {
  return <>
    <div data-screen-label="权限档位菜单" style={{
      "position": "fixed",
      "left": values.chipLeft,
      "bottom": values.chipBottom,
      "width": "314px",
      "background": "var(--surface-elevated)",
      "borderRadius": "12px",
      "border": "1px solid var(--border-subtle)",
      "boxShadow": "var(--shadow-pop)",
      "padding": "5px",
      "zIndex": "119"
    } as CSSProperties}>
      {(values.permOptions ?? []).map((opt, index0) => <Fragment key={index0}>
        <button type="button" onClick={opt?.pick} className={["hbs-permissionmenu-2"].filter(Boolean).join(' ')} style={{
          "display": "flex",
          "alignItems": "flex-start",
          "gap": "9px",
          "width": "100%",
          "padding": "7px 9px",
          "borderRadius": "8px",
          "cursor": "pointer",
          "textAlign": "left"
        } as CSSProperties}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={opt?.color as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none",
            "marginTop": "1px"
          } as CSSProperties}>
            <path d={opt?.p1 as React.ComponentProps<"path">["d"]} />
            <path d={opt?.p2 as React.ComponentProps<"path">["d"]} />
          </svg>
          <div style={{
            "flex": "1",
            "minWidth": "0",
            "display": "flex",
            "flexDirection": "column",
            "gap": "2px"
          } as CSSProperties}>
            <span style={{
              "fontSize": "12.5px",
              "fontWeight": "500",
              "color": opt?.color
            } as CSSProperties}>
              {opt?.name}
            </span>
            <span style={{
              "fontSize": "11.5px",
              "lineHeight": "1.5",
              "color": opt?.subColor,
              "textWrap": "pretty"
            } as CSSProperties}>
              {opt?.desc}
            </span>
          </div>
          {Boolean(opt?.active) && <>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={opt?.color as React.ComponentProps<"svg">["stroke"]} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none",
              "marginTop": "3px"
            } as CSSProperties}>
              <path d="M20 6 9 17l-5-5" />
            </svg>
          </>}
        </button>
      </Fragment>)}
      {values.permMenuLink && <button type="button" className="hbs-permissionmenu-2" onClick={values.permMenuLink}
        style={{ width: '100%', textAlign: 'left', padding: '8px 9px', fontSize: '12.5px', borderRadius: '8px',
          color: 'var(--text-secondary)', cursor: 'pointer', borderTop: '1px solid var(--border-subtle)' }}>
        {values.transferLabel}
      </button>}
    </div>
  </>;
}
