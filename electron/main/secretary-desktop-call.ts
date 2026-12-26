// SPDX-License-Identifier: MPL-2.0
import { screen, type BrowserWindow, type Point, type Rectangle } from 'electron'
import { getMainLocale } from '../i18n/main-locale'
import { createSecretaryPopup, showSecretaryIncomingWindow } from './secretary-incoming-window'
import { installStageGestures, renderStagePatch, secretaryCallStage } from './secretary-call-stage'
import type { SecretaryCall } from '@shared/secretary/secretaryCall'
import type { SecretaryDesktopAction, SecretaryDesktopCall } from '@shared/secretary/secretaryDesktopCall'

const stageUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';img-src data:;style-src \'unsafe-inline\'">' + secretaryCallStage)
const clamp = (value:number,min:number,max:number) => Math.max(min,Math.min(max,value))
const world = 117

export class SecretaryDesktopCallWindow {
  private window?: BrowserWindow
  private id?: string
  private state?: SecretaryDesktopCall
  private mini = false
  private captions = false
  private ready = false
  private visibleFraction = 1
  private drag?: {cursor:Point;bounds:Rectangle;moved:boolean}
  private edge?: {side:'left'|'right'|'top'; bounds:Rectangle}
  private slide?: ReturnType<typeof setInterval>
  constructor(private readonly control:(id:string,action:SecretaryDesktopAction)=>void) {}

