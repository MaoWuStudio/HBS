// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 代码块.dc.html. Baseline SHA-256: 8ee091763a2e1e845229961c565d4886fe3b23c9f346745c08154313c600975e. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Check } from 'lucide-react';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './CodeBlockTemplate.css';
export type CodeBlockTemplateValues = {
  "hasPath"?: boolean;
  "path"?: unknown;
  "line"?: unknown;
  "mode"?: unknown;
  "openFile"?: unknown;
  "noPath"?: boolean;
  "langLabel"?: React.ReactNode;
  "wrapOff"?: boolean;
  "toggleWrap"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wrapOn"?: boolean;
  "copy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "copied"?: boolean;
  "rows"?: readonly {
    "num"?: React.ReactNode;
    "toks"?: readonly {
      "c"?: string | number;
      "s"?: React.ReactNode;
    }[];
  }[];
  "hasNums"?: boolean;
  "foldOn"?: boolean;
  "toggleFold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "foldLabel"?: React.ReactNode;
};
export interface CodeBlockTemplateSlots {
  Rows?: (render: (rows: CodeBlockTemplateValues["rows"]) => React.ReactNode) => React.ReactNode;
  RunButton?: React.ReactNode;
  RunResult?: React.ReactNode;
  FileLink?: (props: {
    "path"?: unknown;
    "line"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
    "onOpen"?: unknown;
  }) => React.ReactNode;
}
export function CodeBlockTemplate({
  values,
  slots = {}
}: {
  values: CodeBlockTemplateValues;
  slots?: CodeBlockTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const renderRows = (rows: CodeBlockTemplateValues["rows"]) => (rows ?? []).map((r, index0) => <Fragment key={index0}>
    {Boolean(values.wrapOff) && <>
      <div style={{
        "display": "flex",
        "alignItems": "flex-start",
        "width": "max-content",
        "minWidth": "100%"
      } as CSSProperties}>
        {Boolean(values.hasNums) && <>
          <span aria-hidden="true" style={{
            "flex": "none",
            "width": "34px",
            "whiteSpace": "pre",
            "paddingRight": "10px",
            "textAlign": "right",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "12.5px",
            "lineHeight": "1.65",
            "color": "var(--text-faint)",
            "userSelect": "none"
          } as CSSProperties}>
            {r?.num}
          </span>
        </>}
        <span style={{
          "flex": "none",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "12.5px",
          "lineHeight": "1.65",
          "whiteSpace": "pre"
        } as CSSProperties}>
          {(r?.toks ?? []).map((tk, index1) => <Fragment key={index1}>
            <span style={{
              "color": tk?.c
            } as CSSProperties}>
              {tk?.s}
            </span>
          </Fragment>)}
        </span>
      </div>
    </>}
    {Boolean(values.wrapOn) && <>
      <div style={{
        "display": "flex",
        "alignItems": "flex-start"
      } as CSSProperties}>
        {Boolean(values.hasNums) && <>
          <span aria-hidden="true" style={{
            "flex": "none",
            "width": "34px",
            "whiteSpace": "pre",
            "paddingRight": "10px",
            "textAlign": "right",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "12.5px",
            "lineHeight": "1.65",
            "color": "var(--text-faint)",
            "userSelect": "none"
          } as CSSProperties}>
            {r?.num}
          </span>
        </>}
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "12.5px",
          "lineHeight": "1.65",
          "whiteSpace": "pre-wrap",
          "overflowWrap": "anywhere"
        } as CSSProperties}>
          {(r?.toks ?? []).map((tk, index2) => <Fragment key={index2}>
            <span style={{
              "color": tk?.c
            } as CSSProperties}>
              {tk?.s}
            </span>
          </Fragment>)}
        </span>
      </div>
    </>}
  </Fragment>);

  return <>
    <div style={{
      "width": "100%",
      "minWidth": "0"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "height": "28px",
        "padding": "0 10px",
        "background": "var(--surface-2)",
        "borderRadius": "10px 10px 0 0"
      } as CSSProperties}>
        {Boolean(values.hasPath) && <>
          <div className="sc-host" data-sc-name="鸿宝书 文件链接">
            {slots.FileLink?.({
              "path": values.path,
              "line": values.line,
              "size": "11",
              "mode": values.mode,
              "onOpen": values.openFile
            })}
          </div>
        </>}
        {Boolean(values.noPath) && <>
          <span style={{
            "minWidth": "0",
            "fontSize": "11.5px",
            "color": "var(--text-tertiary)",
            "whiteSpace": "nowrap",
            "overflow": "hidden",
            "textOverflow": "ellipsis"
          } as CSSProperties}>
            {values.langLabel}
          </span>
        </>}
        <div style={{
          "flex": "1",
          "minWidth": "6px"
        } as CSSProperties} />
        {slots.RunButton}
        {Boolean(values.wrapOff) && <>
          <button type="button" aria-label={uiText("自动换行")} aria-pressed="false" onClick={values.toggleWrap} className={["hbs-codeblock-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6h18" />
              <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
              <path d="m16 16-2 2 2 2" />
              <path d="M3 18h4" />
            </svg>
          </button>
        </>}
        {Boolean(values.wrapOn) && <>
          <button type="button" aria-label={uiText("自动换行")} aria-pressed="true" onClick={values.toggleWrap} className={["hbs-codeblock-2"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "background": "var(--selected)",
            "color": "var(--text-primary)"
          } as CSSProperties}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6h18" />
              <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
              <path d="m16 16-2 2 2 2" />
              <path d="M3 18h4" />
            </svg>
          </button>
        </>}
        <button type="button" aria-label={uiText(values.copied ? "已复制" : "复制代码")} data-hbs-tooltip={uiText(values.copied ? "已复制" : "复制代码")} data-copied={values.copied ? "" : undefined} onClick={values.copy} className={["hbs-codeblock-3"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "22px",
          "height": "22px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          {values.copied ? <Check size={14} aria-hidden="true" /> : <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="8" y="8" width="14" height="14" rx="2" />
            <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
          </svg>}
        </button>
      </div>
      <div style={{
        "background": "var(--code-bg)",
        "borderRadius": "0 0 10px 10px",
        "padding": "10px 12px",
        "overflowX": "auto"
      } as CSSProperties}>
        {slots.Rows ? slots.Rows(renderRows) : renderRows(values.rows)}
        {Boolean(values.foldOn) && <>
          <div role="button" tabIndex={0} onClick={values.toggleFold} className={["hbs-codeblock-4"].filter(Boolean).join(' ')} style={{
            "margin": "4px -12px -10px",
            "padding": "7px 12px",
            "borderRadius": "0 0 10px 10px",
            "cursor": "pointer",
            "fontSize": "12px",
            "color": "var(--text-secondary)"
          } as CSSProperties}>
            {values.foldLabel}
          </div>
        </>}
      </div>
      {slots.RunResult}
    </div>
  </>;
}
