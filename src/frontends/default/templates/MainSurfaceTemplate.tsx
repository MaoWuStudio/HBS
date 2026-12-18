// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type MainSurfaceTemplateValues = {
  "knowledgeSurfaceDisplay"?: string | number;
  "contentRef"?: React.Ref<HTMLDivElement>;
};
export interface MainSurfaceTemplateSlots {
  FindBar?: React.ReactNode;
  Content?: React.ReactNode;
}
export function MainSurfaceTemplate({
  values,
  slots = {}
}: {
  values: MainSurfaceTemplateValues;
  slots?: MainSurfaceTemplateSlots;
}) {
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：母版 Q2 起主工作面里多一张「Design 首页」（data-surface="design"），C4 定了基础版不做，这里不转。 */}
    <div data-surface="knowledge" style={{
      "flex": "1",
      "minWidth": "0",
      "display": values.knowledgeSurfaceDisplay,
      "background": "var(--surface-1)",
      "borderRadius": "var(--hbs-pane-radius, 10px 0 0 0)",
      "border": "1px solid var(--border-subtle)",
      "borderTopWidth": "var(--hbs-pane-top-border, 1px)",
      "borderRight": "none",
      "borderBottom": "none",
      "overflow": "hidden"
    } as CSSProperties}>
      <div ref={values.contentRef} style={{
        "flex": "1",
        "minWidth": "0",
        "minHeight": "0",
        "display": "flex",
        "flexDirection": "column"
      } as CSSProperties}>
        {slots.FindBar}
        {slots.Content}
      </div>
    </div>
  </>;
}
