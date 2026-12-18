// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type TooltipTemplateValues = {
  "tipLeft"?: string | number;
  "tipRight"?: string | number;
  "tipTop"?: string | number;
  "tipTf"?: string | number;
  "tipMax"?: string | number;
  "tipWrap"?: string | number;
  "tipLabel"?: React.ReactNode;
  "tipHasKey"?: boolean;
  "tipKey"?: React.ReactNode;
  "tipHasSub"?: boolean;
  "tipSubFont"?: string | number;
  "tipSub"?: React.ReactNode;
  tipVisibility?: CSSProperties['visibility'];
};
export interface TooltipTemplateSlots {}
export function TooltipTemplate({
  values,
  slots = {},
  rootRef,
  id,
}: {
  values: TooltipTemplateValues;
  slots?: TooltipTemplateSlots;
  rootRef?: React.Ref<HTMLDivElement>;
  id?: string;
}) {
  return <>
    <div ref={rootRef} id={id} role="tooltip" data-screen-label="悬停提示" style={{
      "position": "fixed",
      "left": values.tipLeft,
      "right": values.tipRight,
      "top": values.tipTop,
      "transform": values.tipTf,
      "maxWidth": values.tipMax,
      "width": "max-content",
      "boxSizing": "border-box",
      "overflowWrap": "anywhere",
      "visibility": values.tipVisibility,
      "pointerEvents": "none",
      "zIndex": "400",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "8px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "6px 9px"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "baseline",
        "gap": "12px"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "12px",
          "lineHeight": "1.5",
          "color": "var(--text-primary)",
          "whiteSpace": values.tipWrap
        } as CSSProperties}>
          {values.tipLabel}
        </span>
        {Boolean(values.tipHasKey) && <>
          <span style={{
            "flex": "none",
            "fontSize": "11px",
            "color": "var(--text-tertiary)",
            "background": "var(--surface-2)",
            "borderRadius": "4px",
            "padding": "1px 5px",
            "whiteSpace": "nowrap",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
          } as CSSProperties}>
            {values.tipKey}
          </span>
        </>}
      </div>
      {Boolean(values.tipHasSub) && <>
        <div style={{
          "fontSize": "11.5px",
          "lineHeight": "1.55",
          "color": "var(--text-tertiary)",
          "paddingTop": "3px",
          "whiteSpace": values.tipWrap,
          "fontFamily": values.tipSubFont
        } as CSSProperties}>
          {values.tipSub}
        </div>
      </>}
    </div>
  </>;
}
