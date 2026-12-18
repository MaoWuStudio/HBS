// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText';
import brandInverse from '@/assets/brand/hongbaoshu-mark-inverse.png'
import brandStandard from '@/assets/brand/hongbaoshu-mark.png'
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import type * as React from 'react';
import './ChatSurfaceTemplate.css';
import './ConversationLayout.css';
export type ChatSurfaceTemplateValues = {
  "chatSurfaceDisplay"?: string | number;
  "columnDragActive"?: boolean;
  "columnDragEnter"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDragOver"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDragLeave"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "columnDrop"?: React.EventHandler<React.DragEvent<HTMLElement>>;
  "tipHeadWs"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "headWsClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessRenameOff"?: boolean;
  "ctxTitle"?: React.ReactNode;
  "sessRenameClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessRenameTooltip"?: string;
  "sessRenameOn"?: boolean;
  "sessRenameVal"?: string | number;
  "sessRenameInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessRenameKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sessRenameCommit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipSessOps"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "headSessMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "headMenuColor"?: string | number;
  "headMenuBg"?: string | number;
  "panelToggleTitle"?: boolean | string | number | string | number;
  "togglePanelOpen"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hdrPanelColor"?: string | number;
  "hdrPanelBg"?: string | number;
  "messageScrollRef"?: React.Ref<HTMLElement>;
  "onMessageScroll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "scrollBottomTitle"?: string;
  "tipToBottom"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "scrollBottomOpacity"?: string | number;
  "scrollBottomHit"?: string | number;
  "onScrollBottom"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "isEmpty"?: boolean;
  "brandLight"?: boolean;
  "brandDark"?: boolean;
  "emptyWorkspaceDescription"?: React.ReactNode;
  "isChat"?: boolean;
  "readingWidthPx"?: string | number;
  "isRunning"?: boolean;
  "ctxWsPickable"?: boolean;
  "toggleCtxWs"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxWsMenuOpen"?: boolean | string | number;
  "ctxWsBtnColor"?: string | number;
  "ctxWsName"?: React.ReactNode;
  "ctxWsLocked"?: boolean;
  "ctxWsCardClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxWsTooltip"?: string;
  "ctxBranchName"?: React.ReactNode;
  "ctxShowGit"?: boolean;
  "gitChipLabel"?: string;
  "prDotOn"?: boolean;
  "prDotWhy"?: boolean | string | number;
  "prDotColor"?: string | number;
  "prDotGlyph"?: React.ReactNode;
  "toggleGitPop"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "gitChipColor"?: string | number;
  "gitChipDot"?: string | number;
  "gitChipDotBd"?: string | number;
  "gitChipText"?: React.ReactNode;
  "ctxShowWorktree"?: boolean;
  "toggleDest"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "destMenuOpen"?: boolean | string | number;
  "destChipColor"?: string | number;
  "destChipD"?: string | number;
  "destChipD2"?: string | number;
  "destChipText"?: React.ReactNode;
  "ctxShowHost"?: boolean;
  "toggleCtxHost"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxHostMenuOpen"?: boolean | string | number;
  "onComposerFiles"?: unknown;
  "fileIconMode"?: unknown;
  "inputValue"?: unknown;
  "composerPlaceholder"?: unknown;
  "inputBlocked"?: unknown;
  "focused"?: unknown;
  "isGenerating"?: unknown;
  "composerBig"?: unknown;
  "composerPreview"?: unknown;
  "inputBlocks"?: unknown;
  "setComposerBig"?: unknown;
  "setComposerPreview"?: unknown;
  "toastFn"?: unknown;
  "slashVM"?: unknown;
  "capsVM"?: unknown;
  "composerChips"?: unknown;
  "plusVM"?: unknown;
  "onInput"?: unknown;
  "onComposerKey"?: unknown;
  "onFocus"?: unknown;
  "onBlur"?: unknown;
  "send"?: unknown;
  "stopGen"?: unknown;
  "toggleMenuPlus"?: unknown;
  "closeMenus"?: unknown;
  "composerChip"?: unknown;
  "micClick"?: unknown;
};
export interface ChatSurfaceTemplateSlots {
  HeaderActions?: React.ReactNode;
  FindBar?: React.ReactNode;
  EmptyState?: React.ReactNode;
  Messages?: React.ReactNode;
  Composer?: (props: {
    "onFiles"?: unknown;
    "iconMode"?: unknown;
    "value"?: unknown;
    "placeholder"?: unknown;
    "blocked"?: unknown;
    "focused"?: unknown;
    "generating"?: unknown;
    "showMic"?: unknown;
    "big"?: unknown;
    "preview"?: unknown;
    "previewBlocks"?: unknown;
    "onBig"?: unknown;
    "onPreview"?: unknown;
    "onToast"?: unknown;
    "slash"?: unknown;
    "caps"?: unknown;
    "chips"?: unknown;
    "plus"?: unknown;
    "onInput"?: unknown;
    "onKey"?: unknown;
    "onFocus"?: unknown;
    "onBlur"?: unknown;
    "onSend"?: unknown;
    "onStop"?: unknown;
    "onPlus"?: unknown;
    "onPlusClose"?: unknown;
    "onChip"?: unknown;
    "onMic"?: unknown;
  }) => React.ReactNode;
}
export function ChatSurfaceTemplate({
  values,
  slots = {}
}: {
  values: ChatSurfaceTemplateValues;
  slots?: ChatSurfaceTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const parked = values.chatSurfaceDisplay === 'none';
  const column = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = column.current;
    if (!node || parked || typeof ResizeObserver === 'undefined') return;
    // Preserve the actual split (including fractional pixels and pane borders) without
    // a synchronous layout read during navigation or a React update on every drag.
    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.borderBoxSize?.[0];
      if (!box || !box.inlineSize || !box.blockSize || node.hasAttribute('inert')) return;
      node.style.setProperty('--hbs-chat-width', box.inlineSize + 'px');
      node.style.setProperty('--hbs-chat-height', box.blockSize + 'px');
    });
    observer.observe(node, { box: 'border-box' });
    return () => observer.disconnect();
  }, [parked]);
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：消息滚动区多挂 ref / onScroll（messageScrollRef / onMessageScroll，贴底判据与回到底部的显隐由 hook 算）；
        状态 B / C 共用一个容器、标签按 isRunning 切换，消息列经 Messages 槽位装回；品牌图两张按主题二选一走打包资源；
        输入器 / 上下文条动作里的值名沿用真前端 hook 的命名。母版的问答与权限浮层（askOn / permPending）没有调用点，已删（2026-10-05）：
        真前端在 Composer 槽位里渲染 ApprovalTemplate / QuestionTemplate（chat/PrototypeInterruptions.tsx）。 */}
    <div ref={column} className="hbs-conversation-column" data-surface="chat" inert={parked} aria-hidden={parked || undefined} data-column-drag-active={values.columnDragActive ? '1' : undefined} data-screen-label="Chat 工作区" onDragEnter={values.columnDragEnter} onDragOver={values.columnDragOver} onDragLeave={values.columnDragLeave} onDrop={values.columnDrop} style={{
      "position": parked ? "fixed" : "relative",
      "top": parked ? 0 : undefined,
      "left": parked ? 0 : undefined,
      "boxSizing": "border-box",
      "width": parked ? "var(--hbs-chat-width)" : undefined,
      "height": parked ? "var(--hbs-chat-height)" : undefined,
      "visibility": parked ? "hidden" : undefined,
      "contentVisibility": parked ? "hidden" : undefined,
      "flex": "1",
      "minWidth": "0",
      "display": parked ? "flex" : values.chatSurfaceDisplay,
      "flexDirection": "column",
      "background": "var(--surface-1)",
      "borderRadius": "var(--hbs-pane-radius, 10px 0 0 0)",
      "border": "1px solid var(--border-subtle)",
      "borderTopWidth": "var(--hbs-pane-top-border, 1px)",
      "borderRight": "none",
      "borderBottom": "none",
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
      <div data-screen-label="会话上下文栏" style={{
        "height": "44px",
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "padding": "0 14px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <button type="button" aria-label={uiText("工作区")} onMouseEnter={values.tipHeadWs?.enter} onMouseLeave={values.tipHeadWs?.leave} onClick={values.headWsClick} className={["hbs-chatsurface-1"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "24px",
          "height": "24px",
          "marginLeft": "-4px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
          </svg>
        </button>
        {Boolean(values.sessRenameOff) && (values.sessRenameClick ? <button type="button" onClick={values.sessRenameClick} data-hbs-tooltip={values.sessRenameTooltip} className="hbs-chatsurface-title" style={{
          "fontSize": "12.5px",
          "color": "var(--text-primary)",
          "fontWeight": "500",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap",
          "minWidth": "0",
          "height": "26px",
          "padding": "0 6px",
          "margin": "0 -6px",
          "border": "none",
          "borderRadius": "6px",
          "background": "transparent",
          "cursor": "text",
          "fontFamily": "inherit",
          "textAlign": "left"
        } as CSSProperties}>
          {values.ctxTitle}
        </button> : <span style={{
          "fontSize": "12.5px",
          "color": "var(--text-primary)",
          "fontWeight": "500",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "whiteSpace": "nowrap",
          "minWidth": "0"
        } as CSSProperties}>
          {values.ctxTitle}
        </span>)}
        {Boolean(values.sessRenameOn) && (
          <span
            className="hbs-chatsurface-title-sizer"
            data-replicated-value={String(values.sessRenameVal ?? '')}
          >
            <input
              type="text"
              value={values.sessRenameVal as React.ComponentProps<"input">["value"]}
              autoFocus={true as React.ComponentProps<"input">["autoFocus"]}
              enterKeyHint="done"
              onFocus={(event) => event.currentTarget.select()}
              onChange={values.sessRenameInput}
              onKeyDown={values.sessRenameKey}
              onBlur={values.sessRenameCommit}
              aria-label={uiText("重命名会话")}
              className="hbs-chatsurface-title-input"
            />
          </span>
        )}
        <button type="button" aria-label={uiText("会话操作")} onMouseEnter={values.tipSessOps?.enter} onMouseLeave={values.tipSessOps?.leave} onClick={values.headSessMenu} className={["hbs-chatsurface-2"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "24px",
          "height": "24px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": values.headMenuColor,
          "background": values.headMenuBg
        } as CSSProperties}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="12" cy="12" r="1" />
            <circle cx="19" cy="12" r="1" />
            <circle cx="5" cy="12" r="1" />
          </svg>
        </button>
        <div style={{
          "flex": "1"
        } as CSSProperties} />
        {slots.HeaderActions}
        <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "flex": "none"
        } as CSSProperties}>
          <button type="button" aria-label={values.panelToggleTitle as React.AriaAttributes["aria-label"]} data-hbs-tooltip={values.panelToggleTitle as React.ComponentProps<"button">["title"]} onClick={values.togglePanelOpen} className={["hbs-chatsurface-3"].filter(Boolean).join(' ')} style={{
            "width": "28px",
            "height": "28px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": values.hdrPanelColor,
            "background": values.hdrPanelBg
          } as CSSProperties}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M15 3v18" />
            </svg>
          </button>
        </div>
      </div>
      {slots.FindBar}
      <div data-hbs-msgscroll="1" ref={values.messageScrollRef as React.ComponentProps<"div">["ref"]} onScroll={values.onMessageScroll} style={{
        "flex": "1",
        "minHeight": "0",
        "overflowY": "auto"
      } as CSSProperties}>
        {Boolean(values.isEmpty) && (slots.EmptyState ?? <>
          <div data-screen-label="状态A 空白会话" style={{
            "height": "100%",
            "display": "flex",
            "flexDirection": "column",
            "alignItems": "center",
            "justifyContent": "center",
            "gap": "14px",
            "padding": "40px 24px"
          } as CSSProperties}>
            {Boolean(values.brandLight) && <>
              <img src={brandStandard} alt="鸿宝书" style={{
                "width": "40px",
                "height": "40px",
                "borderRadius": "11px",
                "boxShadow": "0 4px 12px var(--accent-glow)",
                "objectFit": "contain",
                "flex": "none"
              } as CSSProperties} />
            </>}
            {Boolean(values.brandDark) && <>
              <img src={brandInverse} alt="鸿宝书" style={{
                "width": "40px",
                "height": "40px",
                "borderRadius": "11px",
                "boxShadow": "0 4px 12px var(--accent-glow)",
                "objectFit": "contain",
                "flex": "none"
              } as CSSProperties} />
            </>}
            <div style={{
              "fontSize": "17px",
              "fontWeight": "500",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("开始一段新的工作")}
            </div>
            <div style={{
              "fontSize": "12.5px",
              "color": "var(--text-tertiary)",
              "textAlign": "center",
              "lineHeight": "1.5"
            } as CSSProperties}>
              {values.emptyWorkspaceDescription}
            </div>
          </div>
        </>)}
        {Boolean(values.isChat || values.isRunning) && <>
          <div className="hbs-conversation-messages" data-screen-label={values.isRunning ? '状态C 正在执行' : '状态B 长会话'} style={{
            "maxWidth": values.readingWidthPx,
            "margin": "0 auto",
            "padding": "28px 24px 32px"
          } as CSSProperties}>
            {slots.Messages}
          </div>
        </>}
      </div>
      {/* marginTop 让消息流流到胶囊条底下（6px 内边距 + 28px 胶囊条 = 34）。弹性列里固定项的外尺寸减 34，
          剩余空间就多给滚动区 34，输入区自己一点没动：input top = (H - h3 + 34) - 34 = H - h3。
          这一刀的意义是把裁切线从胶囊条上沿挪到下沿——否则胶囊那一段下面根本没有内容可透，
          渐变再柔也是硬色块。副作用：胶囊条那 34px 带子上滚轮不再滚正文，它本来就是交互控件。*/}
      <div className="hbs-conversation-input" data-screen-label="输入区" style={{
        "position": "relative",
        "zIndex": "2",
        "flex": "none",
        "marginTop": "-34px",
        "padding": "6px 24px 16px"
      } as CSSProperties}>
        {/* 遮罩的 100% 那一站必须正好落在裁切线上：-56 + 90 = +34，即输入区顶往下 34px 处。
            上半截几乎全透（跨进正文的 56px 最多三成），胶囊条那 28px 才从六成收到全实。*/}
        <div aria-hidden="true" style={{
          "position": "absolute",
          "left": "0",
          "right": "0",
          "top": "-56px",
          "height": "90px",
          "pointerEvents": "none",
          "opacity": values.columnDragActive ? "0.28" : "1",
          "transition": "opacity 140ms ease",
          "background": "linear-gradient(to bottom,color-mix(in srgb,var(--surface-1) 0%,transparent) 0%,color-mix(in srgb,var(--surface-1) 4%,transparent) 30%,color-mix(in srgb,var(--surface-1) 12%,transparent) 48%,color-mix(in srgb,var(--surface-1) 28%,transparent) 62%,color-mix(in srgb,var(--surface-1) 58%,transparent) 72%,color-mix(in srgb,var(--surface-1) 88%,transparent) 84%,var(--surface-1) 100%)"
        } as CSSProperties} />
        {/* T3 回到底部：挂在输入区这一层（它自成层叠上下文，负 top 向上浮在消息列上）而不是放在滚动区里，否则它会跟着内容滚走 */}
        <div style={{
          "position": "absolute",
          "left": "0",
          "right": "0",
          "top": "-36px",
          "display": "flex",
          "justifyContent": "center",
          "pointerEvents": "none"
        } as CSSProperties}>
          <button type="button" aria-label={values.scrollBottomTitle} onMouseEnter={values.tipToBottom?.enter} onMouseLeave={values.tipToBottom?.leave} onClick={values.onScrollBottom} className={["hbs-chatsurface-20"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "30px",
            "height": "30px",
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
            "opacity": values.columnDragActive ? "0" : values.scrollBottomOpacity,
            "pointerEvents": values.columnDragActive ? "none" : values.scrollBottomHit
          } as CSSProperties}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14" />
              <path d="m19 12-7 7-7-7" />
            </svg>
          </button>
        </div>
        <div className="hbs-chat-context-container" style={{
          "maxWidth": values.readingWidthPx,
          "margin": "0 auto",
          "position": "relative"
        } as CSSProperties}>
          <div className="hbs-chat-context" style={{
            "opacity": values.columnDragActive ? "0.45" : "1",
            "transition": "opacity 140ms ease"
          } as CSSProperties}>
            <div className="hbs-chat-context-location">
              {Boolean(values.ctxWsPickable) && <>
                <button type="button" onClick={values.toggleCtxWs} aria-label={uiText("工作区")} aria-expanded={values.ctxWsMenuOpen as React.AriaAttributes["aria-expanded"]} data-hbs-tooltip={values.ctxWsTooltip} className="hbs-chatsurface-4 hbs-chat-context-chip hbs-chat-context-workspace" style={{
                  "color": values.ctxWsBtnColor
                } as CSSProperties}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                  </svg>
                  <span className="hbs-chat-context-name">
                    {values.ctxWsName}
                  </span>
                  <svg className="hbs-chat-context-chevron" aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              </>}
              {Boolean(values.ctxWsLocked) && <>
                <button type="button" onClick={values.ctxWsCardClick} aria-label={uiText("工作区")} data-hbs-tooltip={values.ctxWsTooltip} className="hbs-chatsurface-5 hbs-chat-context-chip hbs-chat-context-workspace">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                  </svg>
                  <span className="hbs-chat-context-name">
                    {values.ctxWsName}
                  </span>
                </button>
              </>}
              {Boolean(values.ctxShowHost) && <>
                <button type="button" onClick={values.toggleCtxHost} aria-label={uiText("本地")} data-hbs-tooltip={`${uiText("本地")} · ${uiText("本机运行时")}`} aria-expanded={values.ctxHostMenuOpen as React.AriaAttributes["aria-expanded"]} className="hbs-chatsurface-9 hbs-chat-context-chip hbs-chat-context-host">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <rect x="2" y="3" width="20" height="14" rx="2" />
                    <line x1="8" y1="21" x2="16" y2="21" />
                    <line x1="12" y1="17" x2="12" y2="21" />
                  </svg>
                  <span className="hbs-chat-context-label">
                    {uiText("本地")}
                  </span>
                  <svg className="hbs-chat-context-chevron" aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              </>}
            </div>
            {Boolean(values.ctxShowGit || values.ctxShowWorktree) && <div className="hbs-chat-context-repository">
              {values.ctxShowGit && <button type="button" onClick={values.toggleGitPop} aria-haspopup="dialog" aria-label={values.gitChipLabel} data-hbs-tooltip={values.gitChipLabel} className="hbs-chatsurface-6 hbs-chat-context-chip hbs-chat-context-git">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
                <span className="hbs-chat-context-name">{values.ctxBranchName}</span>
                {Boolean(values.prDotOn) && <span aria-label={values.prDotWhy as React.AriaAttributes["aria-label"]} style={{
                  "flex": "none", "fontSize": "9px", "lineHeight": "1", "color": values.prDotColor, "alignSelf": "flex-start", "marginTop": "1px"
                } as CSSProperties}>{values.prDotGlyph}</span>}
                <span className="hbs-chat-context-git-state" style={{ "color": values.gitChipColor } as CSSProperties}>
                  <span className="hbs-chat-context-git-dot" aria-hidden="true" style={{ "background": values.gitChipDot, "border": values.gitChipDotBd } as CSSProperties} />
                  <span className="hbs-chat-context-git-state-text">{values.gitChipText}</span>
                </span>
              </button>}
              {Boolean(values.ctxShowWorktree) && <button type="button" onClick={values.toggleDest} aria-expanded={values.destMenuOpen as React.AriaAttributes["aria-expanded"]} aria-label={uiText("工作树")} data-hbs-tooltip={uiText("工作树")} className="hbs-chatsurface-8 hbs-chat-context-chip hbs-chat-context-worktree" style={{ "color": values.destChipColor } as CSSProperties}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d={values.destChipD as React.ComponentProps<"path">["d"]} />
                  <path d={values.destChipD2 as React.ComponentProps<"path">["d"]} />
                </svg>
                <span className="hbs-chat-context-label">{values.destChipText}</span>
              </button>}
            </div>}
            <div className="hbs-chat-prediction-slot" />
          </div>
          <div className="sc-host" data-sc-name="鸿宝书 输入器">
            {slots.Composer?.({
              "onFiles": values.onComposerFiles,
              "iconMode": values.fileIconMode,
              "value": values.inputValue,
              "placeholder": values.composerPlaceholder,
              "blocked": values.inputBlocked,
              "focused": values.focused,
              "generating": values.isGenerating,
              "showMic": true,
              "big": values.composerBig,
              "preview": values.composerPreview,
              "previewBlocks": values.inputBlocks,
              "onBig": values.setComposerBig,
              "onPreview": values.setComposerPreview,
              "onToast": values.toastFn,
              "slash": values.slashVM,
              "caps": values.capsVM,
              "chips": values.composerChips,
              "plus": values.plusVM,
              "onInput": values.onInput,
              "onKey": values.onComposerKey,
              "onFocus": values.onFocus,
              "onBlur": values.onBlur,
              "onSend": values.send,
              "onStop": values.stopGen,
              "onPlus": values.toggleMenuPlus,
              "onPlusClose": values.closeMenus,
              "onChip": values.composerChip,
              "onMic": values.micClick
            })}
          </div>
        </div>
      </div>
    </div>
  </>;
}
