// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type UserMessageTemplateValues = {
  "turnId"?: string | number;
  "sessionId"?: string;
  "turnLabel"?: string | number;
  "turnSummary"?: string | number;
  "bubbleBg"?: string | number;
  "bubbleBorder"?: string | number;
};
export interface UserMessageTemplateSlots {
  Attachments?: React.ReactNode;
  Body?: React.ReactNode;
  Toolbar?: React.ReactNode;
}
export function UserMessageTemplate({
  values,
  slots = {}
}: {
  values: UserMessageTemplateValues;
  slots?: UserMessageTemplateSlots;
}) {
  return <>
    <div data-hbs-turn={values.turnId} data-message-id={values.turnId} data-session-id={values.sessionId} data-turn-label={values.turnLabel} data-turn-sub={values.turnSummary} style={{
      "display": "flex",
      "flexDirection": "column",
      "alignItems": "flex-end",
      "marginBottom": "16px"
    } as CSSProperties}>
      <div style={{
        "maxWidth": "76%",
        "padding": "10px 14px",
        "borderRadius": "14px 14px 4px 14px",
        "background": values.bubbleBg,
        "border": values.bubbleBorder,
        "fontFamily": "var(--hbs-content-font-family, inherit)",
        "fontSize": "var(--hbs-user-content-font-size, 13.5px)",
        "fontWeight": "var(--hbs-content-font-weight, 400)",
        "lineHeight": "1.75",
        "color": "var(--bubble-text, var(--text-primary))",
        "display": "flex",
        "flexDirection": "column",
        "gap": "8px"
      } as CSSProperties}>
        {slots.Attachments}
        {slots.Body}
      </div>
      {slots.Toolbar}
    </div>
  </>;
}
