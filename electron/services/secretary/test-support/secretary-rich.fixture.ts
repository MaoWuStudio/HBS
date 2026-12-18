// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { BrowserWindow } from 'electron'

export async function captureSecretary(win: BrowserWindow, directory: string, name: string) {
  const label = process.env.HBS_SECRETARY_UI_EVIDENCE
  if (!label || !/^[a-z0-9_-]+$/iu.test(label)) return
  const out = path.join(path.dirname(directory),label)
  await mkdir(out,{recursive:true})
  // The sandboxed frame composites in a different process from the parent window.
  await win.webContents.mainFrame.frames[0].executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  await win.webContents.capturePage()
  await new Promise(resolve=>setTimeout(resolve,260))
  await writeFile(path.join(out,name+'.png'),(await win.webContents.capturePage()).toPNG())
}

type Evaluate = (source: string) => Promise<unknown>
export async function verifySecretaryDeliverables(win: BrowserWindow,directory: string,js: Evaluate,until: Evaluate) {
  const host = (script: string) => win.webContents.executeJavaScript(script)
  await js("if(document.querySelector('#im').dataset.side==='profile')document.querySelector('[data-profile-trigger]').click()")
  // Synthetic two-second VP8/WebM color chart (640 × 360, 3 fps). A deterministic clip
  // avoids requiring an installed encoder or a hardware MediaRecorder in CI.
  const webm = [
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAUnEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTb',
    'uMU6uEElTDZ1OsggEVTbuMU6uEHFO7a1OsggUR7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECfQAAAAAAAFl',
    'Sua8quAQAAAAAAAEHXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhBPeQ1XgkrCCAoC6ggFomoECVbCEVbmBARJUw2fQ',
    'c3PNY8CLY8WIAAAAAAAAAAFnyJhFo4dFTkNPREVSRIeLTGF2YyBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAyLjAwMDAwMDAwMAAfQ7',
    'Z1Q6HngQCjQqaBAACAcEEAnQEqgAJoAQBHCIWFiIWEiAICArDmW/rf5V9UpQnrf45XQ84L9g+zP2AcIB/UD3/9xy3mayAYsB/QFigP4AsA8Iq7',
    'SoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paV',
    'CcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCbAxWmT3jO6lQ8fBl',
    'IB6yNpjwg2uc4aTXOcNJrmsOnt5cfYzRndSoePgLK38vm4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCOJOp1RZwZSAe8ZpChGSqRuhpNc5w0',
    'muc4aTXO6N5cfYzRndSoPvfblrzhpNc5w0muc4aTXOcNJrnOGk1znDSa5zhOE8HQPeI3lx9jNGd1Kh4+DKQD3jO6lQ8fBlIB6yWsVQuszYWbVy',
    'pSAe8Z3UqHj4MpAPeM7qVDx8GUgHvGd1HYgS6nO2lQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoT',
    'ilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlQnFLSoTilpUI4D+/tbdUm2UiDLnR5+En/+diA9tK3D5Szy6nYfsGHht',
    'OygTiIT48vTj//8/FfpoUhqsACLzj7inLP9H+H9rTRsxAl6gJiInilrbJHfiqrhleoP0lHgqxPyhGFR0X3/4N4Gh6fbp9OQDS4IAB5G/qpgPkE',
    'icD12o4EhC+kvacvogNegqoAAjzdtkX67GlACjtIEBTQCRBQALEWAAGAAYWC/0FitMDBcuKfoIgAQAAIbQWY6L3KTX5yrGRWZCT7MUYaCyoACj',
    'sIECmwARBQALEWAAGAAYWC/n6AiAAQAACPgF7e/XyDd/YP59xSYOmIevz17/vbiAAKOtgQPoALEEAAsRYAAYABhYL/QACIAEAACG0FmOi9yk1+',
    'cqxkVmQk+zFGGgsqAAo62BBTUAsQQACxFgABgAGFgv9AAIgAQAAIbQWY6L3KTX5yrGRWZCT7MUYaCyoACjrYEGgwCxBAALEWAAGAAYWC/0AAiA',
    'BAAAhtBZjovcpNfnKsZFZkJPsxRhoLKgABxTu2uRu4+zgQC3iveBAfGCAWrwgQM=',
  ].join('')
  await host(`
    window.deliveryVideo='data:video/webm;base64,'+${JSON.stringify(webm)};
    chats.chief=[{id:'delivery',role:'assistant',text:'已整理好本周会议的短片和音轨。',at:Date.now(),attachments:[
      {type:'file',kind:'video',name:'会议回顾.webm',mimeType:'video/webm',size:${Buffer.byteLength(webm,'base64')},artifactId:'weekly'},
      {type:'file',kind:'audio',name:'会议音轨.wav',mimeType:'audio/wav',size:96044,artifactId:'track',markers:[{timeSec:1,label:'讨论'}]},
    ]}];
    push({type:'history',sessionId:'chief'})
  `)
  await until("document.querySelector('.im-video-player-stage video')?.videoWidth===640")
  await js("document.querySelector('.im-video-play').click()")
  await until("document.querySelector('.im-video-player-stage video').currentTime>0")
  await js("document.querySelector('.im-video-player-stage video').pause();document.querySelector('.im-video-expand').focus()")
  await js("Promise.all(document.querySelector('[data-message=delivery]').getAnimations({subtree:true}).map(a=>a.finished)).then(()=>true)")
  assert.equal(await js("getComputedStyle(document.querySelector('.im-video-overlay')).opacity"),'1')
  await captureSecretary(win,directory,'delivery')
  await js("document.querySelector('.im-video-expand').click()")
  const preview = (index:number) => host(`new Promise(resolve=>{const check=()=>window.lastMediaPreview?.initialIndex===${index}?resolve(window.lastMediaPreview.items[${index}].source):setTimeout(check,10);check()})`)
  assert.deepEqual(await preview(0),{kind:'assistant-attachment',sessionId:'chief',messageId:'delivery',index:0})
  await js("document.querySelector('.im-audio-card .im-media-marker-chip').click()")
  await until("document.querySelector('.im-audio-card audio')?.currentTime>=1 && !document.querySelector('.im-audio-card audio').paused")
  await js("document.querySelector('.im-audio-play').click();document.querySelector('.im-audio-expand').click()")
  await until("document.querySelector('.im-audio-card audio').paused")
  assert.deepEqual(await preview(1),{kind:'assistant-attachment',sessionId:'chief',messageId:'delivery',index:1})
}

