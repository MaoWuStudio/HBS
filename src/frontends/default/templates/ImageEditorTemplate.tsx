// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html「图片编辑器」(§V1/§V2 遮罩 + 卡，W3/W4/W4.1 版). Baseline SHA-256: 6a59a53170974f38da3174de9e81bdcced810d34a721826367b51d50d8116dbb. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
import './ImageEditorTemplate.css';
type Tip = { "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>; "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>> };
export type ImageEditorTemplateValues = {
  "rootRef"?: React.Ref<HTMLDivElement>;
  "imgEdBackdropClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdW"?: string | number;
  "imgEdH"?: string | number;
  "imgEdTools"?: readonly {
    "name"?: string;
    "on"?: boolean;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "color"?: string | number;
    "p1"?: string;
    "p2"?: string;
  }[];
  "imgEdComment"?: readonly {
    "name"?: string;
    "on"?: boolean;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "color"?: string | number;
    "p1"?: string;
  }[];
  "tipImgUndo"?: Tip;
  "imgEdUndo"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdUndoColor"?: string | number;
  "tipImgRedo"?: Tip;
  "imgEdRedo"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdRedoColor"?: string | number;
  "imgEdAskReset"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "tipImgCancel"?: Tip;
  "imgEdCancel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdSaveLabel"?: string;
  "tipImgSave"?: Tip;
  "imgEdSave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdBarOn"?: boolean;
  "imgEdTiSizesOn"?: boolean;
  "imgEdTiSizes"?: readonly {
    "on"?: boolean;
    "n"?: string | number;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "bg"?: string | number;
  }[];
  "imgEdWidthsOn"?: boolean;
  "imgEdWidthsLabel"?: string;
  "imgEdWidths"?: readonly {
    "lab"?: string;
    "on"?: boolean;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "h"?: string | number;
    "color"?: string | number;
  }[];
  "imgEdColorsOn"?: boolean;
  "imgEdColors"?: readonly {
    "name"?: string;
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "ring"?: string | number;
  }[];
  "imgEdMzOn"?: boolean;
  "imgEdMzModes"?: readonly {
    "on"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "bg"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "imgEdCropOn"?: boolean;
  "imgEdRatios"?: readonly {
    "on"?: boolean;
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "color"?: string | number;
    "bg"?: string | number;
    "name"?: React.ReactNode;
  }[];
  "imgEdBarTipOn"?: boolean;
  "imgEdBarTip"?: React.ReactNode;
  "imgEdRef"?: React.Ref<HTMLCanvasElement>;
  "imgEdCW"?: number;
  "imgEdCH"?: number;
  "imgEdDown"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdMove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdLeave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdCursor"?: string;
  "imgSelOn"?: boolean;
  "imgSelLeft"?: string | number;
  "imgSelTop"?: string | number;
  "imgSelName"?: React.ReactNode;
  "imgSelEditOn"?: boolean;
  "imgSelEdit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgSelEditLabel"?: React.ReactNode;
  "imgSelDel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdTiOn"?: boolean;
  "imgEdTiLeft"?: string | number;
  "imgEdTiTop"?: string | number;
  "imgEdTiRef"?: React.Ref<HTMLInputElement>;
  "imgEdTiVal"?: string;
  "imgEdTiInput"?: React.ChangeEventHandler<HTMLInputElement>;
  "imgEdTiKey"?: React.KeyboardEventHandler<HTMLInputElement>;
  "imgEdTiW"?: string | number;
  "imgEdTiH"?: string | number;
  "imgEdTiFont"?: string | number;
  "imgEdTiColor"?: string | number;
  "imgPinOn"?: boolean;
  "imgPinLeft"?: string | number;
  "imgPinTop"?: string | number;
  "imgPinDelOn"?: boolean;
  "imgPinDel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdAskOff"?: boolean;
  "imgEdStatus"?: React.ReactNode;
  "imgEdAskOn"?: boolean;
  "imgEdResetGo"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "imgEdResetNo"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface ImageEditorTemplateSlots {
  /** 母版 `<dc-import name="鸿宝书 批注" mode="compose" attachments=…>`：圆点右侧弹的批注 compose，复用全库那一份。 */
  PinCompose?: () => React.ReactNode;
}
export function ImageEditorTemplate({
  values,
  slots = {}
}: {
  values: ImageEditorTemplateValues;
  slots?: ImageEditorTemplateSlots;
}) {
  const uiText = usePrototypeText();
  return <>
    {/* 与母版的出入（G10–G12 → W3/W4/W4.1，2026-09-16）：马赛克组里的「一键打码」没有转写——真前端没有截图文字检测（审计 H1 ①），
        按钮不出，等有检测器再加；键盘全部在 PrototypeImageEditor 里按文档捕获阶段接（母版是 _kd 一个入口）；
        批注 compose 走 slots.PinCompose（母版 dc-import 320 宽，真前端复用 WorkbenchAnnotation 的 300 宽，附件预填走它的 attachments 入参）；
        二级工具条母版在评论工具时整条不出（卡高收 35px，切换会抖），真前端由宿主常喂 imgEdBarOn=true，评论工具时条上只放手势提示——待 design 照此调。 */}
    <div aria-hidden="true" onClick={values.imgEdBackdropClick} style={{
      "position": "fixed",
      "inset": "0",
      "zIndex": "130",
      "background": "rgba(15, 23, 42, 0.44)"
    } as CSSProperties} />
    <div ref={values.rootRef} tabIndex={-1} data-screen-label="图片编辑器" role="dialog" aria-modal="true" aria-label={uiText("编辑图片")} style={{
      "position": "fixed",
      "left": "50%",
      "top": "50%",
      "transform": "translate(-50%,-50%)",
      "width": values.imgEdW,
      "height": values.imgEdH,
      "background": "var(--surface-elevated)",
      "border": "1px solid var(--border-subtle)",
      "borderRadius": "14px",
      "boxShadow": "var(--shadow-float)",
      "zIndex": "131",
      "display": "flex",
      "flexDirection": "column",
      "overflow": "hidden",
      "outline": "none"
    } as CSSProperties}>
      <div style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "6px",
        "height": "44px",
        "padding": "0 10px",
        "borderBottom": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        <div style={{
          "flex": "1 1 0",
          "minWidth": "0",
          "display": "flex",
          "alignItems": "center",
          "gap": "4px",
          "overflowX": "auto",
          "overflowY": "hidden"
        } as CSSProperties}>
          {(values.imgEdTools ?? []).map((iet, index0) => <Fragment key={index0}>
            <button type="button" aria-label={iet?.name} aria-pressed={iet?.on} onMouseEnter={iet?.enter} onMouseLeave={iet?.leave} onClick={iet?.click} className={["hbs-imageeditor-1"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "28px",
              "height": "28px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "background": iet?.bg,
              "color": iet?.color
            } as CSSProperties}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d={iet?.p1} />
                <path d={iet?.p2} />
              </svg>
            </button>
          </Fragment>)}
          <div aria-hidden="true" style={{
            "flex": "none",
            "width": "1px",
            "height": "18px",
            "background": "var(--border-subtle)",
            "margin": "0 4px"
          } as CSSProperties} />
          {(values.imgEdComment ?? []).map((iem, index1) => <Fragment key={index1}>
            <button type="button" aria-label={iem?.name} aria-pressed={iem?.on} onMouseEnter={iem?.enter} onMouseLeave={iem?.leave} onClick={iem?.click} className={["hbs-imageeditor-1"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "28px",
              "height": "28px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "background": iem?.bg,
              "color": iem?.color
            } as CSSProperties}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d={iem?.p1} />
              </svg>
            </button>
          </Fragment>)}
          <div aria-hidden="true" style={{
            "flex": "none",
            "width": "1px",
            "height": "18px",
            "background": "var(--border-subtle)",
            "margin": "0 4px"
          } as CSSProperties} />
          <button type="button" aria-label={uiText("撤销")} onMouseEnter={values.tipImgUndo?.enter} onMouseLeave={values.tipImgUndo?.leave} onClick={values.imgEdUndo} className={["hbs-imageeditor-2"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "28px",
            "height": "28px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": values.imgEdUndoColor
          } as CSSProperties}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 14 4 9l5-5" />
              <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11" />
            </svg>
          </button>
          <button type="button" aria-label={uiText("重做")} onMouseEnter={values.tipImgRedo?.enter} onMouseLeave={values.tipImgRedo?.leave} onClick={values.imgEdRedo} className={["hbs-imageeditor-2"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "28px",
            "height": "28px",
            "borderRadius": "7px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": values.imgEdRedoColor
          } as CSSProperties}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="m15 14 5-5-5-5" />
              <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13" />
            </svg>
          </button>
          <div aria-hidden="true" style={{
            "flex": "none",
            "width": "1px",
            "height": "18px",
            "background": "var(--border-subtle)",
            "margin": "0 4px"
          } as CSSProperties} />
          <button type="button" onClick={values.imgEdAskReset} className={["hbs-imageeditor-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "display": "flex",
            "alignItems": "center",
            "gap": "5px",
            "height": "26px",
            "padding": "0 8px",
            "borderRadius": "7px",
            "cursor": "pointer",
            "fontSize": "12px",
            "color": "var(--text-tertiary)",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
              "flex": "none"
            } as CSSProperties}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
            <span>
              {uiText("重置")}
            </span>
          </button>
        </div>
        {/* 取消 / 保存在滚动容器之外：主操作永远不能需要滚动才够得着（同输入器胶囊行的定规） */}
        <div style={{
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "gap": "6px"
        } as CSSProperties}>
          <button type="button" aria-label={uiText("取消")} onMouseEnter={values.tipImgCancel?.enter} onMouseLeave={values.tipImgCancel?.leave} onClick={values.imgEdCancel} className={["hbs-imageeditor-3"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "28px",
            "height": "28px",
            "borderRadius": "8px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "color": "var(--text-tertiary)"
          } as CSSProperties}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
          <button type="button" aria-label={values.imgEdSaveLabel} onMouseEnter={values.tipImgSave?.enter} onMouseLeave={values.tipImgSave?.leave} onClick={values.imgEdSave} className={["hbs-imageeditor-4"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "width": "28px",
            "height": "28px",
            "borderRadius": "8px",
            "display": "flex",
            "alignItems": "center",
            "justifyContent": "center",
            "cursor": "pointer",
            "background": "var(--accent)",
            "color": "var(--accent-contrast)"
          } as CSSProperties}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 6 9 17l-5-5" />
            </svg>
          </button>
        </div>
      </div>
      {/* 二级工具条（照微信）：只出当前工具真正用得上的那几项 —— 文字只有字号 + 颜色，马赛克没颜色，评论只放一句手势提示 */}
      {Boolean(values.imgEdBarOn) && <>
        <div data-screen-label="图片编辑器二级工具条" style={{
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "gap": "10px",
          "height": "34px",
          "padding": "0 12px",
          "borderBottom": "1px solid var(--border-subtle)",
          "background": "var(--surface-2)"
        } as CSSProperties}>
          {Boolean(values.imgEdTiSizesOn) && <>
            <div role="radiogroup" aria-label={uiText("字号")} style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "2px",
              "padding": "2px",
              "borderRadius": "8px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              {(values.imgEdTiSizes ?? []).map((its, index2) => <Fragment key={index2}>
                <button type="button" role="radio" aria-checked={its?.on} aria-label={uiText("字号 ") + (its?.n ?? '')} onClick={its?.click} style={{
                  "flex": "none",
                  "height": "22px",
                  "padding": "0 10px",
                  "borderRadius": "6px",
                  "cursor": "pointer",
                  "fontSize": "11.5px",
                  "color": its?.color,
                  "background": its?.bg
                } as CSSProperties}>
                  {its?.n}
                </button>
              </Fragment>)}
            </div>
          </>}
          {Boolean(values.imgEdWidthsOn) && <>
            <div aria-label={values.imgEdWidthsLabel} style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "2px"
            } as CSSProperties}>
              {(values.imgEdWidths ?? []).map((iew, index3) => <Fragment key={index3}>
                <button type="button" aria-label={iew?.lab} aria-pressed={iew?.on} onMouseEnter={iew?.enter} onMouseLeave={iew?.leave} onClick={iew?.click} className={["hbs-imageeditor-2"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "width": "24px",
                  "height": "24px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "justifyContent": "center",
                  "cursor": "pointer",
                  "background": iew?.bg
                } as CSSProperties}>
                  <span style={{
                    "display": "block",
                    "width": "13px",
                    "height": iew?.h,
                    "borderRadius": "2px",
                    "background": iew?.color
                  } as CSSProperties} />
                </button>
              </Fragment>)}
            </div>
          </>}
          {Boolean(values.imgEdColorsOn) && <>
            <div aria-label={uiText("颜色")} style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "2px"
            } as CSSProperties}>
              {(values.imgEdColors ?? []).map((iec, index4) => <Fragment key={index4}>
                <button type="button" aria-label={iec?.name} onMouseEnter={iec?.enter} onMouseLeave={iec?.leave} onClick={iec?.click} style={{
                  "flex": "none",
                  "width": "15px",
                  "height": "15px",
                  "margin": "0 2px",
                  "borderRadius": "50%",
                  "cursor": "pointer",
                  "background": iec?.bg,
                  "boxShadow": iec?.ring
                } as CSSProperties} />
              </Fragment>)}
            </div>
          </>}
          {Boolean(values.imgEdMzOn) && <>
            <div style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "8px"
            } as CSSProperties}>
              <div role="radiogroup" aria-label={uiText("打码方式")} style={{
                "flex": "none",
                "display": "flex",
                "alignItems": "center",
                "gap": "2px",
                "padding": "2px",
                "borderRadius": "8px",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--border-subtle)"
              } as CSSProperties}>
                {(values.imgEdMzModes ?? []).map((iez, index5) => <Fragment key={index5}>
                  <button type="button" role="radio" aria-checked={iez?.on} onClick={iez?.click} style={{
                    "flex": "none",
                    "height": "22px",
                    "padding": "0 9px",
                    "borderRadius": "6px",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "color": iez?.color,
                    "background": iez?.bg,
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {iez?.name}
                  </button>
                </Fragment>)}
              </div>
            </div>
          </>}
          {Boolean(values.imgEdCropOn) && <>
            <div role="radiogroup" aria-label={uiText("裁剪比例")} style={{
              "flex": "none",
              "display": "flex",
              "alignItems": "center",
              "gap": "2px",
              "padding": "2px",
              "borderRadius": "8px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              {(values.imgEdRatios ?? []).map((ier, index6) => <Fragment key={index6}>
                <button type="button" role="radio" aria-checked={ier?.on} onClick={ier?.click} style={{
                  "flex": "none",
                  "height": "22px",
                  "padding": "0 9px",
                  "borderRadius": "6px",
                  "cursor": "pointer",
                  "fontSize": "11.5px",
                  "color": ier?.color,
                  "background": ier?.bg,
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {ier?.name}
                </button>
              </Fragment>)}
            </div>
          </>}
          <span aria-hidden="true" style={{
            "flex": "1",
            "minWidth": "0"
          } as CSSProperties} />
          {Boolean(values.imgEdBarTipOn) && <>
            <span style={{
              "flex": "none",
              "fontSize": "11.5px",
              "color": "var(--text-secondary)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.imgEdBarTip}
            </span>
          </>}
        </div>
      </>}
      <div style={{
        "flex": "1",
        "minHeight": "0",
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "center",
        "padding": "12px 24px",
        "background": "var(--app-bg)"
      } as CSSProperties}>
        <div style={{
          "position": "relative"
        } as CSSProperties}>
          <canvas ref={values.imgEdRef} width={values.imgEdCW} height={values.imgEdCH} onMouseDown={values.imgEdDown} onMouseMove={values.imgEdMove} onMouseLeave={values.imgEdLeave} style={{
            "display": "block",
            "borderRadius": "4px",
            "boxShadow": "var(--shadow)",
            "cursor": values.imgEdCursor
          } as CSSProperties} />
          {Boolean(values.imgSelOn) && <>
            <div style={{
              "position": "absolute",
              "left": values.imgSelLeft,
              "top": values.imgSelTop,
              "display": "flex",
              "alignItems": "center",
              "gap": "2px",
              "height": "26px",
              "padding": "0 4px",
              "borderRadius": "8px",
              "background": "var(--surface-elevated)",
              "border": "1px solid var(--border-subtle)",
              "boxShadow": "var(--shadow-pop)",
              "zIndex": "5"
            } as CSSProperties}>
              <span style={{
                "padding": "0 5px",
                "fontSize": "11px",
                "color": "var(--text-faint)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.imgSelName}
              </span>
              {Boolean(values.imgSelEditOn) && <>
                <button type="button" onClick={values.imgSelEdit} className={["hbs-imageeditor-1"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "20px",
                  "padding": "0 7px",
                  "borderRadius": "6px",
                  "cursor": "pointer",
                  "fontSize": "11.5px",
                  "color": "var(--text-secondary)",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {values.imgSelEditLabel}
                </button>
              </>}
              <button type="button" aria-label={uiText("删除这条标注")} onClick={values.imgSelDel} className={["hbs-imageeditor-3"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "width": "22px",
                "height": "20px",
                "borderRadius": "6px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": "var(--text-tertiary)"
              } as CSSProperties}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18" />
                  <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                </svg>
              </button>
            </div>
          </>}
          {/* 文字输入照微信 / QQ：就在图上原位、原字号、原颜色（所见即所得），只有一圈虚线 + 四角小点；字号在二级工具条上 */}
          {Boolean(values.imgEdTiOn) && <>
            <div style={{
              "position": "absolute",
              "left": values.imgEdTiLeft,
              "top": values.imgEdTiTop,
              "padding": "1px 3px",
              "border": "1px dashed var(--accent)",
              "background": "rgba(127,127,127,0.08)",
              "zIndex": "5"
            } as CSSProperties}>
              <input ref={values.imgEdTiRef} value={values.imgEdTiVal} onChange={values.imgEdTiInput} onKeyDown={values.imgEdTiKey} autoFocus aria-label={uiText("标注文字")} style={{
                "display": "block",
                "width": values.imgEdTiW,
                "height": values.imgEdTiH,
                "border": "none",
                "outline": "none",
                "background": "transparent",
                "padding": "0",
                "fontSize": values.imgEdTiFont,
                "lineHeight": values.imgEdTiH,
                "fontWeight": "600",
                "color": values.imgEdTiColor,
                "caretColor": "var(--accent)",
                "fontFamily": "'Inter','PingFang SC','Microsoft YaHei',sans-serif"
              } as CSSProperties} />
              <span aria-hidden="true" style={{
                "position": "absolute",
                "left": "-3px",
                "top": "-3px",
                "width": "5px",
                "height": "5px",
                "borderRadius": "50%",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--accent)"
              } as CSSProperties} />
              <span aria-hidden="true" style={{
                "position": "absolute",
                "right": "-3px",
                "top": "-3px",
                "width": "5px",
                "height": "5px",
                "borderRadius": "50%",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--accent)"
              } as CSSProperties} />
              <span aria-hidden="true" style={{
                "position": "absolute",
                "left": "-3px",
                "bottom": "-3px",
                "width": "5px",
                "height": "5px",
                "borderRadius": "50%",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--accent)"
              } as CSSProperties} />
              <span aria-hidden="true" style={{
                "position": "absolute",
                "right": "-3px",
                "bottom": "-3px",
                "width": "5px",
                "height": "5px",
                "borderRadius": "50%",
                "background": "var(--surface-elevated)",
                "border": "1px solid var(--accent)"
              } as CSSProperties} />
            </div>
          </>}
          {/* §V2 评论：圆点右侧 8px 弹批注 compose（复用全库那一份）。文字进批注，图上只留编号 */}
          {Boolean(values.imgPinOn) && <>
            <div data-screen-label="图片钉评论" style={{
              "position": "absolute",
              "left": values.imgPinLeft,
              "top": values.imgPinTop,
              "width": "320px",
              "zIndex": "4"
            } as CSSProperties}>
              {Boolean(values.imgPinDelOn) && <>
                <button type="button" aria-label={uiText("删掉这条评论")} onClick={values.imgPinDel} className={["hbs-imageeditor-5"].filter(Boolean).join(' ')} style={{
                  "position": "absolute",
                  "right": "0",
                  "top": "-26px",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "5px",
                  "height": "22px",
                  "padding": "0 8px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "fontSize": "11.5px",
                  "color": "var(--text-tertiary)",
                  "background": "var(--surface-elevated)",
                  "border": "1px solid var(--border-subtle)",
                  "boxShadow": "var(--shadow)",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                    "flex": "none"
                  } as CSSProperties}>
                    <path d="M3 6h18" />
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  </svg>
                  <span>
                    {uiText("删除")}
                  </span>
                </button>
              </>}
              {slots.PinCompose?.()}
            </div>
          </>}
        </div>
      </div>
      <div style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "8px",
        "height": "36px",
        "padding": "0 14px",
        "borderTop": "1px solid var(--border-subtle)"
      } as CSSProperties}>
        {Boolean(values.imgEdAskOff) && <>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontSize": "11.5px",
            "color": "var(--text-tertiary)",
            "whiteSpace": "nowrap",
            "overflow": "hidden",
            "textOverflow": "ellipsis"
          } as CSSProperties}>
            {values.imgEdStatus}
          </span>
        </>}
        {Boolean(values.imgEdAskOn) && <>
          <span style={{
            "flex": "1",
            "minWidth": "0",
            "fontSize": "11.5px",
            "color": "var(--text-primary)",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {uiText("丢掉全部标注？")}
          </span>
          <button type="button" onClick={values.imgEdResetGo} className={["hbs-imageeditor-2"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "22px",
            "padding": "0 9px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--danger)",
            "border": "1px solid var(--border-subtle)",
            "background": "transparent",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {uiText("确认")}
          </button>
          <button type="button" onClick={values.imgEdResetNo} className={["hbs-imageeditor-1"].filter(Boolean).join(' ')} style={{
            "flex": "none",
            "height": "22px",
            "padding": "0 9px",
            "borderRadius": "6px",
            "cursor": "pointer",
            "fontSize": "11.5px",
            "color": "var(--text-tertiary)",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {uiText("取消")}
          </button>
        </>}
      </div>
    </div>
  </>;
}
