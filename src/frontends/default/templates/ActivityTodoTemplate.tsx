// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ActivityTemplate.css';
export type ActivityTodoRow = {
  "mark"?: React.ReactNode;
  "color"?: string | number;
  "deco"?: string | number;
  "text"?: React.ReactNode;
};
export type ActivityTodoTemplateValues = {
  "todoRows"?: readonly ActivityTodoRow[];
};
function TodoRows({ rows }: { rows: readonly ActivityTodoRow[] }) {
  return <>
    {rows.map((tv, index) => <Fragment key={index}>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "minHeight": "22px",
        "fontSize": "12px",
        "color": tv?.color,
        "textDecoration": tv?.deco,
        "textDecorationThickness": "1px"
      } as CSSProperties}>
        <span style={{
          "flex": "none",
          "width": "13px",
          "textAlign": "center",
          "fontSize": "13px",
          "lineHeight": 1
        } as CSSProperties}>
          {tv?.mark}
        </span>
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          {tv?.text}
        </span>
      </div>
    </Fragment>)}
  </>;
}
/** 待办子行展开后的快照：只读，不做复选框。 */
export function ActivityTodoTemplate({
  values
}: {
  values: ActivityTodoTemplateValues;
}) {
  return <>
    <div style={{
      "display": "flex",
      "flexDirection": "column",
      "gap": "1px",
      "padding": "7px 12px",
      "borderRadius": "9px",
      "background": "var(--code-bg)"
    } as CSSProperties}>
      <TodoRows rows={values.todoRows ?? []} />
    </div>
  </>;
}
