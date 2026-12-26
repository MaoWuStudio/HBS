// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, screen } from 'electron'
import { createTranslator, detectAppLocale } from '@shared/i18n/core'
import type { SecretaryCall } from '@shared/secretary/secretaryCall'

function escape(text: string) { return text.replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!) }

export function createSecretaryPopup(title: string, command: (action:string) => void) {
  const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const popup = new BrowserWindow({ x:x+width-336, y:y+Math.max(0,height-340), width:320,height:214,
    frame:false,transparent:true,resizable:false,alwaysOnTop:true,skipTaskbar:true,show:false,title,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false} })
  popup.webContents.setWindowOpenHandler(({url}) => {
    const action = /^hbs-secretary:\/\/([a-z-]+)\/?$/u.exec(url)?.[1]
    if (action) command(action)
    return {action:'deny'}
  })
  popup.webContents.on('will-navigate',event=>event.preventDefault())
  popup.once('ready-to-show',()=>{if(!popup.isDestroyed())popup.showInactive()})
  return popup
}

export function showSecretaryIncomingWindow(call: SecretaryCall, answer: (accepted: boolean) => void, onStageAction?: (action:string)=>void) {
  const popup = createSecretaryPopup(call.name, action => {
    if (action === 'accept' || action === 'decline') answer(action==='accept')
    else onStageAction?.(action)
  })
  popup.once('closed',()=>answer(false))
  const locale = detectAppLocale(call.language ?? 'zh-CN')
  const t = createTranslator(locale)
  const html = `<!doctype html><html lang="${escape(locale)}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';img-src data:;media-src data:"><style>
  *{box-sizing:border-box}body{-webkit-app-region:drag;border-radius:18px;margin:0;padding:20px;font:14px system-ui;background:#193c38;color:#fff}header{display:flex;gap:14px;align-items:center}b{display:grid;place-items:center;width:48px;height:48px;border-radius:50%;background:#d1e5d6;color:#244a40;animation:breathe 2s infinite}img{width:100%;height:100%;border-radius:50%;object-fit:cover}strong{font-size:19px;overflow-wrap:anywhere}p{max-height:55px;overflow:auto}nav{display:flex;gap:8px}a{-webkit-app-region:no-drag;flex:1;padding:9px;text-align:center;border-radius:22px;background:#35534e;color:white;text-decoration:none}a:last-child{background:#d4f2cc;color:#234536}@keyframes breathe{50%{box-shadow:0 0 0 6px #ffffff25}}</style>
  <header><b>${/^data:image\/(?:png|jpeg|webp|svg\+xml);base64,/u.test(call.avatar) ? '<img alt="" src="' + escape(call.avatar) + '">' : escape(call.name.slice(0,1))}</b><strong>${escape(call.name)}</strong></header><p>${escape(t('electronUi.incomingVoiceCall'))} · ${escape(call.reason)}</p><nav><a target="_blank" href="hbs-secretary://decline">${escape(t('electronUi.declineToText'))}</a><a target="_blank" href="hbs-secretary://accept">${escape(t('electronUi.answerCall'))}</a></nav>`
  void popup.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => { if (!popup.isDestroyed()) popup.destroy() })
  return popup
}
