// SPDX-License-Identifier: MPL-2.0
/** Browser navigation and page layout; toolbar menus own their interactions. */
import { useEffect, useRef, type CSSProperties } from 'react'
import type * as React from 'react'
import { usePrototypeText } from './environment'
import './WorkbenchSurfaceTemplate.css'
export type WorkbenchSurfaceTemplateValues = {
  "isTerm"?: boolean;
  "toggleInstMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "instMenuBg"?: string | number;
  "instName"?: React.ReactNode;
  "instMenuOpen"?: boolean;
  "instances"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "name"?: React.ReactNode;
    "note"?: React.ReactNode;
    "disabled"?: boolean;
  }[];
  "newInst"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "newInstDisabled"?: boolean;
  "showShellInfo"?: boolean;
  "shellLabel"?: React.ReactNode;
  "cwdLabel"?: React.ReactNode;
  "removeTerm"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "removeTermLabel"?: string;
  "removeTermDisabled"?: boolean;
  "termHasOutput"?: boolean;
  "termIsEmpty"?: boolean;
  "isLedger"?: boolean;
  "ledgerHasData"?: boolean;
  "ledgerHead"?: React.ReactNode;
  "segs"?: readonly {
    "w"?: string | number;
    "c"?: string | number;
    "name"?: React.ReactNode;
    "tok"?: React.ReactNode;
  }[];
  "ledgerTick"?: string | number;
  "entries"?: readonly {
    "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "p1"?: string | number;
    "p2"?: string | number;
    "name"?: string | number;
    "sub"?: string | number;
    "tok"?: React.ReactNode;
    "rot"?: string | number;
    "open"?: boolean;
    "kids"?: readonly {
      "op"?: string | number;
      "name"?: React.ReactNode;
      "tagged"?: boolean;
      "tag"?: React.ReactNode;
      "peek"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "peekLabel"?: React.ReactNode;
      "tokColor"?: string | number;
      "tok"?: React.ReactNode;
    }[];
  }[];
  "toggleStrat"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "strategy"?: React.ReactNode;
  "stratOpen"?: boolean;
  "strategies"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "name"?: React.ReactNode;
    "note"?: React.ReactNode;
  }[];
  "tidyCtx"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ledgerIsEmpty"?: boolean;
  "isWeb"?: boolean;
  "setRoot"?: React.Ref<HTMLElement>;
  "webBack"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webBackDisabled"?: boolean;
  "webWide"?: boolean;
  "webForward"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webForwardDisabled"?: boolean;
  "webReload"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webDomain"?: unknown;
  "webSecure"?: boolean;
  "webAddr"?: string | number;
  "canOpenDefaultBrowser"?: boolean;
  "openDefaultBrowser"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webAddressInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webAddressKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "setBrowserAddressInput"?: React.Ref<HTMLInputElement>;
  "mBrowse"?: {
    "title"?: boolean | string | number | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cur"?: string | number;
    "bg"?: string | number;
    "color"?: string | number;
  };
  "mInspect"?: {
    "title"?: boolean | string | number | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cur"?: string | number;
    "bg"?: string | number;
    "color"?: string | number;
  };
  "mAnno"?: {
    "title"?: boolean | string | number | string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cur"?: string | number;
    "bg"?: string | number;
    "color"?: string | number;
  };
  "toggleVp"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "vpName"?: React.ReactNode;
  "vpPad"?: string | number;
  "vpBtnBg"?: string | number;
  "webNarrowUi"?: boolean;
  headless?: boolean;
  navigationDisabled?: boolean;
  "vpOpen"?: boolean;
  "vps"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "name"?: React.ReactNode;
    "hasSub"?: boolean;
    "sub"?: React.ReactNode;
    "on"?: boolean;
  }[];
  /** T5 缩放百分比：两道缩放相乘 ≠ 100% 才显；真前端的浏览器是原生视图，缩放接到 Host 之前不喂，钮不出。 */
  "zoomPctOn"?: boolean;
  "zoomPct"?: React.ReactNode;
  "zoomOpen"?: boolean;
  "zoomBtnBg"?: string | number;
  "toggleZoom"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "zoomItems"?: readonly {
    "name"?: React.ReactNode;
    "on"?: boolean;
    "bg"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  }[];
  "toggleMore"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "moreBtnBg"?: string | number;
  "moreOpen"?: boolean;
  "mnOpenFile"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "mnShot"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "subDev"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "subDevBg"?: string | number;
  "subArrow"?: string | number;
  "subIsDev"?: boolean;
  "subBox"?: CSSProperties;
  "devServers"?: readonly {
    "run"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "port"?: React.ReactNode;
  }[];
  "toggleOpenInPanel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "openInPanel"?: boolean;
  "mnAllow"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "subKeep"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "subKeepBg"?: string | number;
  "keepName"?: React.ReactNode;
  "subIsKeep"?: boolean;
  "keeps"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "name"?: React.ReactNode;
    "note"?: React.ReactNode;
    "on"?: boolean;
  }[];
  "mnClear"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "webHasPage"?: boolean;
  "showStatusBar"?: boolean;
  "barIsAi"?: boolean;
  "barIsAnno"?: boolean;
  "barText"?: React.ReactNode;
  "hasAnnos"?: boolean;
  "sendAnnos"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "sendAnnosText"?: React.ReactNode;
  "showTakeOver"?: boolean;
  "takeOver"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "loadPct"?: string | number;
  "loadIndeterminate"?: boolean;
  "pageOuterBg"?: string | number;
  "pageOuterPad"?: string | number;
  "pageAlign"?: string | number;
  "canvasDisplay"?: string | number;
  "canvasW"?: string | number;
  "canvasOn"?: boolean;
  "canvasLabel"?: React.ReactNode;
  "canvasH"?: string | number;
  "canvasOverflow"?: string | number;
  "canvasBorder"?: string | number;
  "docPad"?: string | number;
  "setBrowserViewport"?: React.Ref<HTMLElement>;
  "webIsEmpty"?: boolean;
};
export interface WorkbenchSurfaceTemplateSlots {
  TerminalOutput?: React.ReactNode;
  TerminalInput?: React.ReactNode;
  BrowserPage?: React.ReactNode;
  LedgerOriginal?: React.ReactNode;
  BrowserOverlay?: React.ReactNode;
  BrowserSidePanel?: React.ReactNode;
  BrowserTools?: React.ReactNode;
  BrowserSiteInfo?: React.ReactNode;
  BrowserAddressActions?: React.ReactNode;
  Sources?: (props: {
    "form"?: unknown;
    "domain"?: unknown;
    "size"?: unknown;
  }) => React.ReactNode;
}
export function WorkbenchSurfaceTemplate({values,slots={}}:{values:WorkbenchSurfaceTemplateValues;slots?:WorkbenchSurfaceTemplateSlots}) {
  const uiText=usePrototypeText()
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const addressFocusedRef = useRef(false)
  const addressJustFocusedRef = useRef(false)
  const addressSelectOnMouseUpRef = useRef(false)
  const addressJustFocusedFrameRef = useRef<number | null>(null)
  const clearAddressJustFocused = () => {
    addressJustFocusedRef.current = false
    if (addressJustFocusedFrameRef.current !== null) {
      cancelAnimationFrame(addressJustFocusedFrameRef.current)
      addressJustFocusedFrameRef.current = null
    }
  }
  useEffect(() => () => {
    if (addressJustFocusedFrameRef.current !== null) {
      cancelAnimationFrame(addressJustFocusedFrameRef.current)
    }
  }, [])
  const assignAddressInputRef = (node: HTMLInputElement | null) => {
    addressInputRef.current = node
    const externalRef = values.setBrowserAddressInput
    if (typeof externalRef === 'function') externalRef(node)
    else if (externalRef && typeof externalRef === 'object') {
      ;(externalRef as { current: HTMLInputElement | null }).current = node
    }
  }
  return <>
    <div style={{
      "height": "100%",
      "minHeight": "0",
      "display": "flex",
      "flexDirection": "column",
      "background": "var(--surface-1)",
      "fontFamily": "'Inter','Segoe UI','PingFang SC','Microsoft YaHei',-apple-system,sans-serif",
      "fontSize": "13px",
      "color": "var(--text-primary)"
    } as CSSProperties}>
      {Boolean(values.isWeb) && <>
        <div ref={values.setRoot as React.ComponentProps<"div">["ref"]} style={{
          "flex": "none",
          "height": "34px",
          "display": "flex",
          "alignItems": "center",
          "gap": "3px",
          "padding": "0 8px",
          "borderBottom": "1px solid var(--border-subtle)",
          "position": "relative",
          "zIndex": "30"
        } as CSSProperties}>
          <button type="button" disabled={Boolean(values.navigationDisabled || values.webBackDisabled)} aria-label={uiText("后退")} onClick={values.webBack} title={uiText("后退")} className={["hbs-workbenchsurface-10"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "24px",
            "height": "24px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-secondary)"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m12 19-7-7 7-7" />
              <path d="M19 12H5" />
            </svg>
          </button>
          {Boolean(values.webWide) && <>
            <button aria-label={uiText("前进")} title={uiText("前进")} type="button" disabled={Boolean(values.navigationDisabled || values.webForwardDisabled)} onClick={values.webForward} className={["hbs-workbenchsurface-10"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m12 5 7 7-7 7" />
                <path d="M5 12h14" />
              </svg>
            </button>
          </>}
          <button type="button" disabled={values.navigationDisabled} aria-label={uiText("重新加载")} onClick={values.webReload} title={uiText("重新加载")} className={["hbs-workbenchsurface-11"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "24px",
            "height": "24px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-secondary)"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8" />
              <path d="M21 3v5h-5" />
              <path d="M21 12a9 9 0 0 1-15.4 6.4L3 16" />
              <path d="M3 21v-5h5" />
            </svg>
          </button>
          {Boolean(values.webWide) && <>
            <div style={{
              "flex": "none",
              "width": "1px",
              "height": "14px",
              "background": "var(--border-subtle)",
              "margin": "0 4px"
            } as CSSProperties} />
          </>}
          <div
            data-browser-address=""
            onMouseDown={(event) => {
              if (event.button !== 0) return
              if (event.target instanceof Element && event.target.closest('input, button, a, [role="button"]')) return
              const input = addressInputRef.current
              if (!input) return
              event.preventDefault()
              if (!addressFocusedRef.current) {
                input.focus()
              }
              input.select()
              clearAddressJustFocused()
              addressSelectOnMouseUpRef.current = false
            }}
            style={{
              "flex": "1",
              "minWidth": "0",
              "display": "flex",
              "alignItems": "center",
              "gap": "6px",
              "height": "26px",
              "padding": "0 3px 0 9px",
              "borderRadius": "7px",
              "background": "var(--surface-2)"
            } as CSSProperties}
          >
            {slots.BrowserSiteInfo ?? <div className="sc-host" data-sc-name="鸿宝书 来源">
              {slots.Sources?.({
                "form": "icon",
                "domain": values.webDomain,
                "size": "14"
              })}
            </div>}
            {!slots.BrowserSiteInfo && Boolean(values.webSecure) && <>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{
                "flex": "none"
              } as CSSProperties}>
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            </>}
            <input
              ref={assignAddressInputRef}
              value={values.webAddr as React.ComponentProps<"input">["value"]}
              readOnly={values.navigationDisabled}
              aria-label={uiText("网址")}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="none"
              onChange={values.webAddressInput}
              onFocus={(event) => {
                addressFocusedRef.current = true
                if (!addressSelectOnMouseUpRef.current) {
                  clearAddressJustFocused()
                  addressJustFocusedRef.current = true
                  addressJustFocusedFrameRef.current = requestAnimationFrame(() => {
                    addressJustFocusedFrameRef.current = null
                    addressJustFocusedRef.current = false
                  })
                }
                event.currentTarget.select()
              }}
              onBlur={(event) => {
                addressFocusedRef.current = false
                addressSelectOnMouseUpRef.current = false
                clearAddressJustFocused()
                event.currentTarget.scrollLeft = 0
              }}
              onMouseDown={(event) => {
                if (event.button !== 0) {
                  addressSelectOnMouseUpRef.current = false
                  return
                }
                const shouldSelectAll = !addressFocusedRef.current || addressJustFocusedRef.current
                clearAddressJustFocused()
                addressSelectOnMouseUpRef.current = shouldSelectAll
              }}
              onMouseUp={(event) => {
                if (event.button !== 0 || !addressSelectOnMouseUpRef.current) return
                addressSelectOnMouseUpRef.current = false
                const input = event.currentTarget
                const start = input.selectionStart ?? 0
                const end = input.selectionEnd ?? 0
                const draggedSubstring = start !== end && !(start === 0 && end === input.value.length)
                if (!draggedSubstring) {
                  event.preventDefault()
                  input.select()
                }
              }}
              onKeyDown={(event) => {
                clearAddressJustFocused()
                addressSelectOnMouseUpRef.current = false
                values.webAddressKey?.(event)
              }}
              onKeyUp={() => {
                clearAddressJustFocused()
              }}
              style={{
                "flex": "1",
                "minWidth": "0",
                "height": "100%",
                "fontSize": "11.5px",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "border": "0",
                "outline": "none",
                "background": "transparent",
                "padding": "0"
              } as CSSProperties}
            />
            {slots.BrowserAddressActions}
            <span className="hbs-browser-address-actions" style={{ flex: 'none', display: 'flex', alignItems: 'center' }}>
              <button type="button" aria-label={uiText("用默认浏览器打开")} title={uiText("用默认浏览器打开")} onClick={values.openDefaultBrowser} disabled={!values.canOpenDefaultBrowser} className="hbs-workbenchsurface-14" style={{ flex: 'none', width: 24, height: 24, borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: values.canOpenDefaultBrowser ? 'pointer' : 'default', color: values.canOpenDefaultBrowser ? 'var(--text-secondary)' : 'var(--disabled)' }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7M7 7h10v10" /></svg>
              </button>
            </span>
          </div>
          {Boolean(values.webWide) && <>
            <div style={{
              "flex": "none",
              "width": "1px",
              "height": "14px",
              "background": "var(--border-subtle)",
              "margin": "0 4px"
            } as CSSProperties} />
          </>}
          {slots.BrowserTools}
        </div>
        <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}>
        {Boolean(values.webHasPage) && <>
          {Boolean(values.showStatusBar) && <>
            <div role="alert" style={{
              "flex": "none",
              "height": "24px",
              "display": "flex",
              "alignItems": "center",
              "gap": "7px",
              "padding": "0 8px 0 12px",
              "background": "var(--accent-soft)"
            } as CSSProperties}>
              {Boolean(values.barIsAi) && <>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
                </svg>
              </>}
              {Boolean(values.barIsAnno) && <>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  <path d="m15 5 4 4" />
                </svg>
              </>}
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11.5px",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap",
                "overflow": "hidden",
                "textOverflow": "ellipsis"
              } as CSSProperties}>
                {values.barText}
              </span>
              {Boolean(values.hasAnnos) && <>
                <button type="button" onClick={values.sendAnnos} title={uiText("把批注作为一条附件加入会话")} className={["hbs-workbenchsurface-24"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "20px",
                  "padding": "0 9px",
                  "borderRadius": "6px",
                  "background": "var(--accent)",
                  "color": "var(--accent-contrast)",
                  "fontSize": "11px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {values.sendAnnosText}
                </button>
              </>}
              {Boolean(values.showTakeOver) && <>
                <button type="button" onClick={values.takeOver} className={["hbs-workbenchsurface-25"].filter(Boolean).join(' ')} style={{
                  "display": "inline-block",
                  "flex": "none",
                  "fontSize": "11.5px",
                  "color": "var(--accent)",
                  "cursor": "pointer"
                } as CSSProperties}>
                  {uiText("接管")}
                </button>
              </>}
            </div>
          </>}
          <div style={{
            "flex": "none",
            "height": "2px",
            "background": "transparent"
          } as CSSProperties}>
            <div style={{
              "width": values.loadPct,
              "height": "2px",
              "background": "var(--accent)",
              "opacity": values.loadIndeterminate ? 1 : 0,
              "animation": values.loadIndeterminate ? "hbsBrowserLoading 1.4s linear infinite" : "none",
              "transition": "width 300ms ease"
            } as CSSProperties} />
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "overflow": "auto",
            "background": values.pageOuterBg,
            "padding": values.pageOuterPad,
            "textAlign": values.pageAlign
          } as CSSProperties}>
            <div style={{
              "display": values.canvasDisplay,
              "width": values.canvasW,
              "textAlign": "left",
              "verticalAlign": "top"
            } as CSSProperties}>
              {Boolean(values.canvasOn) && <>
                <div style={{
                  "fontSize": "11px",
                  "color": "var(--text-faint)",
                  "padding": "0 0 5px 1px",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                } as CSSProperties}>
                  {values.canvasLabel}
                </div>
              </>}
              <div ref={values.setBrowserViewport as React.ComponentProps<"div">["ref"]} data-browser-viewport="true" style={{
                "position": "relative",
                "width": "100%",
                "height": values.canvasH,
                "overflow": values.canvasOverflow,
                "background": "var(--surface-1)",
                "border": values.canvasBorder,
                "padding": values.docPad,
                "boxSizing": "border-box"
              } as CSSProperties}>
                {slots.BrowserPage}
              </div>
            </div>
          </div>
        </>}
        {Boolean(values.webIsEmpty) && <>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "overflowY": "auto",
            "display": "flex",
            "flexDirection": "column",
            "alignItems": "center",
            "justifyContent": "center",
            "gap": "9px",
            "padding": "30px 22px"
          } as CSSProperties}>
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <path d="M2 12h20" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <span style={{
              "fontSize": "13px",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              {uiText("输入网址开始浏览")}
            </span>
            <span style={{
              "fontSize": "11.5px",
              "color": "var(--text-faint)",
              "textAlign": "center",
              "lineHeight": "1.6",
              "textWrap": "pretty"
            } as CSSProperties}>
              {uiText("AI 访问过的页面也会出现在这里")}
            </span>
          </div>
        </>}
        </div>{slots.BrowserSidePanel}</div>
      </>}
    </div>{slots.BrowserOverlay}</>
}
