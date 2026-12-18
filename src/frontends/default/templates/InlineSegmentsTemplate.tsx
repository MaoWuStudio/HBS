// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 块渲染.dc.html. Baseline SHA-256: 0e66416954cb69706cca88c867e802b6f0a6fe5ead34066e2b78e51e2ecce672. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type InlineSegmentsTemplateValues = {
  "db"?: {
    "segs"?: readonly {
      "isPlain"?: boolean;
      "text"?: React.ReactNode;
      "isBold"?: boolean;
      "isItalic"?: boolean;
      "isStrike"?: boolean;
      "isUnder"?: boolean;
      "isClr"?: boolean;
      "clrColor"?: string | number;
      "clrBg"?: string | number;
      "isCode"?: boolean;
      "isLink"?: boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
  };
};
export interface InlineSegmentsTemplateSlots {}
export function InlineSegmentsTemplate({
  values,
  slots = {}
}: {
  values: InlineSegmentsTemplateValues;
  slots?: InlineSegmentsTemplateSlots;
}) {
  return <>
    {(values.db?.segs ?? []).map((sg, index0) => <Fragment key={index0}>
      {Boolean(sg?.isPlain) && <>
        {sg?.text}
      </>}
      {Boolean(sg?.isBold) && <>
        <b>
          {sg?.text}
        </b>
      </>}
      {Boolean(sg?.isItalic) && <>
        <i>
          {sg?.text}
        </i>
      </>}
      {Boolean(sg?.isStrike) && <>
        <s>
          {sg?.text}
        </s>
      </>}
      {Boolean(sg?.isUnder) && <>
        <u>
          {sg?.text}
        </u>
      </>}
      {Boolean(sg?.isClr) && <>
        <span style={{
          "color": sg?.clrColor,
          "background": sg?.clrBg,
          "borderRadius": "3px"
        } as CSSProperties}>
          {sg?.text}
        </span>
      </>}
      {Boolean(sg?.isCode) && <>
        <code style={{
          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
          "fontSize": "12.5px",
          "background": "var(--code-bg)",
          "borderRadius": "4px",
          "padding": "1px 5px"
        } as CSSProperties}>
          {sg?.text}
        </code>
      </>}
      {Boolean(sg?.isLink) && <>
        <a role="link" tabIndex={0} onClick={sg?.click} style={{
          "cursor": "pointer"
        } as CSSProperties}>
          {sg?.text}
        </a>
      </>}
    </Fragment>)}
  </>;
}
