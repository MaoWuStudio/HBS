// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 文件图标.dc.html. Baseline SHA-256: 91b75fb35491a51d22a5690f322c26b96faddae78885884619d78bb64ddbbae7. */
import { Fragment, type CSSProperties } from 'react';
import type * as React from 'react';
export type FileIconTemplateValues = {
  "size"?: string | number;
  "color"?: string | number;
  "vb"?: string | number;
  "fr"?: string | number;
  "svgStroke"?: string | number;
  "sw"?: string | number;
  "d1"?: string | number;
  "f1"?: string | number;
  "o1"?: string | number;
  "r1"?: string | number;
  "d2"?: string | number;
  "f2"?: string | number;
  "o2"?: string | number;
  "r2"?: string | number;
  "d3"?: string | number;
  "f3"?: string | number;
  "o3"?: string | number;
  "r3"?: string | number;
  "d4"?: string | number;
  "f4"?: string | number;
  "o4"?: string | number;
  "r4"?: string | number;
  "d5"?: string | number;
  "f5"?: string | number;
  "o5"?: string | number;
  "r5"?: string | number;
  "fallback"?: boolean;
  "extSize"?: string | number;
  "ext"?: React.ReactNode;
  "hasLetter"?: boolean;
  "letterSize"?: string | number;
  "letter"?: React.ReactNode;
};
export interface FileIconTemplateSlots {}
export function FileIconTemplate({
  values,
  slots = {}
}: {
  values: FileIconTemplateValues;
  slots?: FileIconTemplateSlots;
}) {
  return <>
    <span style={{
      "position": "relative",
      "flex": "none",
      "width": (values.size ?? '') + "px",
      "height": (values.size ?? '') + "px",
      "display": "inline-flex",
      "color": values.color
    } as CSSProperties}>
      <svg width={values.size as React.ComponentProps<"svg">["width"]} height={values.size as React.ComponentProps<"svg">["height"]} viewBox={values.vb as React.ComponentProps<"svg">["viewBox"]} fill="none" fillRule={values.fr as React.ComponentProps<"svg">["fillRule"]} stroke={values.svgStroke as React.ComponentProps<"svg">["stroke"]} strokeWidth={values.sw as React.ComponentProps<"svg">["strokeWidth"]} strokeLinecap="round" strokeLinejoin="round" style={{
        "display": "block"
      } as CSSProperties}>
        <path d={values.d1 as React.ComponentProps<"path">["d"]} fill={values.f1 as React.ComponentProps<"path">["fill"]} opacity={values.o1 as React.ComponentProps<"path">["opacity"]} fillRule={values.r1 as React.ComponentProps<"path">["fillRule"]} />
        <path d={values.d2 as React.ComponentProps<"path">["d"]} fill={values.f2 as React.ComponentProps<"path">["fill"]} opacity={values.o2 as React.ComponentProps<"path">["opacity"]} fillRule={values.r2 as React.ComponentProps<"path">["fillRule"]} />
        <path d={values.d3 as React.ComponentProps<"path">["d"]} fill={values.f3 as React.ComponentProps<"path">["fill"]} opacity={values.o3 as React.ComponentProps<"path">["opacity"]} fillRule={values.r3 as React.ComponentProps<"path">["fillRule"]} />
        <path d={values.d4 as React.ComponentProps<"path">["d"]} fill={values.f4 as React.ComponentProps<"path">["fill"]} opacity={values.o4 as React.ComponentProps<"path">["opacity"]} fillRule={values.r4 as React.ComponentProps<"path">["fillRule"]} />
        <path d={values.d5 as React.ComponentProps<"path">["d"]} fill={values.f5 as React.ComponentProps<"path">["fill"]} opacity={values.o5 as React.ComponentProps<"path">["opacity"]} fillRule={values.r5 as React.ComponentProps<"path">["fillRule"]} />
      </svg>
      {Boolean(values.fallback) && <>
        <span style={{
          "position": "absolute",
          "left": "0",
          "right": "0",
          "bottom": "1px",
          "fontSize": values.extSize,
          "lineHeight": "1",
          "textAlign": "center",
          "fontWeight": "700",
          "color": "var(--text-secondary)",
          "letterSpacing": "-0.2px"
        } as CSSProperties}>
          {values.ext}
        </span>
      </>}
      {Boolean(values.hasLetter) && <>
        <span style={{
          "position": "absolute",
          "left": "0",
          "right": "0",
          "top": "50%",
          "transform": "translateY(-50%)",
          "fontSize": values.letterSize,
          "lineHeight": "1",
          "textAlign": "center",
          "fontWeight": "600"
        } as CSSProperties}>
          {values.letter}
        </span>
      </>}
    </span>
  </>;
}
