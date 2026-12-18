// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './FilesSidebarTemplate.css';
export type FilesSidebarTemplateValues = {
  "pinnedFiles"?: unknown;
  "fileTree"?: unknown;
  "fileCount"?: unknown;
  "fileIconMode"?: unknown;
  "goDiff"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "diffSummary"?: React.ReactNode;
};
export interface FilesSidebarTemplateSlots {
  FileTree?: (props: {
    "pinned"?: unknown;
    "nodes"?: unknown;
    "count"?: unknown;
    "iconMode"?: unknown;
    "compact"?: unknown;
  }) => React.ReactNode;
}
export function FilesSidebarTemplate({
  values,
  slots = {}
}: {
  values: FilesSidebarTemplateValues;
  slots?: FilesSidebarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    <div style={{
      "flex": "1",
      "overflowY": "auto",
      "minHeight": "0"
    } as CSSProperties}>
      <div className="sc-host" data-sc-name="鸿宝书 文件树">
        {slots.FileTree?.({
          "pinned": values.pinnedFiles,
          "nodes": values.fileTree,
          "count": values.fileCount,
          "iconMode": values.fileIconMode,
          "compact": false
        })}
      </div>
    </div>
    <button type="button" onClick={values.goDiff} data-hbs-tooltip={uiText("打开 Diff 工作区")} className={["hbs-filessidebar-1"].filter(Boolean).join(' ')} style={{
      "flex": "none",
      "height": "34px",
      "display": "flex",
      "alignItems": "center",
      "gap": "7px",
      "padding": "0 12px",
      "marginRight": "4px",
      "borderTop": "1px solid var(--border-subtle)",
      "cursor": "pointer",
      "color": "var(--text-secondary)",
      "fontSize": "12px"
    } as CSSProperties}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        <line x1="6" y1="3" x2="6" y2="15" />
        <circle cx="18" cy="6" r="3" />
        <circle cx="6" cy="18" r="3" />
        <path d="M18 9a9 9 0 0 1-9 9" />
      </svg>
      <span>
        {values.diffSummary}
      </span>
      <div style={{
        "flex": "1"
      } as CSSProperties} />
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
        "flex": "none"
      } as CSSProperties}>
        <path d="m9 18 6-6-6-6" />
      </svg>
    </button>
  </>;
}
