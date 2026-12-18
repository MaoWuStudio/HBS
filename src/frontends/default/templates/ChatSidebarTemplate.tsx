// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ChatSidebarTemplate.css';
export type ChatSidebarTemplateValues = {
  "peekHold"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "peekRelease"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sbPos"?: string | number;
  "sbInset"?: string | number;
  "sbZ"?: string | number;
  "sbBg"?: string | number;
  "sbShadow"?: string | number;
  "chatSidebarDisplay"?: string | number;
  "chatSidebarWidth"?: string | number;
  "sbTransition"?: string | number;
  "sbHidden"?: boolean;
  "sbPeek"?: boolean;
  "sbInnerWidth"?: string | number;
  "filterActiveBg"?: string | number;
  "filterActiveColor"?: string | number;
  "filterActiveWeight"?: string | number;
  "filterActive"?: boolean | string | number;
  "pickActive"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "filterArchivedBg"?: string | number;
  "filterArchivedColor"?: string | number;
  "filterArchivedWeight"?: string | number;
  "filterArchived"?: boolean | string | number;
  "pickArchived"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "convEmpty"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface ChatSidebarTemplateSlots {
  Groups?: React.ReactNode;
}
export function ChatSidebarTemplate({
  values,
  slots = {}
}: {
  values: ChatSidebarTemplateValues;
  slots?: ChatSidebarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：两个 tab 用 role="tab" / aria-selected 而不是母版的 aria-pressed，值名沿用 filterActive / pickActive
        （测试钉住的可达性语义）；外层的 peek / 拖宽过渡（hbs-sidebar-motion、data-closed、inert、sbPeek，定位样式挪到内层）是真前端的工程项，母版没有；
        分组与会话行拆成 WorkspaceGroup / SessionRow / SessionSideRow / SessionGroupMore 四张子模板，经 Groups 槽位装回。 */}
    <div data-screen-label="会话侧栏" data-surface="chat-sidebar" className="hbs-sidebar-motion" data-closed={values.sbHidden || undefined} inert={values.sbHidden} aria-hidden={values.sbHidden || undefined} onMouseEnter={values.peekHold} onMouseLeave={values.peekRelease} style={{
      "position": "relative",
      "display": values.chatSidebarDisplay,
      "flex": "none",
      "width": values.chatSidebarWidth,
      "overflow": values.sbPeek ? "visible" : "hidden",
      "transition": values.sbTransition
    } as CSSProperties}>
      <div style={{
        "position": values.sbPos,
        "inset": values.sbInset,
        "zIndex": values.sbZ,
        "boxShadow": values.sbShadow,
        "width": values.sbInnerWidth,
        "height": values.sbPeek ? "auto" : "100%",
        "borderRadius": values.sbPeek ? "var(--hbs-workspace-radius, 12px)" : undefined,
        "overflow": values.sbPeek ? "hidden" : undefined,
        "display": "flex",
        "flexDirection": "column",
        "padding": "2px 0 8px 4px",
        "background": "var(--surface-1)"
      } as CSSProperties}>
        <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "padding": "6px 10px 6px 10px",
          "fontSize": "12px"
        } as CSSProperties}>
          <button type="button" role="tab" aria-selected={values.filterActive as React.AriaAttributes["aria-selected"]} onClick={values.pickActive} className={["hbs-chatsidebar-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "padding": "3px 9px",
            "borderRadius": "6px",
            "fontSize": "12px",
            "cursor": "pointer",
            "background": values.filterActiveBg,
            "color": values.filterActiveColor,
            "fontWeight": values.filterActiveWeight
          } as CSSProperties}>
            {uiText("常驻")}
          </button>
          <button type="button" role="tab" aria-selected={values.filterArchived as React.AriaAttributes["aria-selected"]} onClick={values.pickArchived} className={["hbs-chatsidebar-2"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "padding": "3px 9px",
            "borderRadius": "6px",
            "fontSize": "12px",
            "cursor": "pointer",
            "background": values.filterArchivedBg,
            "color": values.filterArchivedColor,
            "fontWeight": values.filterArchivedWeight
          } as CSSProperties}>
            {uiText("归档")}
          </button>
          <div style={{
            "flex": "1"
          } as CSSProperties} />
          <button type="button" data-hbs-tooltip={uiText("新对话")} onClick={values.convEmpty} className={["hbs-chatsidebar-3"].filter(Boolean).join(' ')} style={{
            "height": "26px",
            "padding": "0 9px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "cursor": "pointer",
            "color": "var(--text-secondary)",
            "fontSize": "12px",
            "flex": "none"
          } as CSSProperties}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M5 12h14" />
              <path d="M12 5v14" />
            </svg>
            <span>
              {uiText("新对话")}
            </span>
          </button>
        </div>
        <div style={{
          "flex": "1",
          "overflowY": "auto",
          "padding": "2px 10px 8px 10px",
          "minHeight": "0"
        } as CSSProperties}>
          {slots.Groups}
        </div>
      </div>
    </div>
  </>;
}
