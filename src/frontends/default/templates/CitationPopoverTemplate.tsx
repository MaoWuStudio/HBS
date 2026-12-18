// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type CitationPopoverTemplateValues = {
  "srcPopHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "srcPopOut"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "srcPopLeft"?: string | number;
  "srcPopTop"?: string | number;
  "srcPop"?: {
    "domain"?: unknown;
    "title"?: unknown;
    "url"?: unknown;
    "snippet"?: unknown;
  };
  "openSource"?: unknown;
};
export interface CitationPopoverTemplateSlots {
  Sources?: (props: {
    "form"?: unknown;
    "domain"?: unknown;
    "label"?: unknown;
    "url"?: unknown;
    "snippet"?: unknown;
    "size"?: unknown;
    "onOpen"?: unknown;
  }) => React.ReactNode;
}
export function CitationPopoverTemplate({
  values,
  slots = {}
}: {
  values: CitationPopoverTemplateValues;
  slots?: CitationPopoverTemplateSlots;
}) {
  return <>
    <div data-screen-label="来源角标浮层" onMouseEnter={values.srcPopHold} onMouseLeave={values.srcPopOut} style={{
      "position": "fixed",
      "left": values.srcPopLeft,
      "top": values.srcPopTop,
      "width": "280px",
      "padding": "2px",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "11px",
      "boxShadow": "var(--shadow-pop)",
      "zIndex": "126"
    } as CSSProperties}>
      <div className="sc-host" data-sc-name="鸿宝书 来源">
        {slots.Sources?.({
          "form": "row",
          "domain": values.srcPop?.domain,
          "label": values.srcPop?.title,
          "url": values.srcPop?.url,
          "snippet": values.srcPop?.snippet,
          "size": "16",
          "onOpen": values.openSource
        })}
      </div>
    </div>
  </>;
}
