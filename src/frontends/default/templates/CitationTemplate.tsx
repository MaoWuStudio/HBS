// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './CitationTemplate.css';
export type CitationTemplateValues = {
  "note1"?: {
    "aria"?: boolean | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "label"?: React.ReactNode;
    "key"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
};
export interface CitationTemplateSlots {}
export function CitationTemplate({
  values,
  slots = {}
}: {
  values: CitationTemplateValues;
  slots?: CitationTemplateSlots;
}) {
  return <>
    <sup style={{
      "lineHeight": "0"
    } as CSSProperties}>
      <span role="link" tabIndex={0} aria-label={values.note1?.aria as React.AriaAttributes["aria-label"]} onClick={values.note1?.click} onKeyDown={values.note1?.key} onMouseEnter={values.note1?.enter} onMouseLeave={values.note1?.leave} className={["hbs-citation-1"].filter(Boolean).join(' ')} style={{
        "display": "inline-flex",
        "alignItems": "center",
        "justifyContent": "center",
        "minWidth": "14px",
        "height": "14px",
        "padding": "0 3px",
        "margin": "0 1px",
        "borderRadius": "4px",
        "background": "var(--code-bg)",
        "fontSize": "11px",
        "fontWeight": "500",
        "color": "var(--text-secondary)",
        "cursor": "pointer"
      } as CSSProperties}>
        {values.note1?.label}
      </span>
    </sup>
  </>;
}
