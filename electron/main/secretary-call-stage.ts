// SPDX-License-Identifier: MPL-2.0
import type { SecretaryDesktopCall } from '@shared/secretary/secretaryDesktopCall'
import { createTranslator, type AppLocale } from '@shared/i18n/core'

const icons = {
  mini:'M5 12h14', mic:'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v4',
  speaker:'M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14',
  video:'M3 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M16 10l5-3v10l-5-3',
  captions:'M3 4h18v16H3z M10 9c-5-3-5 9 0 6 M17 9c-5-3-5 9 0 6',
  hangup:'M2 14c0-8 20-8 20 0v2h-5l-1-3a18 18 0 0 0-8 0l-1 3H2z',
}
const link = (action:keyof typeof icons,label:string) => '<a target="_blank" href="hbs-secretary://'+action+'" id="'+action+'" aria-label="'+label+'" title="'+label+'"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[action]+'"/></svg></a>'

export const secretaryCallStage = `<style>
:root{color-scheme:light dark;font:14px system-ui;color:CanvasText}*{box-sizing:border-box}body{margin:0;background:transparent;overflow:hidden}
main{height:100vh;overflow:hidden;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:6px 0;background:var(--surface,Canvas);color:var(--ink,CanvasText);border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:20px;-webkit-app-region:drag}
a,button,pre{-webkit-app-region:no-drag}a,button{color:inherit;text-decoration:none;display:inline-grid;place-items:center;padding:8px;border-radius:50%;background:color-mix(in srgb,var(--ink,CanvasText) 7%,var(--surface,Canvas));border:0}
header,footer{flex-shrink:0;display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:6px 16px}header{font-size:12px}footer{justify-content:center}
section{flex:1;min-height:0;width:100%;overflow-y:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;padding:4px 16px}b{flex-shrink:0;display:grid;place-items:center;position:relative;width:64px;height:64px;border-radius:50%;background:#648578;color:white;font-size:24px}
img{width:100%;height:100%;border-radius:inherit;object-fit:cover;pointer-events:none}b img[src=""],[hidden]{display:none!important}
#status{opacity:.75;font-variant-numeric:tabular-nums}#error{white-space:pre-wrap;font-size:12.5px;line-height:1.45;margin:2px 0;overflow-y:auto;max-height:92px;max-width:100%;overflow-wrap:anywhere}#settings,#reply{flex-shrink:0;border-radius:999px;padding:7px 16px;font-size:13px;line-height:1.2}
#hangup{background:#b83842;color:white}a[aria-pressed=true]{background:Highlight;color:HighlightText}
pre{flex-shrink:0;margin:0;white-space:pre-wrap;overflow-y:auto;max-height:95px;padding:6px 14px;align-self:stretch;font:13px/1.5 system-ui}
main[data-mini=true]{width:52px;height:52px;padding:0;justify-content:center;position:absolute;left:0;top:0;border:0;border-radius:50%;-webkit-app-region:no-drag;touch-action:none;cursor:pointer}main[data-mini=true] section{padding:0;overflow:visible}main[data-mini=true] b{width:42px;height:42px;font-size:18px}
main[data-mini=true] :is(header,footer,strong,small,#error,#settings,#reply,pre){display:none!important}
main[data-phase=output] b{box-shadow:0 0 0 calc(2px + 5px * var(--level)) color-mix(in srgb,var(--accent,#65aa99) 55%,transparent)}main[data-phase=input] b:after{content:'';position:absolute;inset:0;border-radius:50%;box-shadow:inset 0 0 0 calc(2px + 3px * var(--level)) #59a695}
main[data-phase=connecting] b{animation:ring 1.4s infinite alternate}main:is([data-phase=error],[data-muted=true]) b:before{content:'';position:absolute;bottom:0;right:0;width:9px;height:9px;border-radius:50%;background:#c66}
@keyframes ring{to{box-shadow:0 0 0 5px #65aa9955}}
</style><main><header><span>语音通话</span>${link('mini','最小化')}</header><section data-call-stage><div data-video-slot hidden></div><b><img alt="" draggable="false"><i></i></b><strong></strong><small id="status"></small><p id="error" hidden></p><a hidden target="_blank" id="settings" href="hbs-secretary://settings">前往语音设置</a><a hidden target="_blank" id="reply" href="hbs-secretary://reply">回复留言</a></section><pre hidden></pre><footer>${link('mic','麦克风静音')}${link('speaker','扬声器静音')}${link('video','实时画面源')}${link('captions','实时字幕')}${link('hangup','挂断')}</footer></main>`

