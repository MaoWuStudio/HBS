// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 消息工具条.dc.html. Baseline SHA-256: 4deb75d1cb2385b2c406e58d3f10913983395d7793417df3aee2a7762d49684a. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Check } from 'lucide-react';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './MessageToolbarTemplate.css';
export type MessageToolbarTemplateValues = {
  "show"?: boolean;
  "isAssistant"?: boolean;
  "mode"?: string | number;
  "copy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "copied"?: boolean;
  "hasFork"?: boolean;
  "fork"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hasSpeak"?: boolean;
  "speaking"?: boolean;
  "synthesizing"?: boolean;
  "speak"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "hasAt"?: boolean;
  "tipEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "at"?: React.ReactNode;
  "isUser"?: boolean;
  "editOn"?: boolean;
  "edit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "editOff"?: boolean;
  "editEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "editLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  /** W18：正在改的就是这一条，整行只剩「编辑中 ×」，常显 */
  "editing"?: boolean;
  "cancelEdit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  /** W19：编辑前有几版；0 就不出这颗钮 */
  "versions"?: number;
  "openVersions"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "versionsEnter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "versionsLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface MessageToolbarTemplateSlots { followUp?: React.ReactNode }
export function MessageToolbarTemplate({
  values,
  slots = {}
}: {
  values: MessageToolbarTemplateValues;
  slots?: MessageToolbarTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {Boolean(values.show) && <>
      {Boolean(values.isAssistant) && <>
        <div data-hbs-bar={values.mode} style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "height": "24px",
          "margin": "6px 0 0 -5px"
        } as CSSProperties}>
          <button type="button" aria-label={uiText(values.copied ? "已复制" : "复制这条回复")} data-hbs-tooltip={uiText(values.copied ? "已复制" : "复制这条回复")} data-copied={values.copied ? "" : undefined} onClick={values.copy} className={["hbs-messagetoolbar-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "24px",
            "height": "24px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            {values.copied ? <Check size={14} aria-hidden="true" /> : <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="8" y="8" width="14" height="14" rx="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>}
          </button>
          {slots.followUp}
          {Boolean(values.hasFork) && <>
            <button type="button" aria-label={uiText("从这里分叉出新会话")} data-hbs-tooltip={uiText("从这里分叉出新会话")} onClick={values.fork} className={["hbs-messagetoolbar-2"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <line x1="6" y1="3" x2="6" y2="15" />
                <circle cx="18" cy="6" r="3" />
                <circle cx="6" cy="18" r="3" />
                <path d="M18 9a9 9 0 0 1-9 9" />
              </svg>
            </button>
          </>}
          {Boolean(values.hasSpeak) && <>
            <button
              type="button"
              aria-label={uiText("朗读这条回复")}
              aria-pressed={Boolean(values.speaking || values.synthesizing)}
              data-hbs-tooltip={values.speaking ? uiText("停止朗读") : values.synthesizing ? uiText("正在合成语音…") : uiText("朗读这条回复")}
              onClick={values.speak}
              className={["hbs-messagetoolbar-3"].filter(Boolean).join(' ')}
              style={{
                "flex": "none",
                "width": "24px",
                "height": "24px",
                "borderRadius": "6px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": values.speaking ? "var(--accent)" : values.synthesizing ? "var(--text-secondary)" : "var(--text-tertiary)",
                "background": values.speaking ? "var(--selected)" : "transparent",
              } as CSSProperties}
            >
              {values.speaking ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                  <rect x="6" y="6" width="12" height="12" rx="2.5" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={values.synthesizing ? { opacity: 0.65 } : undefined}>
                  <path d="M11 5 6 9H2v6h4l5 4V5z" />
                  <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                  <path d="M19 5a10 10 0 0 1 0 14" />
                </svg>
              )}
            </button>
          </>}
          {Boolean(values.hasAt) && <>
            <span onMouseEnter={values.tipEnter} onMouseLeave={values.tipLeave} style={{
              "flex": "none",
              "padding": "0 5px",
              "fontSize": "12px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap",
              "cursor": "default"
            } as CSSProperties}>
              {values.at}
            </span>
          </>}
        </div>
      </>}
      {Boolean(values.isUser) && Boolean(values.editing) && <>
        <div data-hbs-bar="always" role="status" style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "height": "24px",
          "margin": "6px -3px 0 0"
        } as CSSProperties}>
          <span style={{
            "flex": "none",
            "padding": "0 3px 0 5px",
            "fontSize": "12px",
            "color": "var(--accent)",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {uiText("编辑中")}
          </span>
          <button type="button" aria-label={uiText("取消编辑")} data-hbs-tooltip={uiText("取消编辑")} onClick={values.cancelEdit} className="hbs-messagetoolbar-6" style={{
            "flex": "none",
            "width": "22px",
            "height": "22px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </>}
      {Boolean(values.isUser) && !values.editing && <>
        <div data-hbs-bar={values.mode} style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "2px",
          "height": "24px",
          "margin": "6px -5px 0 0"
        } as CSSProperties}>
          {Boolean(values.hasAt) && <>
            <span onMouseEnter={values.tipEnter} onMouseLeave={values.tipLeave} style={{
              "flex": "none",
              "padding": "0 5px",
              "fontSize": "12px",
              "color": "var(--text-faint)",
              "whiteSpace": "nowrap",
              "cursor": "default"
            } as CSSProperties}>
              {values.at}
            </span>
          </>}
          {slots.followUp}
          <button type="button" aria-label={uiText(values.copied ? "已复制" : "复制这条消息")} data-hbs-tooltip={uiText(values.copied ? "已复制" : "复制这条消息")} data-copied={values.copied ? "" : undefined} onClick={values.copy} className={["hbs-messagetoolbar-4"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "24px",
            "height": "24px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            {values.copied ? <Check size={14} aria-hidden="true" /> : <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="8" y="8" width="14" height="14" rx="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>}
          </button>
          {(values.versions ?? 0) > 0 && <button type="button" aria-label={uiText("编辑前的版本 · {{count}} 个", { count: values.versions ?? 0 })} onClick={values.openVersions} onMouseEnter={values.versionsEnter} onMouseLeave={values.versionsLeave} className="hbs-messagetoolbar-6" style={{
            "flex": "none",
            "height": "24px",
            "padding": "0 6px 0 5px",
            "borderRadius": "6px",
            "display": "flex",
            "alignItems": "center",
            "gap": "3px",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M12 7v5l4 2" />
            </svg>
            <span style={{ "fontSize": "11.5px", "lineHeight": 1, "fontVariantNumeric": "tabular-nums" } as CSSProperties}>{values.versions}</span>
          </button>}
          {Boolean(values.editOn) && <>
            <button type="button" aria-label={uiText("编辑这条消息")} onClick={values.edit} onMouseEnter={values.editEnter} onMouseLeave={values.editLeave} className={["hbs-messagetoolbar-5"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                <path d="m15 5 4 4" />
              </svg>
            </button>
          </>}
          {Boolean(values.editOff) && <>
            <span role="button" aria-disabled="true" aria-label={uiText("编辑这条消息 · 等这一轮结束")} onMouseEnter={values.editEnter} onMouseLeave={values.editLeave} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "default",
              "color": "var(--disabled)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                <path d="m15 5 4 4" />
              </svg>
            </span>
          </>}
        </div>
      </>}
    </>}
  </>;
}
