// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 文件链接.dc.html. Baseline SHA-256: 790d308b08751478dfa366bc6fa687c38446ee16a00ab85d23518a34c9eb2059. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './FileLinkTemplate.css';
export type FileLinkTemplateValues = {
  "aria"?: boolean | string | number;
  "path"?: string | number;
  "line"?: string | number;
  "draggable"?: boolean;
  "dragStart"?: React.DragEventHandler<HTMLElement>;
  "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "aux"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "context"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "keydown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "fs"?: string | number;
  "color"?: string | number;
  "ico"?: unknown;
  "mode"?: unknown;
  "label"?: React.ReactNode;
};
export interface FileLinkTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
    "color"?: unknown;
  }) => React.ReactNode;
}
export function FileLinkTemplate({
  values,
  slots = {}
}: {
  values: FileLinkTemplateValues;
  slots?: FileLinkTemplateSlots;
}) {
  return <>
    <span role="link" tabIndex={0} draggable={values.draggable} onDragStart={values.dragStart} aria-label={values.aria as React.AriaAttributes["aria-label"]} data-hbs-file={values.path} data-hbs-line={values.line} onClick={values.click} onAuxClick={values.aux} onContextMenu={values.context} onKeyDown={values.keydown} onMouseEnter={values.tipEnter} onMouseLeave={values.tipLeave} className={["hbs-filelink-1"].filter(Boolean).join(' ')} style={{
      "display": "inline-flex",
      "alignItems": "center",
      "gap": "4px",
      "maxWidth": "100%",
      "verticalAlign": "-2px",
      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
      "fontSize": values.fs,
      "lineHeight": "1.35",
      "background": "var(--code-bg)",
      "borderRadius": "5px",
      "padding": "1.5px 6px",
      "color": values.color,
      "cursor": "pointer",
      "textDecoration": "none"
    } as CSSProperties}>
      <span className="sc-host" data-sc-name="鸿宝书 文件图标">
        {slots.FileIcon?.({
          "kind": "file",
          "path": values.path,
          "size": values.ico,
          "mode": values.mode,
          "color": values.color
        })}
      </span>
      <span style={{
        "minWidth": "0",
        "overflow": "hidden",
        "textOverflow": "ellipsis",
        "whiteSpace": "nowrap"
      } as CSSProperties}>
        {values.label}
      </span>
    </span>
  </>;
}
