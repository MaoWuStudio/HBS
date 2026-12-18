// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 工作面 Surface.dc.html. Baseline SHA-256: 1fe98f8ea3656ca14023a66d7cec79d88b9a487bb7b08a7dcdbf8ff2bff0d2a1. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type BrowserInspectionTemplateValues = {
  "b"?: {
    "cardTop"?: string | number;
    "cardTf"?: string | number;
    "sel"?: React.ReactNode;
    "dim"?: React.ReactNode;
    "aName"?: React.ReactNode;
    "aRole"?: React.ReactNode;
    "aFocus"?: React.ReactNode;
  };
};
export interface BrowserInspectionTemplateSlots {}
export function BrowserInspectionTemplate({
  values,
  slots = {}
}: {
  values: BrowserInspectionTemplateValues;
  slots?: BrowserInspectionTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div style={{
      "position": "absolute",
      "left": "0",
      "top": values.b?.cardTop,
      "transform": values.b?.cardTf,
      "width": "260px",
      "maxWidth": "100%",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "10px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "10px 12px",
      "zIndex": "20",
      "pointerEvents": "none"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "baseline",
        "gap": "10px"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "12.5px",
          "color": "var(--accent)",
          "whiteSpace": "nowrap",
          "overflow": "hidden",
          "textOverflow": "ellipsis"
        } as CSSProperties}>
          {values.b?.sel}
        </span>
        <span style={{
          "flex": "none",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "11px",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {values.b?.dim}
        </span>
      </div>
      <div style={{
        "height": "1px",
        "background": "var(--border-subtle)",
        "margin": "8px 0"
      } as CSSProperties} />
      <div style={{
        "fontSize": "11px",
        "color": "var(--text-tertiary)",
        "marginBottom": "5px"
      } as CSSProperties}>
        {uiText("可访问性")}
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "baseline",
        "gap": "10px",
        "padding": "2px 0"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "11.5px",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          {"Name"}
        </span>
        <span style={{
          "flex": "none",
          "fontSize": "11.5px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {values.b?.aName}
        </span>
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "baseline",
        "gap": "10px",
        "padding": "2px 0"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "11.5px",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          {"Role"}
        </span>
        <span style={{
          "flex": "none",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "11.5px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {values.b?.aRole}
        </span>
      </div>
      <div style={{
        "display": "flex",
        "alignItems": "baseline",
        "gap": "10px",
        "padding": "2px 0"
      } as CSSProperties}>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "11.5px",
          "color": "var(--text-secondary)"
        } as CSSProperties}>
          {uiText("可聚焦")}
        </span>
        <span style={{
          "flex": "none",
          "fontSize": "11.5px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {values.b?.aFocus}
        </span>
      </div>
    </div>
  </>;
}
