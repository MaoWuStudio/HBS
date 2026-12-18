// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './ActivityTemplate.css';
export type ActivityStepTemplateValues = {
  "stepClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "stepTitle"?: string;
  "stepIcon1"?: string | number;
  "stepIcon2"?: string | number;
  "stepText"?: React.ReactNode;
  "stepMono"?: React.ReactNode;
  "stepMeta"?: React.ReactNode;
  "stepMonoOn"?: boolean;
  /** 有 mono 时短标签固定、让长的那截去省略；没有 mono 时标签自己占满。 */
  "stepLabelFlex"?: string | number;
  "stepSweepOn"?: boolean;
  "stepExpandable"?: boolean;
  "stepRot"?: string | number;
  "stepOpen"?: boolean;
};
export interface ActivityStepTemplateSlots {
  Body?: React.ReactNode;
}
export function ActivityStepTemplate({
  values,
  slots = {}
}: {
  values: ActivityStepTemplateValues;
  slots?: ActivityStepTemplateSlots;
}) {
  const expandable = values.stepExpandable !== false;
  return <>
    <div>
      <div role={expandable ? "button" : undefined} tabIndex={expandable ? 0 : undefined} aria-expanded={expandable ? Boolean(values.stepOpen) : undefined} onKeyDown={expandable ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); values.stepClick?.(event) } } : undefined} onClick={expandable ? values.stepClick : undefined} title={values.stepTitle} className={expandable ? "hbs-activity-step" : undefined} style={{
        "display": "flex",
        "position": values.stepMeta ? "relative" : undefined,
        "alignItems": "center",
        "gap": "7px",
        "maxWidth": "100%",
        "height": values.stepMeta ? undefined : "26px",
        "minHeight": values.stepMeta ? "26px" : undefined,
        "flexWrap": values.stepMeta ? "wrap" : undefined,
        "padding": values.stepMeta ? "0 24px 0 8px" : "0 8px",
        "marginLeft": "-8px",
        "borderRadius": "7px",
        "cursor": expandable ? "pointer" : "default",
        "color": "var(--text-faint)",
        "fontSize": "12px"
      } as CSSProperties}>
        <svg className={values.stepSweepOn ? "hbs-activity-icon-breathe" : undefined} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none"
        } as CSSProperties}>
          <path d={values.stepIcon1 as React.ComponentProps<"path">["d"]} />
          <path d={values.stepIcon2 as React.ComponentProps<"path">["d"]} />
        </svg>
        <span className={values.stepSweepOn ? "hbs-activity-sweep" : undefined} style={{
          "flex": values.stepLabelFlex ?? "1 1 0",
          "minWidth": "0",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap",
          "textAlign": "left",
          ...(values.stepSweepOn ? { "--sweep-rest": "var(--text-faint)", "--sweep-peak": "var(--text-secondary)" } : {})
        } as CSSProperties}>
          {values.stepText}
        </span>
        {Boolean(values.stepMonoOn) && <>
          <span className={values.stepSweepOn ? "hbs-activity-sweep" : undefined} style={{
            "flex": "1",
            "minWidth": "0",
            "overflow": "hidden",
            "textOverflow": "ellipsis",
            "whiteSpace": "nowrap",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
            "fontSize": "11.5px",
            "color": values.stepSweepOn ? undefined : "var(--text-secondary)",
            ...(values.stepSweepOn ? { "--sweep-rest": "var(--text-faint)", "--sweep-peak": "var(--text-secondary)" } : {})
          } as CSSProperties}>
            {values.stepMono}
          </span>
        </>}
        {values.stepMeta && <span className={values.stepSweepOn ? 'hbs-activity-sweep' : undefined} style={{ flex: '0 1 auto', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', ...(values.stepSweepOn ? { '--sweep-rest': 'var(--text-faint)', '--sweep-peak': 'var(--text-secondary)' } : {}) } as CSSProperties}>· {values.stepMeta}</span>}
        {expandable && <>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none",
            "transform": "rotate(" + (values.stepRot ?? '') + ")",
            ...(values.stepMeta ? { "position": "absolute", "right": "8px", "top": "7px" } : {}),
            "transition": "transform 150ms ease"
          } as CSSProperties}>
            <path d="m9 18 6-6-6-6" />
          </svg>
        </>}
      </div>
      {Boolean(values.stepOpen) && <>
        <div style={{
          "margin": "2px 0 8px"
        } as CSSProperties}>
          {slots.Body}
        </div>
      </>}
    </div>
  </>;
}
