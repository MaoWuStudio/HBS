// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type AssistantMessageTemplateValues = {
  "replyId"?: string | number;
  "sessionId"?: string;
};
export interface AssistantMessageTemplateSlots {
  Body?: React.ReactNode;
  Artifacts?: React.ReactNode;
  Sources?: React.ReactNode;
  Toolbar?: React.ReactNode;
}
export function AssistantMessageTemplate({
  values,
  slots = {}
}: {
  values: AssistantMessageTemplateValues;
  slots?: AssistantMessageTemplateSlots;
}) {
  return <>
    <div data-hbs-reply={values.replyId} data-message-id={values.replyId} data-session-id={values.sessionId} style={{
      "fontFamily": "var(--hbs-content-font-family, inherit)",
      "fontSize": "var(--hbs-content-font-size, 14px)",
      "fontWeight": "var(--hbs-content-font-weight, 400)",
      "lineHeight": "1.85",
      "color": "var(--text-primary)",
      "marginBottom": "28px"
    } as CSSProperties}>
      {slots.Body}
      {slots.Artifacts && <div style={{ margin: '10px 0 0' }}>{slots.Artifacts}</div>}
      {slots.Sources}
      {slots.Toolbar}
    </div>
  </>;
}
