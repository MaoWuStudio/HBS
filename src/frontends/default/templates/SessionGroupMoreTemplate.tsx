// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 全功能母版.dc.html §8.3 分批展开. Baseline SHA-256: fe648dcbdf2cfb905e32d52e1ce277d62a6115afd92ce5cf36b945cca90ede41. */
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { type CSSProperties } from 'react';
import type * as React from 'react';
import './SessionGroupMoreTemplate.css';
export type SessionGroupMoreTemplateValues = {
  "sessCanMore"?: boolean;
  "sessMore"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export function SessionGroupMoreTemplate({values}: {values: SessionGroupMoreTemplateValues}) {
  const uiText = usePrototypeText();
  return <>
    {Boolean(values.sessCanMore) && <>
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "height": "26px"
      } as CSSProperties}>
        <button type="button" onClick={values.sessMore} className={["hbs-sessgroupmore-1"].filter(Boolean).join(' ')} style={{
          "flex": "1",
          "width": "100%",
          "height": "100%",
          "padding": "0 8px",
          "display": "flex",
          "alignItems": "center",
          "gap": "4px",
          "textAlign": "left",
          "fontSize": "11.5px",
          "color": "var(--text-tertiary)",
          "cursor": "pointer",
          "whiteSpace": "nowrap"
        } as CSSProperties}>
          <span>
            {uiText("展开显示")}
          </span>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
            "flex": "none"
          } as CSSProperties}>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
    </>}
  </>;
}
