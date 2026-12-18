// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './WorkspaceGroupTemplate.css';
export type WorkspaceGroupTemplateValues = {
  "wsAliveB"?: boolean;
  "groupId"?: string | number;
  "toggleGroupB"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "wsHoverB"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "groupTop"?: string | number;
  "groupBRot"?: string | number;
  "wsNameB"?: React.ReactNode;
  "groupCount"?: React.ReactNode;
  "tipWsOps"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "wsRowB"?: {
    "more"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "newChat"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "tipWsNewChat"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "groupBOpen"?: boolean;
};
export interface WorkspaceGroupTemplateSlots {
  Rows?: React.ReactNode;
}
export function WorkspaceGroupTemplate({
  values,
  slots = {}
}: {
  values: WorkspaceGroupTemplateValues;
  slots?: WorkspaceGroupTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {Boolean(values.wsAliveB) && <>
      <div role="button" tabIndex={0} data-ws-id={values.groupId} onClick={values.toggleGroupB} onMouseEnter={values.wsHoverB?.enter} onMouseLeave={values.wsHoverB?.leave} className={["hbs-block", "hbs-workspacegroup-1"].filter(Boolean).join(' ')} style={{
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "height": "26px",
        "padding": "0 4px",
        "marginTop": values.groupTop,
        "cursor": "pointer",
        "color": "var(--text-tertiary)",
        "fontSize": "11.5px",
        "borderRadius": "6px"
      } as CSSProperties}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
          "flex": "none",
          "transform": "rotate(" + (values.groupBRot ?? '') + ")",
          "transition": "transform 150ms ease"
        } as CSSProperties}>
          <path d="m9 18 6-6-6-6" />
        </svg>
        <span style={{
          "fontWeight": "500",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap",
          "minWidth": "0"
        } as CSSProperties}>
          {values.wsNameB}
        </span>
        <span style={{
          "flex": "none",
          "color": "var(--text-faint)"
        } as CSSProperties}>
          {values.groupCount}
        </span>
        <span style={{
          "flex": "1",
          "minWidth": "4px"
        } as CSSProperties} />
        <div className={["hbs-handle"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "gap": "1px",
          "marginRight": "-2px"
        } as CSSProperties}>
          <button type="button" aria-label={uiText("工作区操作")} onMouseEnter={values.tipWsOps?.enter} onMouseLeave={values.tipWsOps?.leave} onClick={values.wsRowB?.more} className={["hbs-workspacegroup-2"].filter(Boolean).join(' ')} style={{
            "width": "20px",
            "height": "20px",
            "borderRadius": "5px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <circle cx="12" cy="12" r="1" />
              <circle cx="19" cy="12" r="1" />
              <circle cx="5" cy="12" r="1" />
            </svg>
          </button>
          <button type="button" aria-label={uiText("在此工作区新建对话")} onMouseEnter={values.tipWsNewChat?.enter} onMouseLeave={values.tipWsNewChat?.leave} onClick={values.wsRowB?.newChat} className={["hbs-workspacegroup-3"].filter(Boolean).join(' ')} style={{
            "width": "20px",
            "height": "20px",
            "borderRadius": "5px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
              <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z" />
            </svg>
          </button>
        </div>
      </div>
      {Boolean(values.groupBOpen) && <>
        <div style={{
          "display": "flex",
          "flexDirection": "column",
          "gap": "1px",
          "paddingLeft": "2px"
        } as CSSProperties}>
          {slots.Rows}
        </div>
      </>}
    </>}
  </>;
}
