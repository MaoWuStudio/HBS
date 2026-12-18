// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 文件树.dc.html. Baseline SHA-256: f1668d92df3644c93ae2018aa8e570e6407fe906235557dde3602af203c7e34f. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './FileTreeTemplate.css';
export type FileTreeTemplateValues = {
  "pad"?: string | number;
  "pinnedList"?: readonly {
    "path"?: boolean | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "weight"?: string | number;
    "color"?: string | number;
    "label"?: React.ReactNode;
  }[];
  "rowH"?: string | number;
  "iconMode"?: unknown;
  "fs"?: string | number;
  "count"?: React.ReactNode;
  "nodeList"?: readonly {
    "path"?: boolean | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "indent"?: string | number;
    "bg"?: string | number;
    "isFolder"?: boolean;
    "rot"?: string | number;
    "isFile"?: boolean;
    "weight"?: string | number;
    "color"?: string | number;
    "name"?: React.ReactNode;
    "hasBadge"?: boolean;
    "badgeTitle"?: boolean | string | number;
    "badgeColor"?: string | number;
    "badgeBg"?: string | number;
    "badge"?: React.ReactNode;
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
};
export interface FileTreeTemplateSlots {
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
    "color"?: unknown;
  }) => React.ReactNode;
}
export function FileTreeTemplate({
  values,
  slots = {}
}: {
  values: FileTreeTemplateValues;
  slots?: FileTreeTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div style={{
      "padding": values.pad
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "height": "24px",
        "padding": "0 4px",
        "color": "var(--text-tertiary)",
        "fontSize": "11px",
        "fontWeight": "500"
      } as CSSProperties}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
        <span>
          {uiText("已固定")}
        </span>
      </div>
      {(values.pinnedList ?? []).map((p, index0) => <Fragment key={index0}>
        <button type="button" aria-label={p?.path as React.AriaAttributes["aria-label"]} onClick={p?.click} className={["hbs-block", "hbs-filetree-1"].filter(Boolean).join(' ')} style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "7px",
          "width": "100%",
          "height": values.rowH,
          "padding": "0 8px",
          "borderRadius": "7px",
          "cursor": "pointer",
          "background": p?.bg
        } as CSSProperties}>
          <div className="sc-host" data-sc-name="鸿宝书 文件图标">
            {slots.FileIcon?.({
              "kind": "file",
              "path": p?.path,
              "size": "16",
              "mode": values.iconMode,
              "color": "var(--text-tertiary)"
            })}
          </div>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "textAlign": "left",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap",
            "fontSize": values.fs,
            "fontWeight": p?.weight,
            "color": p?.color
          } as CSSProperties}>
            {p?.label}
          </span>
        </button>
      </Fragment>)}
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "height": "24px",
        "padding": "0 4px",
        "marginTop": "10px",
        "color": "var(--text-tertiary)",
        "fontSize": "11px",
        "fontWeight": "500"
      } as CSSProperties}>
        <span>
          {uiText("工作区文件")}
        </span>
        <span style={{
          "color": "var(--text-faint)",
          "fontWeight": "400"
        } as CSSProperties}>
          {values.count}
        </span>
      </div>
      {(values.nodeList ?? []).map((node, index1) => <Fragment key={index1}>
        <div role="button" tabIndex={0} aria-label={node?.path as React.AriaAttributes["aria-label"]} onClick={node?.click} className={["hbs-block", "hbs-filetree-2"].filter(Boolean).join(' ')} style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "6px",
          "height": values.rowH,
          "padding": "0 6px 0 " + (node?.indent ?? '') + "px",
          "borderRadius": "7px",
          "cursor": "pointer",
          "background": node?.bg
        } as CSSProperties}>
          {Boolean(node?.isFolder) && <>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none",
              "transform": "rotate(" + (node?.rot ?? '') + ")",
              "transition": "transform 150ms ease"
            } as CSSProperties}>
              <path d="m9 18 6-6-6-6" />
            </svg>
          </>}
          {Boolean(node?.isFile) && <>
            <div className="sc-host" data-sc-name="鸿宝书 文件图标">
              {slots.FileIcon?.({
                "kind": "file",
                "path": node?.path,
                "size": "16",
                "mode": values.iconMode,
                "color": "var(--text-tertiary)"
              })}
            </div>
          </>}
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap",
            "fontSize": values.fs,
            "fontWeight": node?.weight,
            "color": node?.color
          } as CSSProperties}>
            {node?.name}
          </span>
          {Boolean(node?.hasBadge) && <>
            <span role="img" aria-label={node?.badgeTitle as React.AriaAttributes["aria-label"]} style={{
              "flex": "none",
              "width": "14px",
              "height": "14px",
              "borderRadius": "4px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "fontSize": "10px",
              "fontWeight": "600",
              "color": node?.badgeColor,
              "background": node?.badgeBg
            } as CSSProperties}>
              {node?.badge}
            </span>
          </>}
          <button type="button" aria-label={uiText("更多操作")} onClick={node?.more} className={["hbs-handle", "hbs-filetree-3"].filter(Boolean).join(' ')} style={{
            "width": "20px",
            "height": "20px",
            "borderRadius": "5px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "color": "var(--text-tertiary)",
            "flex": "none"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <circle cx="12" cy="12" r="1" />
              <circle cx="19" cy="12" r="1" />
              <circle cx="5" cy="12" r="1" />
            </svg>
          </button>
        </div>
      </Fragment>)}
    </div>
  </>;
}