  ring(call:SecretaryCall, answer:(accepted:boolean)=>void) {
    this.close()
    this.id=call.id
    this.window=showSecretaryIncomingWindow(call,answer,action=>this.command(action))
  }
  close(id?:string) {
    if(id && this.id!==id)return
    clearInterval(this.slide)
    const popup=this.window
    this.window=undefined;this.id=undefined;this.state=undefined;this.ready=false
    this.edge=undefined;this.drag=undefined;this.captions=false;this.mini=false
    if(popup && !popup.isDestroyed())popup.destroy()
  }
  update(id:string,state:SecretaryDesktopCall) {
    if(this.id!==id) this.close()
    this.id=id
    if(!this.window || this.window.isDestroyed())this.window=createSecretaryPopup(state.name,action=>this.command(action))
    const popup=this.window, prior=this.state
    this.state=state
    if(!prior) {
      popup.once('closed',()=>{
        if(this.window===popup && this.id===id){this.close(id);this.control(id,'hangup')}
      })
      this.mini=state.background
      this.resize()
      void popup.loadURL(stageUrl).then(async()=>{
        if(this.window!==popup || popup.isDestroyed())return
        await popup.webContents.executeJavaScriptInIsolatedWorld(world,[{code:installStageGestures}])
        if(this.window!==popup)return
        this.ready=true
        this.paint(this.state)
      }).catch(error=>{if(this.window===popup)console.warn('[Secretary] Call window:',error)})
    } else {
      const priorHasError=Boolean(prior.error||prior.settings||prior.voicemail)
      const nextHasError=Boolean(state.error||state.settings||state.voicemail)
      if(prior.background!==state.background||priorHasError!==nextHasError||prior.voicemail!==state.voicemail){this.mini=state.background;this.resize()}
      const patch=Object.fromEntries(Object.entries(state).filter(([key,value])=>prior[key as keyof SecretaryDesktopCall]!==value))
      this.paint(patch)
    }
  }
  private paint(patch:Partial<SecretaryDesktopCall> = {}) {
    const win=this.window
    if(!this.ready || !win || win.isDestroyed())return
    void win.webContents.executeJavaScriptInIsolatedWorld(world,[{code:renderStagePatch(patch,this.mini,this.captions,getMainLocale())}]).catch(error=>{
      if(this.window===win && !win.isDestroyed())console.warn('[Secretary] Call display:',error)
    })
  }
  private stageHeight() {
    if(this.mini)return 52
    const hasError=Boolean(this.state?.error||this.state?.settings||this.state?.voicemail)
    if(!hasError)return this.captions?408:310
    const base=this.state?.voicemail?424:388
    return this.captions?base+96:base
  }
  private resize() {
    const win=this.window
    if(!win)return
    clearInterval(this.slide)
    this.visibleFraction=1
    const from=this.edge?.bounds ?? win.getBounds(), area=screen.getDisplayMatching(from).workArea
    this.edge=undefined
    const width=Math.min(area.width,this.mini?52:320), height=Math.min(area.height,this.stageHeight())
    if(this.ready) void win.webContents.executeJavaScriptInIsolatedWorld(world,[{code:"document.querySelector('main').style.removeProperty('transform');document.querySelector('main').style.removeProperty('clip-path')"}]).catch(()=>{})
    win.setBounds({x:clamp(from.x,area.x,area.x+area.width-width),y:clamp(from.y,area.y,area.y+area.height-height),width,height})
  }
  private snap() {
    const win=this.window
    if(!win)return
    const b=win.getBounds(), a=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const side=b.x < a.x+16?'left':b.x+b.width > a.x+a.width-16?'right':b.y < a.y+16?'top':undefined
    if(!side)return
    this.edge={side,bounds:{...b,x:side==='left'?a.x:side==='right'?a.x+a.width-b.width:clamp(b.x,a.x,a.x+a.width-b.width),y:side==='top'?a.y:clamp(b.y,a.y,a.y+a.height-b.height)}}
    this.slideEdge(false)
  }
  private slideEdge(reveal:boolean) {
    if(!this.edge || !this.window || this.drag)return
    clearInterval(this.slide)
    const win=this.window, {side,bounds}=this.edge, from=this.visibleFraction
    const start=Date.now(), target=reveal?1:0.5
    // Crop within this display, including shared edges between two monitors.
    this.slide=setInterval(()=>{
      if(win.isDestroyed()){clearInterval(this.slide);return}
      const progress=Math.min(1,(Date.now()-start)/140)
      this.visibleFraction=from+(target-from)*progress
      const crop=Math.round(52*(1-this.visibleFraction))
      const x=side==='right'?bounds.x+crop:bounds.x
      win.setBounds({x,y:bounds.y,width:side==='top'?52:52-crop,height:side==='top'?52-crop:52})
      const offset=side==='left'?[-crop,0]:side==='top'?[0,-crop]:[0,0]
      const transform='translate('+offset[0]+'px,'+offset[1]+'px)'
      // Some window managers enforce a minimum native width above half the orb.
      const clip = side === 'right' ? 'inset(0 '+crop+'px 0 0)' : 'none'
      const code = "document.querySelector('main').style.transform="+JSON.stringify(transform)+";document.querySelector('main').style.clipPath="+JSON.stringify(clip)
      void win.webContents.executeJavaScriptInIsolatedWorld(world,[{code}]).catch(()=>{})
      if(progress===1)clearInterval(this.slide)
    },16)
  }
  private command(action:string) {
    const win=this.window
    if(!win || !this.state || !this.id)return
    if(action==='grab' && this.mini){clearInterval(this.slide);this.drag={cursor:screen.getCursorScreenPoint(),bounds:win.getBounds(),moved:false};return}
    if(this.drag && (action==='move'||action==='drop'||action==='cancel-drag')){
      const point=screen.getCursorScreenPoint(), dx=point.x-this.drag.cursor.x,dy=point.y-this.drag.cursor.y
      if(Math.hypot(dx,dy)>=4)this.drag.moved=true
      if(this.drag.moved){
        if(this.edge)this.resize()
        win.setPosition(this.drag.bounds.x+dx,this.drag.bounds.y+dy)
      }
      if(action==='move')return
      const moved=this.drag.moved
      this.drag=undefined
      if(moved)this.snap()
      else if(action==='drop'){this.mini=false;this.resize();this.paint()}
      return
    }
    if(this.mini && (action==='peek'||action==='hide-edge')){this.slideEdge(action==='peek');return}
    if(action==='mini'||action==='expand'){this.mini=action==='mini';this.resize();this.paint();return}
    if(action==='captions'){this.captions=!this.captions;this.resize();this.paint();return}
    if(action==='mic'||action==='speaker'||action==='video'||action==='hangup'||action==='settings'&&this.state.settings||action==='reply'&&this.state.voicemail)this.control(this.id,action)
  }
}
