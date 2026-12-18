// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 面板内容.dc.html. Baseline SHA-256: 0095b1fece7915d4f1da6f4d4bb8392a29f46975d3ef1e8ee5bb7d99b7b9ed36. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './PanelContentTemplate.css';
import './ConversationLayout.css';
export type PanelContentTemplateValues = {
  "isSession"?: boolean;
  "columnDragActive"?: boolean;
  "columnDragEnter"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDragOver"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDragLeave"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDrop"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "onSideScroll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "readingWidthPx"?: string | number;
  "toBottomEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toBottomLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "onScrollBottom"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "scrollBottomOpacity"?: string | number;
  "scrollBottomHit"?: string | number;
  "userMsg"?: React.ReactNode;
  "toggleThink"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "thinkRot"?: string | number;
  "thinkOpen"?: boolean;
  "thinkText"?: React.ReactNode;
  "replyLead"?: React.ReactNode;
  "toggleTool"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "toolLine"?: React.ReactNode;
  "toolRot"?: string | number;
  "toolOpen"?: boolean;
  "toolDetail"?: readonly (React.ReactNode)[];
  "replyTail"?: React.ReactNode;
  "sideSelBg"?: string | number;
  "sideSelText"?: React.ReactNode;
  "replyTailPost"?: React.ReactNode;
  "sideSelOn"?: boolean;
  "sideAddSelf"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sideCross"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sentTurns"?: readonly {
    "id"?: string | number;
    "hasAtts"?: boolean;
    "atts"?: unknown;
    "quotes"?: readonly {
      "text"?: React.ReactNode;
      "note"?: boolean;
      "noteLine"?: React.ReactNode;
    }[];
    "hasText"?: boolean;
    "text"?: React.ReactNode;
    "at"?: unknown;
    "timeTip"?: unknown;
    "copy"?: unknown;
    "edit"?: unknown;
    "hasReply"?: boolean;
    "reply"?: React.ReactNode;
    "replyCopy"?: unknown;
  }[];
  "fileIconMode"?: unknown;
  "openSentCap"?: unknown;
  "capTipEnter"?: unknown;
  "capTipLeave"?: unknown;
  "onFilesFn"?: unknown;
  "inputValue"?: unknown;
  "focused"?: unknown;
  "slashVM"?: unknown;
  "capsVM"?: unknown;
  "kitChips"?: unknown;
  "plusVM"?: unknown;
  "onInput"?: unknown;
  "onKey"?: unknown;
  "onFocus"?: unknown;
  "onBlur"?: unknown;
  "send"?: unknown;
  "togglePlus"?: unknown;
  "closePlus"?: unknown;
  "kitOnChip"?: unknown;
  "kitOnMic"?: unknown;
};
export interface PanelContentTemplateSlots {
  Messages?: React.ReactNode;
  Interruptions?: React.ReactNode;
  SentAttachments?: (props: {
    "atts"?: unknown;
    "mode"?: unknown;
    "onOpen"?: unknown;
    "onTipEnter"?: unknown;
    "onTipLeave"?: unknown;
  }) => React.ReactNode;
  MessageToolbar?: (props: {
    "role"?: unknown;
    "at"?: unknown;
    "timeTip"?: unknown;
    "onCopy"?: unknown;
    "onEdit"?: unknown;
  }) => React.ReactNode;
  Composer?: (props: {
    "onFiles"?: unknown;
    "iconMode"?: unknown;
    "value"?: unknown;
    "placeholder"?: unknown;
    "blocked"?: unknown;
    "focused"?: unknown;
    "generating"?: unknown;
    "showMic"?: unknown;
    "slash"?: unknown;
    "caps"?: unknown;
    "chips"?: unknown;
    "plus"?: unknown;
    "onInput"?: unknown;
    "onKey"?: unknown;
    "onFocus"?: unknown;
    "onBlur"?: unknown;
    "onSend"?: unknown;
    "onPlus"?: unknown;
    "onPlusClose"?: unknown;
    "onChip"?: unknown;
    "onMic"?: unknown;
  }) => React.ReactNode;
}
export function PanelContentTemplate({
  values,
  slots = {}
}: {
  values: PanelContentTemplateValues;
  slots?: PanelContentTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：母版这张面板内容自带一段样例消息（思考 / 工具行 / 选区菜单 / 已发轮次），
        真前端把它整段换成 Messages 槽位，由消息流按真实数据渲染；滚动区标 data-hbs-msgscroll="session"（母版是 data-hbs-sidescroll），
        消息导航 / 选区菜单靠它找滚动容器；侧边选中菜单拆成 SideSelectionTemplate。
        母版的绑定对象上下文卡（isContext：属性 / 被引用 / 提醒 / 操作，文案写死）没有调用点，已删（2026-10-05）。 */}
    <div style={{
      "height": "100%",
      "minHeight": "0",
      "display": "grid",
      "gridTemplateRows": "minmax(0,1fr)",
      "gridTemplateColumns": "minmax(0,1fr)",
      "overflow": "hidden",
      "fontFamily": "var(--font-family, 'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif)",
      "fontSize": "13px",
      "color": "var(--text-primary)"
    } as CSSProperties}>
      {Boolean(values.isSession) && <>
        <div className="hbs-conversation-column" data-column-drag-active={values.columnDragActive ? '1' : undefined} onDragEnter={values.columnDragEnter} onDragOver={values.columnDragOver} onDragLeave={values.columnDragLeave} onDrop={values.columnDrop} style={{
          "position": "relative",
          "minHeight": "0",
          "display": "flex",
          "flexDirection": "column",
          "overflow": "hidden"
        } as CSSProperties}>
          {Boolean(values.columnDragActive) && (
            <>
              <div
                data-hbs-conversation-drop-scrim="1"
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  inset: '0',
                  zIndex: 1,
                  pointerEvents: 'none',
                  background: 'color-mix(in srgb, color-mix(in srgb, var(--surface-1) 92%, var(--accent) 8%) 58%, transparent)',
                }}
              />
              <div
                data-hbs-conversation-drop-frame="1"
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  inset: '6px',
                  zIndex: 4,
                  pointerEvents: 'none',
                  borderRadius: '12px',
                  border: '1.5px dashed color-mix(in srgb, var(--accent) 36%, transparent)',
                }}
              />
            </>
          )}
          <div data-hbs-msgscroll="session" onScroll={values.onSideScroll} style={{
            "flex": "1",
            "minHeight": "0",
            "overflowY": "auto"
          } as CSSProperties}>
            <div className="hbs-conversation-messages" style={{
              "maxWidth": values.readingWidthPx,
              "margin": "0 auto",
              "padding": "28px 24px 32px"
            } as CSSProperties}>
              {slots.Messages}
            </div>
          </div>
          <div className="hbs-conversation-input" style={{
            "position": "relative",
            "zIndex": "2",
            "flex": "none",
            "padding": "6px 24px 16px"
          } as CSSProperties}>
            <div aria-hidden="true" style={{
              "position": "absolute",
              "left": "0",
              "right": "0",
              "top": "-64px",
              "height": "64px",
              "pointerEvents": "none",
              "opacity": values.columnDragActive ? "0.28" : "1",
              "transition": "opacity 140ms ease",
              "background": "linear-gradient(to bottom,color-mix(in srgb,var(--surface-1) 0%,transparent) 0%,color-mix(in srgb,var(--surface-1) 4%,transparent) 30%,color-mix(in srgb,var(--surface-1) 13%,transparent) 50%,color-mix(in srgb,var(--surface-1) 32%,transparent) 68%,color-mix(in srgb,var(--surface-1) 66%,transparent) 82%,color-mix(in srgb,var(--surface-1) 90%,transparent) 92%,var(--surface-1) 100%)"
            } as CSSProperties} />
            {/* 回到底部：和主会话同一套，只是小一档 */}
            <div style={{
              "position": "absolute",
              "left": "0",
              "right": "0",
              "top": "-32px",
              "display": "flex",
              "justifyContent": "center",
              "pointerEvents": "none"
            } as CSSProperties}>
              <button type="button" aria-label={uiText("回到底部")} onMouseEnter={values.toBottomEnter} onMouseLeave={values.toBottomLeave} onClick={values.onScrollBottom} className={["hbs-panelcontent-11"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "width": "26px",
                "height": "26px",
                "borderRadius": "50%",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--border-strong)",
                "boxShadow": "var(--shadow-float)",
                "color": "var(--text-secondary)",
                "transition": "opacity 120ms ease",
                "opacity": values.scrollBottomOpacity,
                "pointerEvents": values.scrollBottomHit
              } as CSSProperties}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 5v14" />
                  <path d="m19 12-7 7-7-7" />
                </svg>
              </button>
            </div>
            <div style={{
              "maxWidth": values.readingWidthPx,
              "margin": "0 auto",
              "position": "relative"
            } as CSSProperties}>
              <div className="sc-host" data-sc-name="鸿宝书 输入器">
                {slots.Composer?.({
                  "onFiles": values.onFilesFn,
                  "iconMode": values.fileIconMode,
                  "value": values.inputValue,
                  "placeholder": uiText("就当前绑定对象提问或下达任务…"),
                  "blocked": false,
                  "focused": values.focused,
                  "generating": false,
                  "showMic": true,
                  "slash": values.slashVM,
                  "caps": values.capsVM,
                  "chips": values.kitChips,
                  "plus": values.plusVM,
                  "onInput": values.onInput,
                  "onKey": values.onKey,
                  "onFocus": values.onFocus,
                  "onBlur": values.onBlur,
                  "onSend": values.send,
                  "onPlus": values.togglePlus,
                  "onPlusClose": values.closePlus,
                  "onChip": values.kitOnChip,
                  "onMic": values.kitOnMic
                })}
              </div>
              {slots.Interruptions}
            </div>
          </div>
        </div>
      </>}
    </div>
  </>;
}
