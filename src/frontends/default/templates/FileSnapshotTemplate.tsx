// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type FileSnapshotTemplateValues = {
  "fsnapLeft"?: string | number;
  "fsnapTop"?: string | number;
  "fsnapPath"?: React.ReactNode;
  "fileIconMode"?: unknown;
  "fsnapAdd"?: React.ReactNode;
  "fsnapDel"?: React.ReactNode;
  "fsnapLines"?: readonly {
    "bg"?: string | number;
    "num"?: React.ReactNode;
    "c"?: string | number;
    "sign"?: React.ReactNode;
    "text"?: React.ReactNode;
  }[];
};
export interface FileSnapshotTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
  }) => React.ReactNode;
}
export function FileSnapshotTemplate({
  values,
  slots = {}
}: {
  values: FileSnapshotTemplateValues;
  slots?: FileSnapshotTemplateSlots;
}) {
  return <>
    <div data-screen-label="变更快照浮窗" style={{
      "position": "fixed",
      "left": values.fsnapLeft,
      "top": values.fsnapTop,
      "width": "min(560px,86vw)",
      "maxHeight": "min(300px,44vh)",
      "display": "flex",
      "flexDirection": "column",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "overflow": "hidden",
      "zIndex": "118",
      "pointerEvents": "none"
    } as CSSProperties}>
      <div style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "height": "32px",
        "padding": "0 11px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <div className="sc-host" data-sc-name="鸿宝书 文件图标">
          {slots.FileIcon?.({
            "kind": "file",
            "path": values.fsnapPath,
            "size": "16",
            "mode": values.fileIconMode
          })}
        </div>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "12px",
          "fontWeight": "500",
          "color": "var(--text-primary)",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {values.fsnapPath}
        </span>
        <span style={{
          "flex": "none",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "11px",
          "color": "var(--success)"
        } as CSSProperties}>
          {values.fsnapAdd}
        </span>
        <span style={{
          "flex": "none",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "11px",
          "color": "var(--danger)"
        } as CSSProperties}>
          {values.fsnapDel}
        </span>
      </div>
      <div style={{
        "flex": "1",
        "minHeight": "0",
        "overflow": "hidden",
        "padding": "5px 0 6px"
      } as CSSProperties}>
        {(values.fsnapLines ?? []).map((sl, index0) => <Fragment key={index0}>
          <div style={{
            "display": "flex",
            "alignItems": "stretch",
            "minHeight": "20px",
            "background": sl?.bg
          } as CSSProperties}>
            <div style={{
              "flex": "none",
              "width": "40px",
              "paddingRight": "8px",
              "textAlign": "right",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "lineHeight": "1.6",
              "color": "var(--text-faint)",
              "userSelect": "none"
            } as CSSProperties}>
              {sl?.num}
            </div>
            <div style={{
              "flex": "none",
              "width": "13px",
              "textAlign": "center",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "11px",
              "lineHeight": "1.6",
              "color": sl?.c,
              "userSelect": "none"
            } as CSSProperties}>
              {sl?.sign}
            </div>
            <div style={{
              "flex": "1",
              "minWidth": "0",
              "paddingRight": "12px",
              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
              "fontSize": "12px",
              "lineHeight": "1.6",
              "whiteSpace": "pre",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {sl?.text}
            </div>
          </div>
        </Fragment>)}
      </div>
    </div>
  </>;
}