export async function verifyRichSecretary(win: BrowserWindow,directory: string,js: Evaluate,until: Evaluate) {
  const host = (script: string) => win.webContents.executeJavaScript(script)
  const chart = JSON.stringify({type:'bar',title:'本周用量',x:['周一','周二','周三','周四','周五'],series:[{name:'请求',values:[20,25,41,50,38]}]})
  const block = (language: string, source: string) => ['```'+language,source,'```'].join('\n')
  const content = [block('chart',chart),block('mermaid','flowchart LR\nA[检查] --> B[整理] --> C[汇报]')].join('\n\n')
  await host(await readFile(path.join(directory,'rich.js'),'utf8'))
  await host(`
    window.setTheme = theme => {
      document.documentElement.dataset.themePreset = theme;
      const tokens = theme==='dark'
        ? {'--text-primary':'#f0f2f4','--text-secondary':'#c8cad0','--surface-1':'#242424','--border-subtle':'#444'}
        : {'--text-primary':'#222','--text-secondary':'#53565a','--surface-1':'white','--border-subtle':'#ddd'};
      for (const [k,v] of Object.entries(tokens)) document.documentElement.style.setProperty(k,v);
      frame.contentWindow.postMessage({channel:'hbs:ui-environment',theme,tokens,language:'zh-CN'},'*');
    };
    window.renderBlockRequest = async (sender,data) => {
      const respond = result => sender.postMessage({channel:'hbs:app-result',requestId:data.requestId,result},'*');
      if (window.unsupported) return respond({ok:false,error:{message:'unsupported'}});
      try {
        const value = await richHost.renderExtensionBlock(data.language,data.source);
        if (data.source.includes('迟到')) window.resumeOld = () => respond({ok:true,value});
        else respond({ok:true,value});
      } catch(error) { respond({ok:false,error:{message:String(error)}}) }
    };
    window.publish = text => { chats.chief[0].text=text;push({type:'history',sessionId:'chief'}) };
    window.delivery = {runId:'run-1',text:{state:'sent',id:'msg'},call:{state:'busy'}};
    setTheme('light');
    publish(${JSON.stringify(content)})
  `)
  const loaded = (root: string) => `document.querySelectorAll('${root} .hbs-rich-figure > img').length===2 && [...document.querySelectorAll('${root} .hbs-rich-figure > img')].every(i=>i.naturalWidth>0 && i.src.startsWith('data:image/svg+xml;'))`
  await until(loaded('#flow'))
  await js("if(document.querySelector('#im').dataset.side==='profile')document.querySelector('[data-profile-trigger]').click()")
  await captureSecretary(win,directory,'im-light')
  await js("const s=document.querySelector('#flow .hbs-rich-figure summary');s.focus();s.click()")
  assert.equal(await js("document.activeElement.tagName==='SUMMARY' && document.querySelector('#flow details[open]').innerText.includes('本周用量')"),true)
  await js("document.activeElement.click();window.before=document.querySelector('#flow .hbs-rich-figure img')")
  await host("setTheme('dark')")
  await until("document.querySelector('#flow .hbs-rich-figure img')?.src!==window.before.src && "+loaded('#flow'))
  await captureSecretary(win,directory,'im-dark')
  await host(`snap.routines=[{id:'demo',title:'每日巡检',prompt:${JSON.stringify(content)},status:'active',revision:1,nextRunAt:Date.now()+3600000,
    checkedAt:Date.now(),baselineObservation:${JSON.stringify(content)},watchMode:true,callOnTrigger:true,urgent:false,
    timing:{kind:'interval',at:Date.now(),everyMs:43200000},signInRequired:{reason:'需要验证登录'}}];push({changed:true})`)
  await js("if(!document.querySelector('.profile'))document.querySelector('[data-profile-trigger]').click()")
  await until("!!document.querySelector('.signin-alert')")
  await js("document.querySelector('.signin-alert').click()")
  await until(loaded('.doc-preview-body')+' && '+loaded('.routine-baseline'))
  await until("document.querySelector('[data-run-receipt]')?.innerText.includes('忙线，未响铃')")
  assert.equal(await js("document.querySelector('[data-run-receipt]').innerText.includes('已发到秘书会话')"),true)
  await captureSecretary(win,directory,'document-dark')
  await js("document.querySelector('.routine-baseline').scrollIntoView({block:'center'})")
  await captureSecretary(win,directory,'baseline-dark')
  await js("document.querySelector('[data-run-receipt]').scrollIntoView({block:'end'})")
  await captureSecretary(win,directory,'receipt-dark')
  await js("document.querySelector('dialog[open]').close()")
  await js("document.querySelector('[data-session=web]').click()")
  await until("!document.querySelector('#flow [data-message=hello]')")
  await js("document.querySelector('[data-session=chief]').click()")
  await until(loaded('#flow'))
  win.setContentSize(580,780)
  await until('innerWidth<=580')
  await js("if(document.querySelector('#im').dataset.side==='profile')document.querySelector('[data-profile-trigger]').click()")
  await host("setTheme('light')")
  await until("document.documentElement.dataset.theme==='light' && "+loaded('#flow'))
  await js("document.querySelector('#flow').scrollTop=0")
  assert.equal(await js("document.querySelector('#flow').scrollWidth<=document.querySelector('#flow').clientWidth"),true)
  await captureSecretary(win,directory,'im-narrow')
  await host('publish('+JSON.stringify(block('chart',chart.replace('本周用量','迟到')))+')')
  await host("new Promise(resolve=>{const check=()=>window.resumeOld?resolve(true):setTimeout(check,10);check()})")
  await host("push({type:'stream',sessionId:'chief',revision:99});publish('最新消息');resumeOld()")
  await until("document.querySelector('#flow').innerText.includes('最新消息') && !document.querySelector('#flow img[alt=迟到]')")
  await host('window.unsupported=true;publish('+JSON.stringify(content)+')')
  await until("document.querySelectorAll('#flow .hbs-rich-figure details[open]').length===2")
  assert.equal(await js("document.querySelector('#flow').innerText.includes('flowchart LR')"),true)
}
