// SPDX-License-Identifier: MPL-2.0
import { parseHbsMotionParamSchema } from '../../../../contracts-store/src/index.ts'
import type { HbsMotionField } from '../../../../contracts-store/src/index.ts'
import { sdkShim, inlineJson } from '../sdkShim.ts'

export const textField = (key: string, label: string, value: string): HbsMotionField => ({
  key,
  label,
  type: 'text',
  default: value,
})

export function template(id: string, title: string, fields: HbsMotionField[], draw: string, transparent = false) {
  const schema = parseHbsMotionParamSchema({
    schemaVersion: 1,
    templateId: id,
    title,
    defaultDurationSec: 4,
    transparentBackground: transparent,
    fields,
  })
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
:root{--motion-primary:#e8b864;--motion-surface:#171b20;--motion-text:#f6f0e2;--motion-muted:#a6a9a9;--motion-border:#454746;--motion-font-sans:"Microsoft YaHei",sans-serif}
*{box-sizing:border-box}html,body,svg{width:100%;height:100%;margin:0;overflow:hidden}body{background:${transparent ? 'transparent' : 'var(--motion-surface)'};font-family:var(--motion-font-sans)}
svg{display:block}text{fill:var(--motion-text)}.muted{fill:var(--motion-muted)}.accent{fill:var(--motion-primary)}
</style><script>${sdkShim}</script></head><body><svg id="stage" viewBox="0 0 960 540" xmlns="http://www.w3.org/2000/svg"></svg>
<script>
const stage=document.getElementById('stage');
const NS=stage.namespaceURI;
function node(tag,attrs,text) {
  const el=document.createElementNS(NS,tag);
  for(const [k,v] of Object.entries(attrs)) el.setAttribute(k,String(v));
  if(text!==undefined) el.textContent=String(text);
  stage.append(el);
  return el;
}
function label(x,y,value,size,cls='') { return node('text',{x,y,'font-size':size,class:cls},value); }
function heading(p) { label(48,68,p.title,38); if(p.sub)label(50,106,p.sub,20,'muted'); }
let params;
window.__hbsStudio.register({
 schema:${inlineJson(schema)},
 configure(input){params=input.params;},
 seek(time){ stage.replaceChildren();const p=params;const t=Math.min(1,Math.max(0,time/1.2));${draw} }
});</script></body></html>`
  return { schema, html }
}