// Runs in an isolated world in the no-preload display. The host owns geometry;
// this page can signal only fixed UI gestures through the denied window-open port.
export const installStageGestures = `
const root=document.querySelector('main'), signal=action=>window.open('hbs-secretary://'+action,'_blank');
let drag;
root.onpointerdown=e=>{
  if(root.dataset.mini!=='true'||e.button!==0)return;
  root.setPointerCapture(e.pointerId);drag=e.pointerId;signal('grab');
};
root.onpointermove=e=>{if(drag===e.pointerId)signal('move')};
root.onpointerup=e=>{if(drag===e.pointerId){drag=undefined;signal('drop')}};
root.onpointercancel=root.onlostpointercapture=()=>{if(drag!==undefined){drag=undefined;signal('cancel-drag')}};
root.onpointerenter=()=>{if(root.dataset.mini==='true')signal('peek')};
root.onpointerleave=()=>{if(root.dataset.mini==='true' && drag===undefined)signal('hide-edge')};
root.onkeydown=e=>{if(root.dataset.mini==='true' && (e.key==='Enter'||e.key===' ')){e.preventDefault();signal('expand')}};
void 0;
`

export function renderStagePatch(state: Partial<SecretaryDesktopCall>, mini:boolean, captions:boolean, locale?: AppLocale) {
  const effectiveLocale: AppLocale = locale ?? (state.english ? 'en-US' : 'zh-CN')
  const t = createTranslator(effectiveLocale)
  const labels = {
    lang: effectiveLocale,
    voiceCall: t('electronUi.voiceCall'),
    expandCall: t('electronUi.expandCall'),
    reply: t('electronUi.replyMessage'),
    voiceSettings: t('electronUi.goToVoiceSettings'),
    mini: t('electronUi.minimize'),
    mic: t('electronUi.muteMic'),
    speaker: t('electronUi.muteSpeaker'),
    video: t('electronUi.liveVideoSource'),
    captions: t('electronUi.liveCaptions'),
    hangup: t('electronUi.endCall'),
  }
  // Values cross the isolated-world boundary as data. All user text uses textContent.
  return `(()=>{const s=${JSON.stringify(state)},l=${JSON.stringify(labels)},m=document.querySelector('main'),q=id=>document.querySelector(id);
    if(!m)return;
    document.documentElement.lang=l.lang;
    m.dataset.mini=${mini};m.tabIndex=${mini?0:-1};m.setAttribute('aria-label',${mini}?l.expandCall:l.voiceCall);
    for(const key of ['surface','ink','accent'])if(key in s)m.style.setProperty('--'+key,s[key]);
    if('settingsLabel'in s)q('#settings').dataset.customLabel=s.settingsLabel||'';
    q('header span').textContent=l.voiceCall;
    q('#reply').textContent=l.reply;
    for(const [id,text] of [['mini',l.mini],['mic',l.mic],['speaker',l.speaker],['video',l.video],['captions',l.captions],['hangup',l.hangup]]){
      const a=q('#'+id);a.title=text;a.setAttribute('aria-label',text);
    }
    q('#settings').textContent=q('#settings').dataset.customLabel||l.voiceSettings;
    if('phase'in s)m.dataset.phase=s.phase;if('level'in s)m.style.setProperty('--level',s.level);
    if('muted'in s){q('#mic').setAttribute('aria-pressed',s.muted);m.dataset.muted=s.muted}
    if('speakerMuted'in s)q('#speaker').setAttribute('aria-pressed',s.speakerMuted);
    if('avatar'in s){if(s.avatar)q('img').src=s.avatar;else q('img').removeAttribute('src');q('img').hidden=!s.avatar;q('i').hidden=!!s.avatar}
    if('name'in s){q('strong').textContent=s.name;q('i').textContent=s.name.slice(0,1)}
    if('status'in s)q('#status').textContent=s.status;
    if('error'in s){q('#error').hidden=!s.error;q('#error').textContent=s.error}
    if('settings'in s)q('#settings').hidden=!s.settings;if('voicemail'in s)q('#reply').hidden=!s.voicemail;
    const pre=q('pre');pre.hidden=${!captions};if('caption'in s){pre.textContent=s.caption;pre.scrollTop=pre.scrollHeight}
    q('#captions').setAttribute('aria-pressed',${captions});
  })()`
}
