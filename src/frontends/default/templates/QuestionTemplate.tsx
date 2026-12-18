// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './QuestionTemplate.css';
export type QuestionTemplateValues = {
  rootRef?: React.Ref<HTMLDivElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  "askQuestion"?: React.ReactNode;
  "askSkip"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  askCollapse?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  askCountdown?: string;
  "askOptions"?: readonly {
    "on"?: boolean | string | number;
    "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "sep"?: string | number;
    "bg"?: string | number;
    "title"?: React.ReactNode;
    "desc"?: React.ReactNode;
    "kbg"?: string | number;
    "kfg"?: string | number;
    "key"?: React.ReactNode;
  }[];
  "askOtherRowBg"?: string | number;
  "askOtherValue"?: string | number;
  "askOtherInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "askOtherFocus"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "askOtherBd"?: string | number;
  "askOtherKbg"?: string | number;
  "askOtherKfg"?: string | number;
  "askOtherKey"?: React.ReactNode;
  "askSubmit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "askSubmitBg"?: string | number;
  "askSubmitHover"?: string | number;
  askMultiple?: boolean;
  askBusy?: boolean;
  askOtherAllowed?: boolean;
  askSubmitLabel?: string;
  askSubmitDisabled?: boolean;
  askHasPrevious?: boolean;
  askPrevious?: React.MouseEventHandler<HTMLElement>;
};
export interface QuestionTemplateSlots {}
export function QuestionTemplate({
  values,
  slots = {}
}: {
  values: QuestionTemplateValues;
  slots?: QuestionTemplateSlots;
}) {
  const uiText = usePrototypeText();
  const hasOptions = Boolean(values.askOptions?.length);
  return <>
    <div ref={values.rootRef} onKeyDown={values.onKeyDown} tabIndex={-1} data-hbs-interruption="clarification" data-screen-label="问答工具浮层" role="dialog" aria-label={uiText("AI 提问")} aria-busy={values.askBusy} style={{
      "position": "absolute",
      "left": "0",
      "right": "0",
      "bottom": "calc(100% + 10px)",
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "12px",
      "boxShadow": "var(--shadow-pop)",
      "padding": "12px 14px 11px",
      "zIndex": "68"
    } as CSSProperties}>
      <div style={{
        "display": "flex",
        "alignItems": "flex-start",
        "gap": "9px"
      } as CSSProperties}>
        <div style={{
          "flex": "none",
          "width": "7px",
          "height": "7px",
          "borderRadius": "50%",
          "background": "var(--accent)",
          "marginTop": "6px"
        } as CSSProperties} />
        <div style={{
          "flex": "1",
          "minWidth": "0",
          "fontSize": "13px",
          "lineHeight": "1.55",
          "color": "var(--text-primary)",
          "textWrap": "pretty",
          "whiteSpace": "pre-wrap",
          "overflowWrap": "anywhere"
        } as CSSProperties}>
          {values.askQuestion}
        </div>
        {values.askCountdown && <small className="prototype-interruption-countdown">{values.askCountdown}</small>}
        <button type="button" onClick={values.askCollapse ?? values.askSkip} aria-label={uiText(values.askCollapse ? "收起，稍后回答" : "关闭（等同 Skip）")} data-hbs-tooltip={uiText(values.askCollapse ? "收起，稍后回答" : "关闭（等同 Skip）")} className={["hbs-question-1"].filter(Boolean).join(' ')} style={{
          "flex": "none",
          "width": "20px",
          "height": "20px",
          "borderRadius": "6px",
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "center",
          "cursor": "pointer",
          "color": "var(--text-tertiary)"
        } as CSSProperties} disabled={values.askBusy}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
      {hasOptions && <div role={values.askMultiple ? "group" : "radiogroup"} aria-label={uiText("回答选项")} style={{
        "marginTop": "10px",
        "border": "1px solid var(--border-subtle)",
        "borderRadius": "10px",
        "overflow": "hidden"
      } as CSSProperties}>
        {(values.askOptions ?? []).map((ao, index0) => <Fragment key={index0}>
          <button type="button" data-hbs-question-option={index0} role={values.askMultiple ? "checkbox" : "radio"} aria-checked={ao?.on as React.AriaAttributes["aria-checked"]} aria-keyshortcuts={index0 < 9 ? String(index0 + 1) : undefined} onClick={ao?.pick} className={["hbs-question-2"].filter(Boolean).join(' ')} style={{
            "width": "100%",
            "display": "flex",
            "alignItems": "flex-start",
            "gap": "10px",
            "padding": "9px 11px",
            "cursor": "pointer",
            "textAlign": "left",
            "borderTop": ao?.sep,
            "background": ao?.bg
          } as CSSProperties} disabled={values.askBusy}>
            <div style={{
              "flex": "1",
              "minWidth": "0",
              "display": "flex",
              "flexDirection": "column",
              "gap": "2px"
            } as CSSProperties}>
              <span style={{
                "fontSize": "12.5px",
                "lineHeight": "1.5",
                "color": "var(--text-primary)",
                "textWrap": "pretty",
                "whiteSpace": "pre-wrap",
                "overflowWrap": "anywhere"
              } as CSSProperties}>
                {ao?.title}
              </span>
              <span style={{
                "fontSize": "11.5px",
                "lineHeight": "1.55",
                "color": "var(--text-tertiary)",
                "textWrap": "pretty",
                "whiteSpace": "pre-wrap",
                "overflowWrap": "anywhere"
              } as CSSProperties}>
                {ao?.desc}
              </span>
            </div>
            <span style={{
              "flex": "none",
              "width": "16px",
              "height": "16px",
              "borderRadius": "5px",
              "fontSize": "10px",
              "lineHeight": "16px",
              "textAlign": "center",
              "fontFamily": "'JetBrains Mono',Consolas,monospace",
              "background": ao?.kbg,
              "color": ao?.kfg
            } as CSSProperties}>
              {ao?.key}
            </span>
          </button>
        </Fragment>)}
        {values.askOtherAllowed && <div style={{
          "display": "flex",
          "alignItems": "center",
          "gap": "10px",
          "padding": "9px 11px",
          "borderTop": "1px solid var(--border-subtle)",
          "background": values.askOtherRowBg
        } as CSSProperties}>
          <textarea rows={2} data-hbs-question-other value={values.askOtherValue as React.ComponentProps<"textarea">["value"]} onChange={values.askOtherInput} onFocus={values.askOtherFocus} disabled={values.askBusy} placeholder={uiText(values.askOptions?.length ? "其他 —— 直接写你自己的答案" : "直接填写你的答案")} aria-label={uiText(values.askOptions?.length ? "其他答案" : "你的答案")} className={["hbs-question-3"].filter(Boolean).join(' ')} style={{
            "flex": "1",
            "minWidth": "0",
            "minHeight": "56px",
            "resize": "vertical",
            "lineHeight": "18px",
            "borderRadius": "7px",
            "background": "var(--surface-2)",
            "border": "1px solid " + (values.askOtherBd ?? ''),
            "outline": "none",
            "padding": "6px 10px",
            "fontSize": "12.5px",
            "color": "var(--text-primary)",
            "fontFamily": "inherit"
          } as CSSProperties} />
          <span style={{
            "flex": "none",
            "width": "16px",
            "height": "16px",
            "borderRadius": "5px",
            "fontSize": "10px",
            "lineHeight": "16px",
            "textAlign": "center",
            "fontFamily": "'JetBrains Mono',Consolas,monospace",
            "background": values.askOtherKbg,
            "color": values.askOtherKfg
          } as CSSProperties}>
            {values.askOtherKey}
          </span>
        </div>}
      </div>}
      {!hasOptions && values.askOtherAllowed && <textarea data-hbs-question-other data-hbs-question-free-text
        className="hbs-question-free-text" rows={3} value={values.askOtherValue} onChange={values.askOtherInput}
        onFocus={values.askOtherFocus} disabled={values.askBusy}
        placeholder={uiText("直接填写你的答案")} aria-label={uiText("你的答案")} />}
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "flex-end",
        "gap": "8px",
        "paddingTop": "11px"
      } as CSSProperties}>
        <button type="button" onClick={values.askSkip} className={["hbs-question-4"].filter(Boolean).join(' ')} style={{
          "height": "28px",
          "padding": "0 13px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "cursor": "pointer",
          "fontSize": "12px",
          "color": "var(--text-secondary)"
        } as CSSProperties} disabled={values.askBusy}>
          {uiText("跳过")}
        </button>{values.askHasPrevious && <button type="button" onClick={values.askPrevious} className={["hbs-question-4"].filter(Boolean).join(' ')} style={{
          "height": "28px",
          "padding": "0 13px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "cursor": "pointer",
          "fontSize": "12px",
          "color": "var(--text-secondary)"
        } as CSSProperties} disabled={values.askBusy}>{uiText("上一题")}</button>}
        <button type="button" aria-keyshortcuts={values.askSubmitDisabled ? undefined : 'Enter'} onClick={values.askSubmit} className={["hbs-question-5"].filter(Boolean).join(' ')} style={{
          "height": "28px",
          "padding": "0 13px",
          "borderRadius": "7px",
          "display": "flex",
          "alignItems": "center",
          "gap": "7px",
          "cursor": "pointer",
          "fontSize": "12px",
          "fontWeight": "500",
          "background": values.askSubmitBg,
          "color": "var(--accent-contrast)",
          "--hbs-question-5-background": values.askSubmitHover
        } as CSSProperties} disabled={values.askSubmitDisabled}>
          <span>
            {values.askSubmitLabel}
          </span>
          {!values.askSubmitDisabled && <span style={{
            "fontFamily": "'JetBrains Mono',Consolas,monospace",
            "fontSize": "10.5px",
            "opacity": "0.75"
          } as CSSProperties}>
            {"Enter"}
          </span>}
        </button>
      </div>
    </div>
  </>;
}
