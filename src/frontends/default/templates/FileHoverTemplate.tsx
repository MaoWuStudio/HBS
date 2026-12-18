// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type FileHoverTemplateValues = {
  "fhovLeft"?: string | number;
  "fhovTop"?: string | number;
  "fhovName"?: React.ReactNode;
  "fileIconMode"?: unknown;
  "fhovHasStat"?: boolean;
  "fhovAdd"?: React.ReactNode;
  "fhovDel"?: React.ReactNode;
  "fhovPath"?: React.ReactNode;
  "fhovMeta"?: React.ReactNode;
  "fhovLines"?: readonly (React.ReactNode)[];
  "fhovHint"?: React.ReactNode;
};
export interface FileHoverTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
}
export function FileHoverTemplate({
  values,
  slots = {}
}: {
  values: FileHoverTemplateValues;
  slots?: FileHoverTemplateSlots;
}) {
  return <>
    <div data-screen-label="文件悬停卡" style={{
      "position": "fixed",
      "left": values.fhovLeft,
      "top": values.fhovTop,
      "width": "332px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "10px 12px",
      "zIndex": "118",
      "pointerEvents": "none"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "7px"
      } as CSSProperties}>
        <div className="sc-host" data-sc-name="鸿宝书 文件图标">
          {slots.FileIcon?.({
            "kind": "file",
            "path": values.fhovName,
            "size": "16",
            "mode": values.fileIconMode
          })}
        </div>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "12.5px",
          "fontWeight": "500",
          "color": "var(--text-primary)",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.fhovName}
        </span>
        {Boolean(values.fhovHasStat) && <>
          <span style={{
            "flex": "none",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "11px",
            "color": "var(--success)"
          } as CSSProperties}>
            {values.fhovAdd}
          </span>
        </>}
        {Boolean(values.fhovHasStat) && <>
          <span style={{
            "flex": "none",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "11px",
            "color": "var(--danger)"
          } as CSSProperties}>
            {values.fhovDel}
          </span>
        </>}
      </div>
      <div style={{
        "fontSize": "11px",
        "color": "var(--text-faint)",
        "padding": "3px 0 1px",
        "overflow": "hidden",
        "textOverflow": "ellipsis",
        "whiteSpace": "nowrap"
      } as CSSProperties}>
        {values.fhovPath}
      </div>
      <div style={{
        "fontSize": "11px",
        "color": "var(--text-tertiary)",
        "paddingBottom": "7px"
      } as CSSProperties}>
        {values.fhovMeta}
      </div>
      <div style={{
        "borderRadius": "8px",
        "background": "var(--code-bg)",
        "padding": "7px 9px"
      } as CSSProperties}>
        {(values.fhovLines ?? []).map((pl, index0) => <Fragment key={index0}>
          <div style={{
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "11px",
            "lineHeight": "1.7",
            "color": "var(--text-secondary)",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {pl}
          </div>
        </Fragment>)}
      </div>
      <div style={{
        "fontSize": "10.5px",
        "color": "var(--text-faint)",
        "paddingTop": "7px"
      } as CSSProperties}>
        {values.fhovHint}
      </div>
    </div>
  </>;
}
