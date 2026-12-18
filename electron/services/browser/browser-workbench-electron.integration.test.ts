// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { fixtureRawSources, hostLocationModule } from '../host/test-support/electron-fixture'
import {
  artifactParent,
  buildExtensionPreload,
  cleanupArtifactDir,
  createArtifactDir,
  moduleRef,
  project,
  runElectronProcess,
} from './test-support/browser-electron-harness'

describe('Electron browser workbench integration', () => {
  it('navigates real Electron tabs through the production IPC and keeps pages alive under renderer overlays', async () => {
    const artifacts = path.join(artifactParent, `browser-tabs-${randomUUID()}`)
    const hostDirectory = path.join(artifacts, 'host')
    const userData = path.join(artifacts, 'user-data')
    const report = path.join(artifacts, 'report.json')
    await fs.mkdir(userData, { recursive: true })
    await fs.mkdir(hostDirectory, { recursive: true })
    try {
      await build({
        stdin: {
          contents: `import { contextBridge, ipcRenderer } from 'electron';
            contextBridge.exposeInMainWorld('workbench', {
              browserFixtureRequest: (method,input) => ipcRenderer.invoke('browser-fixture:request',{method,input}),
              browserWorkbenchGetState: () => ipcRenderer.invoke('browser-workbench:get-state'),
              browserWorkbenchCreateTab: input => ipcRenderer.invoke('browser-workbench:create-tab', input),
              browserWorkbenchSelectTab: input => ipcRenderer.invoke('browser-workbench:select-tab', input),
              browserWorkbenchOpen: input => ipcRenderer.invoke('browser-workbench:open', input),
              browserWorkbenchSearch: input => ipcRenderer.invoke('browser-workbench:search', input),
              browserWorkbenchSetBounds: input => ipcRenderer.invoke('browser-workbench:set-bounds', input),
              browserWorkbenchSetZoomFactor: input => ipcRenderer.invoke('browser-workbench:set-zoom-factor', input),
              browserWorkbenchGoBack: input => ipcRenderer.invoke('browser-workbench:go-back', input),
              browserWorkbenchGoForward: input => ipcRenderer.invoke('browser-workbench:go-forward', input),
              browserWorkbenchReload: input => ipcRenderer.invoke('browser-workbench:reload', input),
              browserWorkbenchClose: input => ipcRenderer.invoke('browser-workbench:close', input),
              browserWorkbenchGetPreferences: () => ipcRenderer.invoke('browser-workbench:get-preferences'),
              browserWorkbenchGetReview: input => ipcRenderer.invoke('browser-workbench:get-review', input),
              browserWorkbenchCaptureSnapshot: input => ipcRenderer.invoke('browser-workbench:capture-snapshot', input),
              browserWorkbenchPerformAction: input => ipcRenderer.invoke('browser-workbench:perform-action', input),
              onBrowserWorkbenchReviewChanged: callback => { const listener=(_event,value)=>callback(value); ipcRenderer.on('browser-workbench:review-changed', listener); return ()=>ipcRenderer.removeListener('browser-workbench:review-changed', listener); },
              onBrowserWorkbenchStateChanged: callback => { const listener=(_event,value)=>callback(value); ipcRenderer.on('browser-workbench:state-changed', listener); return ()=>{ipcRenderer.removeListener('browser-workbench:state-changed', listener);}; },
            });`,
          resolveDir: project,
          loader: 'ts',
        },
        outfile: path.join(hostDirectory, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'playwright-core', 'better-sqlite3'],
      })
      await build({
        stdin: {
          contents: `import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
            import {WorkbenchBrowserSurface} from ${moduleRef('src/frontends/default/workbench/test-support/browser-ui-renderer.fixture.tsx')};
            import {NativeSurfaceVisibilityProvider} from ${moduleRef('src/features/workbench/nativeSurfaceVisibility.tsx')};
            const userApi={getPreferences:()=>window.workbench.browserWorkbenchGetPreferences(),listDevServers:async()=>[]};
            function Fixture(){const [overlay,setOverlay]=useState(false);const [visible,setVisible]=useState(true);window.setTestOverlay=setOverlay;window.setTestSurfaceVisible=setVisible;return <NativeSurfaceVisibilityProvider visible={!overlay}><WorkbenchBrowserSurface visible={visible} layoutKey="native-test" userApi={userApi}/>{overlay&&<div id="test-overlay" role="dialog" aria-modal="true" style={{position:'fixed',inset:0,background:'#bb3344'}}>Application overlay</div>}</NativeSurfaceVisibilityProvider>}
            createRoot(document.getElementById('root')).render(<Fixture/>);`,
          resolveDir: project,
          loader: 'tsx',
        },
        outfile: path.join(hostDirectory, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        loader: { '.css': 'empty' },
      })
      await fs.writeFile(path.join(hostDirectory, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><style>html,body,#root{height:100%;margin:0}button{border:0;background:transparent}input{box-sizing:border-box}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      const runner = `
        import assert from 'node:assert/strict'; import fs from 'node:fs/promises'; import path from 'node:path'; import http from 'node:http';
        import {app,BrowserWindow,ipcMain} from 'electron';
        import {getExtensionWorkbenchDomain} from ${moduleRef('electron/services/extensions/extension-workbench-domain.ts')};
        import {registerBrowserWorkbenchHandlers} from ${moduleRef('electron/ipc/browser/browser-workbench-handler.ts')};
        import {getBuiltinModuleManager} from ${moduleRef('electron/services/extensions/builtin-module-manager.ts')};
        import {getExtensionManager} from ${moduleRef('electron/services/extensions/extension-manager-instance.ts')};
        import {ensureBrowserControlPlugin} from ${moduleRef('electron/services/browser/browser-control-plugin.ts')};
        import {createHostPinnedAppLocation} from ${hostLocationModule};
        const artifacts=${JSON.stringify(hostDirectory)}, report=${JSON.stringify(report)};
        app.setPath('userData',${JSON.stringify(userData)});
        const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
        const until=async(check,label)=>{const deadline=Date.now()+6000;while(Date.now()<deadline){try{const value=await check();if(value)return value;}catch{}await sleep(30);}throw new Error(label);};
        let win,server,finishSlow,stage='start'; const messages=[];
        const timeout=setTimeout(()=>{fs.writeFile(report,JSON.stringify({error:'Browser tab smoke timed out',stage,messages})).finally(()=>app.exit(1));},28000);
        app.whenReady().then(async()=>{
          await getExtensionManager().installDirectory(${moduleRef('build/plugins/browser')});
          const controlPackage=await getExtensionManager().installDirectory(${moduleRef('build/plugins/browser-control')});
          assert.equal(await ensureBrowserControlPlugin(),true);
          server=http.createServer((request,response)=>{const name=request.url==='/b'?'Page B':request.url==='/a2'?'Page A2':'Page A'; const send=()=>{response.setHeader('Content-Type','text/html;charset=utf-8');response.end('<html><head><title>'+name+'</title></head><body><h1>'+name+'</h1><input id="retained" value=""><a href="/a2">Next</a></body></html>');};if(request.url==='/slow'){finishSlow=send;}else send();});
          await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
          const entry=path.join(artifacts,'index.html');win=new BrowserWindow({show:false,width:1100,height:800,webPreferences:{preload:path.join(artifacts,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
          win.webContents.on('console-message',event=>messages.push(event.message));
          registerBrowserWorkbenchHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));const lifetime=new AbortController();win.once('closed',()=>lifetime.abort());ipcMain.handle('browser-fixture:request',(_event,request)=>getExtensionWorkbenchDomain('browserV1').request({installationId:'fixture',sessionId:null,workspaceId:null,workspacePath:null,access:'read-write',resourceScope:'workbench',signal:lifetime.signal,assertCurrent:()=>lifetime.signal.throwIfAborted()},request));
          await win.loadFile(entry);
          const invoke=(method,input)=>win.webContents.executeJavaScript('window.workbench.'+method+'('+JSON.stringify(input??null)+')');
          const state=()=>win.webContents.executeJavaScript('window.workbench.browserWorkbenchGetState()');
          const views=()=>win.contentView.children.filter(view=>'webContents' in view&&view.webContents!==win.webContents);
          await until(()=>win.webContents.executeJavaScript("Boolean(document.querySelector('[aria-label=\\"网址\\"]'))"),'Browser component did not mount');
          stage='first-page';let current=await invoke('browserWorkbenchOpen',{url:base+'/a',sessionId:'session-a',workspaceId:'workspace-a'});const first=current.activeTabId;
          await until(async()=>{const value=await state();return value.title==='Page A'&&value.visible;},'First page not visible');
          const firstView=views().find(view=>view.webContents.getURL()===base+'/a');const firstContents=firstView.webContents;
          assert.ok(firstContents.session.storagePath&&!path.relative(${JSON.stringify(userData)},firstContents.session.storagePath).startsWith('..'),'Browser storage must remain under isolated test userData');
          const edited=await invoke('browserWorkbenchPerformAction',{tabId:first,action:'type',locator:{selector:'#retained'},text:'kept across tabs'});assert.equal(edited.ok,true,JSON.stringify(edited));
          stage='new-tab-ui';await win.webContents.executeJavaScript("document.querySelector('[aria-label=\\"更多\\"]').click()");await until(()=>win.webContents.executeJavaScript('Array.from(document.querySelectorAll("button")).some(button=>button.textContent===\"新建标签页\")'),'Source tab menu not rendered');await win.webContents.executeJavaScript('Array.from(document.querySelectorAll("button")).find(button=>button.textContent===\"新建标签页\").click()');
          current=await until(async()=>{const value=await state();return value.tabs.length===2&&value.activeTabId!==first?value:false;},'Host did not create a second tab from the component');const second=current.activeTabId;
          await invoke('browserWorkbenchOpen',{tabId:second,url:base+'/b'});
          await until(async()=>{const value=await state();return value.title==='Page B'&&value.visible;},'Second page not visible');
          const secondView=views().find(view=>view.webContents.getURL()===base+'/b');
          assert.equal(firstView.getVisible(),false);assert.equal(secondView.getVisible(),true);assert.equal(firstContents.isDestroyed(),false);
          stage='select-and-retain';await invoke('browserWorkbenchSelectTab',{tabId:first});
          assert.equal(await firstView.webContents.executeJavaScript("document.getElementById('retained').value"),'kept across tabs');
          await invoke('browserWorkbenchSetZoomFactor',{tabId:first,zoomFactor:1.4});await invoke('browserWorkbenchSelectTab',{tabId:second});await invoke('browserWorkbenchSetZoomFactor',{tabId:second,zoomFactor:0.8});await invoke('browserWorkbenchSelectTab',{tabId:first});
          assert.equal((await state()).zoomFactor,1.4);assert.ok(Math.abs(firstView.webContents.getZoomFactor()-1.4)<0.01);
          stage='interface-zoom';win.webContents.setZoomFactor(1.25);await until(async()=>{const box=await win.webContents.executeJavaScript('(()=>{const r=document.querySelector("[data-browser-viewport]").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()');const actual=firstView.getBounds();return Math.abs(actual.y-Math.round(box.y*1.25))<=1&&Math.abs(actual.width-Math.round(box.width*1.25))<=1;},'Native page bounds did not follow interface zoom');assert.ok(Math.abs(firstView.webContents.getZoomFactor()-1.4)<0.01);win.webContents.setZoomFactor(1);await sleep(50);
          stage='navigation';await invoke('browserWorkbenchOpen',{tabId:first,url:base+'/a2'});await invoke('browserWorkbenchGoBack',{tabId:first});
          await until(()=>firstView.webContents.getURL()===base+'/a'&&!firstView.webContents.isLoading(),'Back navigation failed');
          await invoke('browserWorkbenchGoForward',{tabId:first});await until(()=>firstView.webContents.getURL()===base+'/a2'&&!firstView.webContents.isLoading(),'Forward navigation failed');
          stage='overlay';await win.webContents.executeJavaScript('window.setTestOverlay(true)');
          await until(async()=>views().every(view=>!view.getVisible())&&await win.webContents.executeJavaScript('Boolean(document.getElementById("test-overlay"))'),'Native views did not yield to renderer overlay');
          assert.equal(firstContents.isDestroyed(),false);assert.equal(secondView.webContents.isDestroyed(),false);
          await win.webContents.executeJavaScript('window.setTestOverlay(false)');await until(()=>firstView.getVisible(),'Native active page did not return after overlay closed');
          stage='hidden-surface';await win.webContents.executeJavaScript('window.setTestSurfaceVisible(false)');await until(()=>views().every(view=>!view.getVisible()),'Native view stayed visible after hiding surface');
          assert.equal((await state()).tabs.length,2);await win.webContents.executeJavaScript('window.setTestSurfaceVisible(true)');await until(()=>firstView.getVisible(),'Native view did not return after reopening surface');
          stage='module-disabled';await getExtensionManager().setEnabled(controlPackage.id,false);await getBuiltinModuleManager().setEnabled('browser',false);await until(async()=>!(await state()).enabled&&views().every(view=>!view.getVisible()),'Disabled module kept a native view visible');assert.equal((await state()).tabs.length,2);assert.equal(firstContents.isDestroyed(),false);await assert.rejects(()=>invoke('browserWorkbenchOpen',{tabId:first,url:base+'/disabled'}),/browser_module_disabled/);await getBuiltinModuleManager().setEnabled('browser',true);await until(()=>firstView.getVisible(),'Re-enabled visible panel did not restore its page');
          stage='late-navigation';const slow=assert.rejects(()=>invoke('browserWorkbenchOpen',{tabId:first,url:base+'/slow'}),/browser_navigation_interrupted/);await until(()=>Boolean(finishSlow),'Slow request was not started');
          await invoke('browserWorkbenchSelectTab',{tabId:second});await invoke('browserWorkbenchClose',{tabId:first});finishSlow();await slow;
          current=await state();assert.equal(current.activeTabId,second);assert.equal(current.url,base+'/b');assert.equal(current.lastError,null);assert.equal(current.tabs.length,1);assert.equal(firstContents.isDestroyed(),true);assert.equal(secondView.getVisible(),true);
          await win.webContents.executeJavaScript('document.querySelector(\"[aria-label=更多]\").click()');await until(()=>win.webContents.executeJavaScript('Array.from(document.querySelectorAll("button")).filter(button=>(button.getAttribute("aria-label")||"").startsWith("关闭标签页 ")).length===0'),'Duplicate tab rows should not be in the menu');await win.webContents.executeJavaScript('document.querySelector(\"[aria-label=更多]\").click()');
          stage='close-last';await invoke('browserWorkbenchClose',{tabId:second});current=await state();assert.equal(current.active,false);assert.equal(current.activeTabId,null);assert.equal(current.tabs.length,0);assert.equal(views().length,0);
          stage='native-destroyed';await invoke('browserWorkbenchCreateTab',{url:base+'/a'});const destroyedContents=views()[0].webContents;destroyedContents.close();await until(async()=>!(await state()).tabs.length&&views().length===0,'Destroyed native tab was retained');
          await fs.writeFile(report,JSON.stringify({ok:true,stages:['native-navigation','tabs-retained','zoom-retained','modal-hidden','surface-hidden','late-close'],messages}));
        }).then(()=>{clearTimeout(timeout);win?.destroy();server?.close();app.exit(0);}).catch(async error=>{clearTimeout(timeout);await fs.writeFile(report,JSON.stringify({error:String(error),stack:error.stack,stage,messages}));win?.destroy();server?.close();app.exit(1);});
      `
      await build({ stdin: { contents: runner, resolveDir: project, loader: 'ts' }, outfile: path.join(hostDirectory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'playwright-core', 'better-sqlite3'], tsconfig: path.join(project, 'tsconfig.json'), plugins: [fixtureRawSources] })
      const failure = await runElectronProcess([path.join(hostDirectory, 'main.cjs')], { cwd: hostDirectory, timeout: 35_000 })
      const result = JSON.parse(await fs.readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({ ok: true })
    } finally {
      await cleanupArtifactDir(artifacts)
    }
  }, 60_000)

  it('uses the real browser menus, download destination and retained history through production Host interfaces', async () => {
    const directory = await createArtifactDir('browser-library-')
    const host = path.join(directory, 'host'), report = path.join(directory, 'report.json')
    await fs.mkdir(host)
    try {
      await buildExtensionPreload(host)
      await build({
        stdin: {
          contents: `import{contextBridge,ipcRenderer}from'electron';const api={browserFixtureRequest:(method,input)=>ipcRenderer.invoke('browser-fixture:request',{method,input}),getLocalePreference:async()=> 'zh-CN',setLocalePreference:async()=>{}};
            for(const[name,channel]of Object.entries({browserWorkbenchGetState:'get-state',browserWorkbenchGetPreferences:'get-preferences',browserWorkbenchSetPreferences:'set-preferences',browserWorkbenchLibraryRequest:'library',browserWorkbenchCreateTab:'create-tab',browserWorkbenchGetReview:'get-review',browserWorkbenchOpen:'open',browserTranslationRequest:'translations'}))api[name]=input=>ipcRenderer.invoke('browser-workbench:'+channel,input);
            for(const[name,channel]of Object.entries({onBrowserWorkbenchStateChanged:'state-changed',onBrowserWorkbenchReviewChanged:'review-changed',onBrowserWorkbenchLibraryChanged:'library-changed'}))api[name]=callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('browser-workbench:'+channel,listener);return()=>ipcRenderer.removeListener('browser-workbench:'+channel,listener)};
            contextBridge.exposeInMainWorld('workbench',api);`,
          loader: 'ts',
          resolveDir: project,
        },
        bundle: true,
        platform: 'node',
        outfile: path.join(host, 'preload.cjs'),
        external: ['electron'],
      })
      await build({
        stdin: {
          contents: `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{MemoryRouter}from'react-router-dom';
            import{WorkbenchBrowserSurface}from ${moduleRef('src/frontends/default/workbench/test-support/browser-ui-renderer.fixture.tsx')};import{browserUserApi}from ${moduleRef('plugins/browser/src/browserApi.ts')};
            import{NativeSurfaceVisibilityProvider}from ${moduleRef('src/features/workbench/nativeSurfaceVisibility.tsx')};import{BrowserSettings}from ${moduleRef('src/features/browser/BrowserSettings.tsx')};import{I18nProvider}from ${moduleRef('src/i18n/I18nProvider.tsx')};
            import ${moduleRef('src/styles/variables.css')};import ${moduleRef('src/frontends/default/prototype.css')};import ${moduleRef('plugins/browser/src/style.css')};
            function Fixture(){const[view,setView]=useState('browser');window.setTestView=setView;return <I18nProvider><MemoryRouter initialEntries={['/settings?section=browser']}><NativeSurfaceVisibilityProvider visible={view==='browser'}>{view==='browser'?<WorkbenchBrowserSurface visible layoutKey="library" userApi={browserUserApi}/>:<div style={{height:'100%',overflow:'auto'}}><BrowserSettings/></div>}</NativeSurfaceVisibilityProvider></MemoryRouter></I18nProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);`,
          loader: 'tsx',
          resolveDir: project,
        },
        bundle: true,
        platform: 'browser',
        loader: { '.svg': 'dataurl' },
        outfile: path.join(host, 'renderer.js'),
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await fs.writeFile(path.join(host, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>html,body,#root{height:100%;margin:0}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      const runner = `import assert from'node:assert/strict';import fs from'node:fs/promises';import{mkdirSync}from'node:fs';import path from'node:path';import http from'node:http';import{app,BrowserWindow,ipcMain,dialog,shell}from'electron';import{zipSync,unzipSync,strToU8,strFromU8}from'fflate';
        import{getExtensionManager}from ${moduleRef('electron/services/extensions/extension-manager-instance.ts')};import{registerBrowserWorkbenchHandlers}from ${moduleRef('electron/ipc/browser/browser-workbench-handler.ts')};import{createHostPinnedAppLocation}from ${hostLocationModule};import{getExtensionWorkbenchDomain}from ${moduleRef('electron/services/extensions/extension-workbench-domain.ts')};import{getBrowserWorkbenchHost}from ${moduleRef('electron/services/browser/browser-workbench-service.ts')};import{BrowserDownloads}from ${moduleRef('electron/services/browser/browser-downloads.ts')};import{BrowserHistory}from ${moduleRef('electron/services/browser/browser-history.ts')};
        const directory=${JSON.stringify(directory)},host=${JSON.stringify(host)},report=${JSON.stringify(report)},remote=${JSON.stringify(process.env.HBS_GITHUB_DOWNLOAD_SMOKE === '1')};
        const userData=path.join(directory,'user-data'),systemDownloads=path.join(directory,'system-downloads'),selectedDownloads=path.join(directory,'chosen-downloads');mkdirSync(userData);mkdirSync(systemDownloads);mkdirSync(selectedDownloads);app.setPath('userData',userData);app.setPath('downloads',systemDownloads);
        const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(check,label,budget=8000)=>{const deadline=Date.now()+budget;while(Date.now()<deadline){const value=await check();if(value)return value;await sleep(40)}throw new Error(label)};
        let win,server,stage='start';const messages=[],evidence={};const timeout=setTimeout(()=>{fs.writeFile(report,JSON.stringify({error:'Fixture timed out',stage,messages})).finally(()=>app.exit(1))},remote?150000:75000);
        app.whenReady().then(async()=>{
          await getExtensionManager().installDirectory(${moduleRef('build/plugins/browser')});
          const archive=Buffer.from(zipSync({'README.txt':strToU8('Actual browser download fixture')}));
          const streamed=Buffer.from(zipSync({'README.txt':strToU8('Slow native download'),'payload.bin':new Uint8Array(512*1024)},{level:0}));
          server=http.createServer((request,response)=>{
            if(request.url==='/active.zip'||request.url==='/cancel.zip'){
              response.writeHead(200,{'Content-Type':'application/zip','Content-Length':streamed.length,'Content-Disposition':'attachment; filename="'+request.url.slice(1)+'"'});
              let offset=0;const timer=setInterval(()=>{response.write(streamed.subarray(offset,offset+8192));offset+=8192;if(offset>=streamed.length){clearInterval(timer);response.end()}},60);response.on('close',()=>clearInterval(timer));
            }else if(request.url==='/archive.zip'){response.writeHead(200,{'Content-Type':'application/zip','Content-Length':archive.length,'Content-Disposition':'attachment; filename="fixture.zip"'});response.end(archive)}
            else{response.setHeader('Content-Type','text/html;charset=utf-8');response.end('<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+('Long site title '.repeat(30))+'</title></head><body style="font-family:system-ui"><h1>Browser download fixture</h1><a id="zip" href="/archive.zip">Download ZIP</a><a id="active" href="/active.zip">Slow ZIP</a><a id="cancel" href="/cancel.zip">Cancel ZIP</a></body></html>')}
          });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
          const preferencesFile=path.join(userData,'browser-preferences.json'), savedOrigins=[base,{unreadable:true}];
          if(!remote)await fs.writeFile(preferencesFile,JSON.stringify({schemaVersion:1,retainSession:'unreadable',openLinksInPanel:true,allowedOrigins:savedOrigins,localFiles:[]}));
          const openedPaths=[],revealedPaths=[];shell.openPath=async filename=>{openedPaths.push(filename);return ''};shell.showItemInFolder=filename=>revealedPaths.push(filename);
          const entry=path.join(host,'index.html');win=new BrowserWindow({show:false,width:1000,height:740,webPreferences:{preload:path.join(host,'preload.cjs'),sandbox:true,contextIsolation:true,backgroundThrottling:false}});win.webContents.on('console-message',event=>messages.push(event.message));registerBrowserWorkbenchHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));
          const lifetime=new AbortController();ipcMain.handle('browser-fixture:request',(_event,request)=>getExtensionWorkbenchDomain('browserV1').request({installationId:'fixture',sessionId:null,workspaceId:null,workspacePath:null,access:'read-write',resourceScope:'workbench',signal:lifetime.signal,assertCurrent:()=>lifetime.signal.throwIfAborted()},request));
          const js=source=>win.webContents.executeJavaScript(source),invoke=(method,input)=>js('window.workbench.'+method+'('+JSON.stringify(input??null)+')');const click=async label=>{const query='Array.from(document.querySelectorAll("button")).find(button=>((button.getAttribute("aria-label")||button.textContent)=== '+JSON.stringify(label)+'||button.querySelector("span")?.textContent=== '+JSON.stringify(label)+'))';await until(()=>js('(()=>{const button='+query+';return button&&!button.disabled})()'),'Button not ready: '+label);await js(query+'.click()')};const library=()=>invoke('browserWorkbenchLibraryRequest',{action:'list'});const screenshot=async name=>{await win.webContents.capturePage();await sleep(180);await fs.writeFile(path.join(directory,name),(await win.webContents.capturePage()).toPNG())};
          await win.loadFile(entry);await until(()=>js('Boolean(document.querySelector("[aria-label=网址]"))'),'Browser UI missing');await invoke('browserWorkbenchOpen',{url:base+'/page'});const browser=getBrowserWorkbenchHost();const view=win.contentView.children.find(view=>'webContents'in view&&view.webContents!==win.webContents),contents=view.webContents;await until(()=>view.getVisible(),'Native page missing');
          stage='menu';await js('document.querySelector("[aria-label=网页操作]").dispatchEvent(new MouseEvent("mouseover",{bubbles:true}))');assert.equal(await js('Boolean(document.querySelector("[role=menu][aria-label=网页操作]"))'),false);await click('网页操作');await until(()=>js('Boolean(document.querySelector("[role=menu][aria-label=网页操作]"))'),'Click actions missing');await screenshot('actions.png');await js('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');await until(()=>view.getVisible(),'Native page did not return after action menu');await click('更多');await until(()=>js('Boolean(document.querySelector("[role=menu]"))'),'Menu missing');const box=await js('(()=>{const box=document.querySelector("[role=menu]").getBoundingClientRect();return {width:box.width,right:box.right,height:box.height}})()');assert.equal(box.width,260);assert.equal(await js('Array.from(document.querySelectorAll("button")).some(button=>button.textContent.includes("Long site title"))'),false);await screenshot('menu-wide.png');
          win.setSize(360,740);await sleep(150);const narrow=await js('(()=>{const box=document.querySelector("[role=menu]").getBoundingClientRect();return {width:box.width,left:box.left,right:box.right,viewport:innerWidth}})()');assert.ok(narrow.left>=0&&narrow.right<=narrow.viewport);await screenshot('menu-narrow.png');await click('页面尺寸');await click('手机 375×812');await until(()=>contents.executeJavaScript('innerWidth===375'),'Page size did not reach native view');await click('更多');await click('页面尺寸');await click('自适应');win.setSize(1000,740);await sleep(100);
          stage='download';await contents.executeJavaScript('document.getElementById("zip").click()');const first=await until(async()=>(await library()).downloads.find(row=>row.state==='completed'),'Native ZIP download missing');assert.equal(path.dirname(first.path),systemDownloads);assert.equal(strFromU8(unzipSync(await fs.readFile(first.path))['README.txt']),'Actual browser download fixture');await click('下载');await until(()=>js('document.body.textContent.includes("fixture.zip")'),'Download menu did not update');assert.equal(await js('document.querySelector("[role=dialog][aria-label=下载]").textContent.includes("%")'),false);assert.equal(await js('Boolean(document.querySelector("[role=progressbar]"))'),false);await screenshot('downloads.png');
          await click('打开下载文件夹');await until(()=>openedPaths.at(-1)===systemDownloads,'Download folder did not open');await click('打开文件 fixture.zip');await until(()=>openedPaths.at(-1)===first.path,'Saved file did not open');await click('所在文件夹 fixture.zip');await until(()=>revealedPaths.at(-1)===first.path,'Saved file was not revealed');
          const folderBox=await js('(()=>{const b=document.querySelector("[title=所在文件夹]").getBoundingClientRect();return{x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()');win.webContents.sendInputEvent({type:'mouseMove',...folderBox});await screenshot('download-hover.png');await click('清空下载记录');assert.ok(await js('document.querySelector("[role=alertdialog]").textContent.includes("保留下载文件")'));await click('取消');assert.equal((await library()).downloads.length,1);await click('下载');
          stage='history-popup';await click('历史记录');await until(()=>js('Boolean(document.querySelector(".hbs-browser-history-link"))'),'History popup missing');assert.equal(await js('document.activeElement.getAttribute("aria-label")'),'搜索浏览历史');await screenshot('history.png');
          await js('(()=>{const input=document.querySelector("[aria-label=搜索浏览历史]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"missing");input.dispatchEvent(new Event("input",{bubbles:true}))})()');await until(()=>js('document.body.textContent.includes("没有匹配的记录")'),'History search did not filter');await js('(()=>{const input=document.querySelector("[aria-label=搜索浏览历史]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"Long site");input.dispatchEvent(new Event("input",{bubbles:true}))})()');await until(()=>js('Boolean(document.querySelector(".hbs-browser-history-link"))'),'History result did not return');
          win.setSize(360,740);await sleep(150);const historyNarrow=await js('(()=>{const b=document.querySelector("[role=dialog][aria-label=历史记录]").getBoundingClientRect();return{left:b.left,right:b.right,width:b.width,viewport:innerWidth}})()');assert.ok(historyNarrow.left>=0&&historyNarrow.right<=historyNarrow.viewport);await screenshot('history-narrow.png');win.setSize(1000,740);
          await click('清空浏览历史');await until(()=>js('document.querySelector("[role=alertdialog]").textContent.includes("无法撤销")'),'History consequence missing');await click('取消');await js('document.querySelector(".hbs-browser-history-link").click()');await until(()=>browser.getState().tabs.length===2,'History did not reopen in a new tab');await until(()=>js('!document.querySelector("[role=dialog][aria-label=历史记录]")'),'History navigation did not settle');assert.equal(browser.getState().url,base+'/page');browser.closeTab(browser.getState().activeTabId);await until(()=>view.getVisible(),'Native page did not return from history');evidence.historyPopup={search:true,newTab:true,narrow:historyNarrow};
          stage='settings';await js('window.setTestView("settings")');await until(()=>js('Boolean(document.querySelector("[role=switch][aria-label=下载前询问保存位置]"))'),'Download settings missing');dialog.showOpenDialog=async()=>({canceled:false,filePaths:[selectedDownloads]});await click('更改');await until(async()=>(await library()).downloadDirectory===selectedDownloads,'Directory picker did not save');await click('下载前询问保存位置');await until(async()=>(await invoke('browserWorkbenchGetPreferences')).askBeforeDownload===true,'Ask-before-saving did not save');await click('下载前询问保存位置');await until(async()=>(await invoke('browserWorkbenchGetPreferences')).askBeforeDownload===false,'Ask-before-saving did not turn off');if(!remote){const observed=await invoke('browserWorkbenchGetPreferences');assert.deepEqual(observed.unavailable,['retainSession','allowedOrigins']);assert.deepEqual(observed.allowedOrigins,[base]);const raw=JSON.parse(await fs.readFile(preferencesFile,'utf8'));assert.deepEqual(raw.allowedOrigins,savedOrigins);assert.equal(raw.retainSession,'unreadable');assert.ok(await js('document.body.textContent.includes("部分浏览器设置无法读取")'))}await screenshot('settings.png');
          stage='selected-directory';await js('window.setTestView("browser")');await until(()=>view.getVisible(),'Browser did not return');await contents.executeJavaScript('document.getElementById("zip").click()');await until(async()=>(await library()).downloads.filter(row=>row.state==='completed').length===2,'Selected-directory ZIP missing');await contents.executeJavaScript('document.getElementById("zip").click()');await until(async()=>(await library()).downloads.filter(row=>row.state==='completed').length===3,'Duplicate ZIP missing');const downloads=(await library()).downloads;assert.ok(downloads.some(row=>row.path===path.join(selectedDownloads,'fixture.zip')));assert.ok(downloads.some(row=>row.path===path.join(selectedDownloads,'fixture (1).zip')));
          stage='download-activity';await contents.executeJavaScript('document.getElementById("active").click()');await until(async()=>(await library()).downloads.some(row=>row.safeFileName==='active.zip'&&row.state==='in_progress'&&row.receivedBytes>0),'Slow ZIP did not start');await until(()=>js('Number(document.querySelector("[aria-label=下载] [role=progressbar]")?.getAttribute("aria-valuenow"))>0'),'Closed toolbar activity missing');const initialProgress=await js('Number(document.querySelector("[aria-label=下载] [role=progressbar]").getAttribute("aria-valuenow"))');await until(()=>js('Number(document.querySelector("[aria-label=下载] [role=progressbar]")?.getAttribute("aria-valuenow"))>'+initialProgress),'Toolbar progress did not advance');await click('下载');await until(()=>js('Boolean(document.querySelector("[title=暂停下载]"))'),'Download ring control missing');
          const pauseBox=await js('(()=>{const b=document.querySelector("[title=暂停下载]").getBoundingClientRect();return{x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}})()');win.webContents.sendInputEvent({type:'mouseMove',...pauseBox});await screenshot('download-active.png');assert.equal(await js('getComputedStyle(document.querySelector(".hbs-browser-download-control-icon")).opacity'),'1');await click('暂停下载 active.zip');await until(async()=>(await library()).downloads.some(row=>row.safeFileName==='active.zip'&&row.paused),'Native download did not pause');await until(()=>js('Boolean(document.querySelector("[title=继续下载]"))'),'Resume control missing');await screenshot('download-paused.png');
          win.setSize(360,740);await sleep(150);const downloadNarrow=await js('(()=>{const b=document.querySelector("[role=dialog][aria-label=下载]").getBoundingClientRect(),row=document.querySelector(".hbs-browser-download-row"),control=row.querySelector(".hbs-browser-library-row-actions").getBoundingClientRect();return{left:b.left,right:b.right,width:b.width,viewport:innerWidth,rowWidth:row.clientWidth,rowContent:row.scrollWidth,controlsRight:control.right}})()');assert.ok(downloadNarrow.left>=0&&downloadNarrow.right<=downloadNarrow.viewport&&downloadNarrow.controlsRight<=downloadNarrow.right&&downloadNarrow.rowContent<=downloadNarrow.rowWidth);await screenshot('download-narrow.png');win.setSize(1000,740);await js('document.documentElement.dataset.hbsTheme="dark"');await screenshot('download-dark.png');await js('document.documentElement.dataset.hbsTheme="light"');
          await click('继续下载 active.zip');const activeFile=await until(async()=>(await library()).downloads.find(row=>row.safeFileName==='active.zip'&&row.state==='completed'),'Resumed native ZIP did not complete');assert.equal(strFromU8(unzipSync(await fs.readFile(activeFile.path))['README.txt']),'Slow native download');await until(()=>js('!document.querySelector("[role=progressbar]")'),'Completed download kept activity');await screenshot('download-completed.png');await click('下载');await until(()=>view.getVisible(),'Native view did not return');
          await contents.executeJavaScript('document.getElementById("cancel").click()');await until(async()=>(await library()).downloads.some(row=>row.safeFileName==='cancel.zip'&&row.state==='in_progress'),'Cancellable ZIP missing');await click('下载');await until(()=>js('Boolean(document.querySelector("[title=取消下载]"))'),'Cancel control missing');await click('取消下载 cancel.zip');await until(async()=>(await library()).downloads.some(row=>row.safeFileName==='cancel.zip'&&row.state==='cancelled'),'Native download did not cancel');await until(()=>js('!document.querySelector("[role=progressbar]")'),'Cancelled download kept activity');await click('移除记录 cancel.zip');await until(async()=>!(await library()).downloads.some(row=>row.safeFileName==='cancel.zip'),'Cancelled record did not remove');await click('下载');evidence.activity={closedToolbarProgress:initialProgress,advanced:true,pause:true,resume:true,cancel:true,completedRingRemoved:true,narrow:downloadNarrow,darkTheme:true};
          if(remote){stage='github-zip';await invoke('browserWorkbenchOpen',{tabId:browser.getState().activeTabId,url:'https://github.com/colbymchenry/codegraph'});await until(()=>contents.executeJavaScript('Array.from(document.querySelectorAll("button,summary")).some(button=>button.innerText.trim()==="Code")'),'GitHub Code menu missing',30000);await contents.executeJavaScript('Array.from(document.querySelectorAll("button,summary")).find(button=>button.innerText.trim()==="Code").click()');await until(()=>contents.executeJavaScript('Array.from(document.links).some(link=>link.href.includes("/archive/")&&link.href.endsWith(".zip"))'),'GitHub ZIP link missing');await contents.executeJavaScript('Array.from(document.links).find(link=>link.href.includes("/archive/")&&link.href.endsWith(".zip")).click()');const github=await until(async()=>(await library()).downloads.find(row=>row.sourceDomain?.includes('github')&&row.state==='completed'),'GitHub ZIP did not complete',90000);const bytes=await fs.readFile(github.path),entries=Object.keys(unzipSync(bytes));assert.ok(bytes.length>0&&entries.some(name=>name.endsWith('/README')||name.endsWith('/README.md')));await click('下载');await until(()=>js('Boolean(document.querySelector("[role=dialog][aria-label=下载]"))&&document.querySelector("[role=dialog][aria-label=下载]").textContent.includes("codegraph-main.zip")&&!document.querySelector("[role=progressbar]")'),'GitHub download UI missing');assert.equal(await js('document.querySelector("[role=dialog][aria-label=下载]").textContent.includes("%")'),false);await screenshot('github-download.png');await click('下载');evidence.github={filename:path.basename(github.path),bytes:bytes.length,entries:entries.length,path:github.path,state:github.state,sourceDomain:github.sourceDomain};}
          stage='retention';const restored=new BrowserDownloads(path.join(userData,'browser-downloads'));assert.equal(restored.list().length,(await library()).downloads.length);assert.ok(new BrowserHistory(path.join(userData,'browser-history.json')).list().some(row=>row.url===base+'/page'));await invoke('browserWorkbenchLibraryRequest',{action:'clear-downloads'});assert.equal((await library()).downloads.length,0);for(const row of restored.list())await fs.access(row.path);await invoke('browserWorkbenchLibraryRequest',{action:'clear-history'});assert.equal((await library()).history.length,0);evidence.menu=box;evidence.narrow=narrow;evidence.completedDownloads=restored.list().length;evidence.filesRetained=true;await fs.writeFile(report,JSON.stringify({ok:true,evidence,messages},null,2));
        }).then(()=>{clearTimeout(timeout);win?.destroy();server?.close();app.exit(0)}).catch(async error=>{clearTimeout(timeout);await fs.writeFile(report,JSON.stringify({error:String(error),stack:error.stack,stage,messages,evidence},null,2));win?.destroy();server?.close();app.exit(1)});`
      await build({ stdin: { contents: runner, loader: 'ts', resolveDir: project }, bundle: true, platform: 'node', format: 'cjs', outfile: path.join(host, 'main.cjs'), tsconfig: path.join(project, 'tsconfig.json'), loader: { '.py': 'text' }, external: ['electron', 'playwright-core', 'better-sqlite3'], plugins: [fixtureRawSources] })
      const failure = await runElectronProcess([path.join(host, 'main.cjs')], { cwd: host, timeout: process.env.HBS_GITHUB_DOWNLOAD_SMOKE === '1' ? 165_000 : 85_000 })
      const result: unknown = JSON.parse(await fs.readFile(report, 'utf8'))
      expect(result, String(failure ?? '')).toMatchObject({ ok: true })
    } finally {
      await cleanupArtifactDir(directory, 'Browser library evidence')
    }
  }, 180_000)

  it('captures real native elements and selections, retains annotations, and only inserts into Chat on a user action', async () => {
    const artifacts = path.join(artifactParent, `browser-review-${randomUUID()}`)
    const host = path.join(artifacts, 'host'), userData = path.join(artifacts, 'user-data'), report = path.join(artifacts, 'report.json')
    await fs.mkdir(host, { recursive: true })
    await fs.mkdir(userData, { recursive: true })
    try {
      await buildExtensionPreload(host)
      const methods = { browserWorkbenchGetState: 'get-state', browserWorkbenchGetPreferences: 'get-preferences', browserWorkbenchCaptureSnapshot: 'capture-snapshot', browserWorkbenchCreateTab: 'create-tab', browserWorkbenchSelectTab: 'select-tab', browserWorkbenchOpen: 'open', browserWorkbenchSetBounds: 'set-bounds', browserWorkbenchSetZoomFactor: 'set-zoom-factor', browserWorkbenchClose: 'close', browserWorkbenchGetReview: 'get-review', browserWorkbenchSetReviewMode: 'set-review-mode', browserWorkbenchCaptureReview: 'capture-review', browserWorkbenchMutateAnnotation: 'mutate-annotation', browserWorkbenchReadAnnotationAttachment: 'read-annotation-attachment' }
      await build({
        stdin: {
          contents: `import {contextBridge,ipcRenderer} from 'electron'; const api={browserFixtureRequest:(method,input)=>ipcRenderer.invoke('browser-fixture:request',{method,input})};
            for(const [name,channel] of Object.entries(${JSON.stringify(methods)}))api[name]=input=>ipcRenderer.invoke('browser-workbench:'+channel,input);
            api.onBrowserWorkbenchStateChanged=callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('browser-workbench:state-changed',listener);return()=>ipcRenderer.removeListener('browser-workbench:state-changed',listener)};
            api.onBrowserWorkbenchReviewChanged=callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('browser-workbench:review-changed',listener);return()=>ipcRenderer.removeListener('browser-workbench:review-changed',listener)};
            contextBridge.exposeInMainWorld('workbench',api);`,
          resolveDir: project,
          loader: 'ts',
        },
        outfile: path.join(host, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        external: ['electron', 'playwright-core', 'better-sqlite3'],
      })
      await build({
        stdin: {
          contents: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
            import {WorkbenchBrowserSurface} from ${moduleRef('src/frontends/default/workbench/test-support/browser-ui-renderer.fixture.tsx')};
            import {NativeSurfaceVisibilityProvider} from ${moduleRef('src/features/workbench/nativeSurfaceVisibility.tsx')};
            import {receiveComposerInsertions} from ${moduleRef('src/features/chat/composer/composerInsertion.ts')};
            import ${moduleRef('src/styles/variables.css')};
            import ${moduleRef('src/frontends/default/prototype.css')};
            window.insertions=[];receiveComposerInsertions(value=>window.insertions.push(value));
            const userApi={getPreferences:()=>window.workbench.browserWorkbenchGetPreferences(),listDevServers:async()=>[]};
            function Fixture(){const[visible,setVisible]=useState(true);window.setVisible=setVisible;return <NativeSurfaceVisibilityProvider visible={true}><WorkbenchBrowserSurface visible={visible} layoutKey="review-test" userApi={userApi}/></NativeSurfaceVisibilityProvider>};
            createRoot(document.getElementById('root')).render(<Fixture/>);`,
          resolveDir: project,
          loader: 'tsx',
        },
        outfile: path.join(host, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await fs.writeFile(path.join(host, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"><style>:root{--bg-primary:#fff;--bg-secondary:#f5f5f8;--border:#ddd;--text-primary:#222;--text-secondary:#666;--text-tertiary:#888;--accent:#8267cf}html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      const runner = `import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import http from 'node:http';import {app,BrowserWindow,nativeImage,ipcMain} from 'electron';
        import {getExtensionManager} from ${moduleRef('electron/services/extensions/extension-manager-instance.ts')};
        import {getExtensionWorkbenchDomain} from ${moduleRef('electron/services/extensions/extension-workbench-domain.ts')};
        import {registerBrowserWorkbenchHandlers} from ${moduleRef('electron/ipc/browser/browser-workbench-handler.ts')};
        import {createHostPinnedAppLocation} from ${hostLocationModule};
        import {getBuiltinModuleManager} from ${moduleRef('electron/services/extensions/builtin-module-manager.ts')};
        import {getBrowserWorkbenchHost} from ${moduleRef('electron/services/browser/browser-workbench-service.ts')};
        const host=${JSON.stringify(host)},report=${JSON.stringify(report)},userData=${JSON.stringify(userData)};app.setPath('userData',userData);
        const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(check,label)=>{const deadline=Date.now()+7000;while(Date.now()<deadline){try{const value=await check();if(value)return value;}catch{}await sleep(30)}throw new Error(label)};
        let win,server,stage='start';const messages=[];const timeout=setTimeout(()=>fs.writeFile(report,JSON.stringify({error:'timeout',stage,messages})).finally(()=>app.exit(1)),40000);
        app.whenReady().then(async()=>{
          await getExtensionManager().installDirectory(${moduleRef('build/plugins/browser')});
          server=http.createServer((request,response)=>{response.setHeader('Content-Type','text/html;charset=utf-8');response.end(request.url==='/frame'?'<button id="child" aria-label="Child button" style="width:180px;height:70px">Frame selection</button>':'<!doctype html><html><head><title>Review source</title></head><body style="padding:24px;font:16px sans-serif"><button id="pick" aria-label="Pick this button" onclick="window.pageClicks=(window.pageClicks||0)+1" style="width:200px;height:80px">Original button</button><p id="text">A complete selected sentence with ordinary source parameters.</p><iframe id="frame" src="/frame" style="display:block;width:300px;height:150px"></iframe><div style="height:1800px">Full-page content below the viewport.</div></body></html>')});
          await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port,url=base+'/page?mode=full#section';
          const entry=path.join(host,'index.html');win=new BrowserWindow({show:false,skipTaskbar:true,useContentSize:true,width:560,height:760,webPreferences:{preload:path.join(host,'preload.cjs'),contextIsolation:true,sandbox:true,backgroundThrottling:false}});win.webContents.on('console-message',event=>messages.push(event.message));win.showInactive();
          registerBrowserWorkbenchHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));const lifetime=new AbortController();win.once('closed',()=>lifetime.abort());ipcMain.handle('browser-fixture:request',(_event,request)=>getExtensionWorkbenchDomain('browserV1').request({installationId:'fixture',sessionId:null,workspaceId:null,workspacePath:null,access:'read-write',resourceScope:'workbench',signal:lifetime.signal,assertCurrent:()=>lifetime.signal.throwIfAborted()},request));await win.loadFile(entry);
          const js=code=>win.webContents.executeJavaScript(code);const invoke=(name,input)=>js('window.workbench.'+name+'('+JSON.stringify(input??{})+')');
          const clickLabel=label=>js('document.querySelector('+JSON.stringify('[aria-label="'+label+'"]')+')?.click()');
          const fill=(label,content)=>js('(()=>{const field=document.querySelector('+JSON.stringify('input[aria-label="'+label+'"]')+');field.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,'+JSON.stringify(content)+');field.dispatchEvent(new Event("input",{bubbles:true}));})()');
          const enter=()=>{win.webContents.sendInputEvent({type:'keyDown',keyCode:'ENTER'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'ENTER'})};
          const opened=await invoke('browserWorkbenchOpen',{url});const tabId=opened.activeTabId;
          await until(async()=>(await invoke('browserWorkbenchGetState')).visible,'native page did not become visible');
          const view=win.contentView.children.find(value=>'webContents'in value&&value.webContents!==win.webContents),contents=view.webContents;
          assert.ok(contents.session.storagePath&& !path.relative(userData,contents.session.storagePath).startsWith('..'),'Browser storage must remain under the isolated test userData');
          assert.equal((await invoke('browserWorkbenchGetState')).url,url);
          stage='full-page-screenshot';const fullPage=await getBrowserWorkbenchHost().captureUserScreenshot(tabId);assert.ok(nativeImage.createFromBuffer(fullPage).getSize().height>view.getBounds().height);
          stage='native-inspect';contents.debugger.on('message',(_event,method,value)=>{if(method==='Overlay.nodeHighlightRequested')messages.push(JSON.stringify({method,value}))});await invoke('browserWorkbenchSetReviewMode',{tabId,mode:'inspect'});
          const point=await contents.executeJavaScript('(()=>{const box=document.getElementById("pick").getBoundingClientRect();return{x:Math.round(box.x+box.width/2),y:Math.round(box.y+box.height/2)}})()');
          await sleep(120);contents.sendInputEvent({type:'mouseMove',...point});await until(()=>messages.some(value=>value.includes('nodeHighlightRequested')),'native hover missing');contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});await sleep(60);contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});
          let review=await until(async()=>{const value=await invoke('browserWorkbenchGetReview',{tabId});if(value.error&&messages[messages.length-1]!==value.error)messages.push(value.error);return value.capture?value:false},'Native picker did not capture an element');
          assert.equal(review.capture.text,'Original button');assert.equal(review.capture.source.url,url);assert.ok(review.capture.source.selector.includes('#pick'));assert.deepEqual(review.capture.element,{tagName:'button',name:'Pick this button',role:'button',focusable:true});assert.ok(review.capture.screenshot.content.length>100);assert.equal(await contents.executeJavaScript('window.pageClicks||0'),0);
          await until(()=>js('Boolean(document.querySelector("img[alt=选取时的网页]"))'),'inspection card not rendered');assert.equal(await js('window.insertions.length'),2);
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'native page did not return after inspection');
          stage='annotate-ui';await clickLabel('网页操作');await until(()=>js('Array.from(document.querySelectorAll("button")).some(button=>button.textContent==="批注")'),'page actions menu did not open');await js('Array.from(document.querySelectorAll("button")).find(button=>button.textContent==="批注").click()');await until(async()=>(await invoke('browserWorkbenchGetReview',{tabId})).mode==='annotate','annotation mode did not start');contents.sendInputEvent({type:'mouseMove',...point});contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point});await until(()=>js('Boolean(document.querySelector("input[aria-label=添加批注]"))'),'annotation composer did not open');await fill('添加批注','User annotation');
          const resizePanel=async width=>{
            await js('document.getElementById("root").style.width="'+width+'px"');
            await until(()=>js('Math.abs(document.getElementById("root").getBoundingClientRect().width-'+width+')<=1'),'panel did not resize');
          };
          await resizePanel(360);
          assert.equal(await js('(()=>{const card=document.querySelector("[data-anno-bubble]");return card.scrollWidth<=card.clientWidth&&card.getBoundingClientRect().width<=360})()'),true);
          await resizePanel(560);
          stage='annotation-large-attachment';const largeSize=43*1024*1024;await js('(()=>{const bytes=new Uint8Array('+largeSize+');bytes[bytes.length-1]=77;const clipboardData=new DataTransfer();clipboardData.items.add(new File([bytes],"large-evidence.bin",{type:"application/octet-stream"}));document.querySelector("input[aria-label=添加批注]").dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}))})()');
          await until(()=>js('document.body.textContent.includes("large-evidence.bin")'),'large clipboard attachment was not staged');enter();
          review=await until(async()=>{const value=await invoke('browserWorkbenchGetReview',{tabId});return value.annotations.length===1?value:false},'annotation was not persisted');const annotation=review.annotations[0];assert.equal(annotation.note,'User annotation');await until(()=>js('window.insertions.length===3'),'saved annotation was not attached');
          const largeAttachment=annotation.attachments.find(item=>item.name==='large-evidence.bin');assert.equal(largeAttachment.byteLength,largeSize);assert.equal(largeAttachment.storedFile,undefined);
          const inserted=(await js('window.insertions'))[2].attachments.find(item=>item.name==='large-evidence.bin');assert.equal(inserted.storedFile.byteLength,largeSize);assert.equal(inserted.content,'');
          const original=await invoke('browserWorkbenchReadAnnotationAttachment',{annotationId:annotation.id,attachmentId:annotation.attachments[0].id});assert.equal(original.type,'image');
          stage='reply-and-send';await until(()=>js('Boolean(document.querySelector("input[aria-label=回复]"))'),'reply composer did not open');await fill('回复','User follow-up');enter();await until(async()=>(await invoke('browserWorkbenchGetReview',{tabId})).annotations[0].replies?.length===1,'reply was not persisted');
          await until(()=>js('window.insertions.length===4'),'reply did not update the bound annotation');const insertion=(await js('window.insertions'))[3];assert.equal(insertion.kind,'annotation');assert.equal(insertion.mode,'update');assert.equal(insertion.quote.annotation.id,annotation.id);assert.equal(insertion.quote.annotation.note,'User annotation\\n\\nUser follow-up');assert.deepEqual(insertion.attachments[0].annotationIds,[annotation.id]);
          await until(()=>js('(()=>{const button=document.querySelector("[aria-label=编辑批注]");return button&&!button.disabled})()'),'annotation reply still busy');await clickLabel('编辑批注');await until(()=>js('Boolean(document.querySelector("input[aria-label=添加批注]"))'),'edit composer did not open');await fill('添加批注','Edited annotation');enter();await until(async()=>(await invoke('browserWorkbenchGetReview',{tabId})).annotations[0].note==='Edited annotation','source edit not saved');await until(()=>js('window.insertions.length===5'),'source edit did not update bound draft');assert.equal((await js('window.insertions'))[4].quote.annotation.id,annotation.id);
          stage='source-open';await invoke('browserWorkbenchOpen',{url,annotationId:annotation.id});await until(()=>js('Array.from(document.querySelectorAll("[data-screen-label]")).some(element=>element.dataset.screenLabel==="批注 · 线程")'),'source did not select matching annotation');
          await invoke('browserWorkbenchMutateAnnotation',{tabId,mutation:{action:'resolve',annotationId:annotation.id,resolved:true}});assert.equal((await invoke('browserWorkbenchGetReview',{tabId})).annotations[0].resolved,true);
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'native page not restored');
          stage='selection';await contents.executeJavaScript('(()=>{const range=document.createRange();range.selectNodeContents(document.getElementById("text"));const selection=getSelection();selection.removeAllRanges();selection.addRange(range)})()');
          review=await invoke('browserWorkbenchCaptureReview',{tabId,kind:'selection'});assert.equal(review.capture.text,'A complete selected sentence with ordinary source parameters.');
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'native page not restored after selection');
          stage='region';await invoke('browserWorkbenchSetReviewMode',{tabId,mode:'region'});await contents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:30,y:30});await contents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:250,y:140});await contents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:250,y:140});
          review=await until(async()=>{const value=await invoke('browserWorkbenchGetReview',{tabId});return value.capture?.kind==='region'?value:false},'Native region capture missing');assert.ok(review.capture.source.rect.width>0);assert.ok(review.capture.screenshot.content.length>100);
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'page not restored after region');
          stage='frame-and-zoom';
          await invoke('browserWorkbenchSetZoomFactor',{tabId,zoomFactor:1.4});
          await until(()=>Math.abs(contents.getZoomFactor()-1.4)<0.01,'manual zoom did not apply');
          await until(async()=>{
            const panelWidth=await js('document.querySelector("[data-browser-viewport]").getBoundingClientRect().width');
            return Math.abs(view.getBounds().width-panelWidth)<=1;
          },'native view did not follow the resized panel');
          assert.equal(getBrowserWorkbenchHost().setUserPreferences({autoFitWidth:true}).autoFitWidth,true);
          await until(()=>contents.getZoomFactor()>0&&contents.getZoomFactor()<1.4-0.01,'auto-fit zoom did not apply');
          assert.equal((await invoke('browserWorkbenchGetState')).zoomFactor,1.4);
          await invoke('browserWorkbenchSetReviewMode',{tabId,mode:'inspect'});
          const pageZoom=contents.getZoomFactor();assert.ok(pageZoom>0&&pageZoom<1.4,'a 560px window must fold the auto-fit scale into the requested 1.4 page zoom');
          const childPoint=await contents.executeJavaScript('(()=>{const frame=document.getElementById("frame"),outer=frame.getBoundingClientRect(),inner=frame.contentDocument.getElementById("child").getBoundingClientRect();return{x:Math.round((outer.x+frame.clientLeft+inner.x+inner.width/2)*'+pageZoom+'),y:Math.round((outer.y+frame.clientTop+inner.y+inner.height/2)*'+pageZoom+')}})()');
          contents.sendInputEvent({type:'mouseMove',...childPoint});contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...childPoint});contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...childPoint});
          review=await until(async()=>{const value=await invoke('browserWorkbenchGetReview',{tabId});if(value.error&&messages[messages.length-1]!==value.error)messages.push(value.error);return value.capture?.text==='Frame selection'?value:false},'Frame element was not selected at non-default zoom');assert.equal(review.capture.element.name,'Child button');assert.ok(review.capture.source.selector.includes('#child'));assert.equal(review.capture.source.url,url);
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'page not restored after frame selection');
          stage='cross-origin-frame';const crossUrl=base.replace('127.0.0.1','localhost')+'/frame';await contents.executeJavaScript('document.getElementById("frame").src='+JSON.stringify(crossUrl));const childFrame=await until(()=>contents.mainFrame.framesInSubtree.find(frame=>frame.url===crossUrl),'cross-origin frame missing');
          await invoke('browserWorkbenchSetReviewMode',{tabId,mode:'inspect'});await sleep(120);const childBox=await childFrame.executeJavaScript('(()=>{const box=document.getElementById("child").getBoundingClientRect();return{x:box.x+box.width/2,y:box.y+box.height/2}})()');const frameBox=await contents.executeJavaScript('(()=>{const frame=document.getElementById("frame"),box=frame.getBoundingClientRect();return{x:box.x+frame.clientLeft,y:box.y+frame.clientTop}})()');const crossPoint={x:Math.round((frameBox.x+childBox.x)*pageZoom),y:Math.round((frameBox.y+childBox.y)*pageZoom)};const beforeCross=review.capture.id;
          contents.sendInputEvent({type:'mouseMove',...crossPoint});contents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...crossPoint});contents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...crossPoint});
          review=await until(async()=>{const value=await invoke('browserWorkbenchGetReview',{tabId});if(value.error&&messages[messages.length-1]!==value.error)messages.push(value.error);return value.capture?.id!==beforeCross&&value.capture?.text==='Frame selection'?value:false},'Cross-origin frame element not selected');
          await clickLabel('关闭网页选取');await until(()=>view.getVisible(),'page not restored after cross-origin frame');
          stage='cross-origin-selection';await childFrame.executeJavaScript('(()=>{const button=document.getElementById("child");button.focus();const range=document.createRange();range.selectNodeContents(button);const selected=getSelection();selected.removeAllRanges();selected.addRange(range)})()');
          review=await invoke('browserWorkbenchCaptureReview',{tabId,kind:'selection'});assert.equal(review.capture.text,'Frame selection');assert.equal(review.capture.kind,'selection');assert.ok(review.capture.source.rect.y>frameBox.y);
          stage='module-retention';await getBuiltinModuleManager().setEnabled('browser',false);assert.equal((await invoke('browserWorkbenchGetReview',{tabId})).annotations.length,1);await assert.rejects(()=>invoke('browserWorkbenchCaptureReview',{tabId,kind:'viewport'}),/browser_module_disabled/);await getBuiltinModuleManager().setEnabled('browser',true);
          const manifest=JSON.parse(await fs.readFile(path.join(userData,'browser-review','annotations.json'),'utf8'));assert.equal(manifest.annotations[0].source.url,url);assert.equal(manifest.annotations[0].replies[0].note,'User follow-up');
          await fs.writeFile(report,JSON.stringify({ok:true,stages:['native-pick','selection','region','annotation-ui','reply','manual-chat','source-open','module-retention'],messages}));
        }).then(()=>{clearTimeout(timeout);win?.destroy();server?.close();app.exit(0)}).catch(async error=>{clearTimeout(timeout);await fs.writeFile(report,JSON.stringify({error:String(error),stage,stack:error.stack,messages}));win?.destroy();server?.close();app.exit(1)});`
      await build({ stdin: { contents: runner, resolveDir: project, loader: 'ts' }, outfile: path.join(host, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'playwright-core', 'better-sqlite3'], tsconfig: path.join(project, 'tsconfig.json'), plugins: [fixtureRawSources] })
      const failure = await runElectronProcess([path.join(host, 'main.cjs')], { cwd: host, timeout: 45_000 })
      const result = JSON.parse(await fs.readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, JSON.stringify(result) + (failure ? '\n' + String(failure) : '')).toMatchObject({ ok: true })
    } finally {
      await cleanupArtifactDir(artifacts)
    }
  }, 65_000)

  it('fits a fixed-width document in real Chromium without overriding user zoom or viewport presets', async () => {
    const artifacts = await createArtifactDir('browser-page-fit-')
    try {
      const main = path.join(artifacts, 'main.cjs')
      await build({
        entryPoints: [path.join(project, 'electron/services/browser/browser-page-fit.fixture.ts')],
        outfile: main,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        loader: { '.py': 'text' },
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronProcess([main, artifacts], { cwd: project, timeout: 45_000 })
      const result = JSON.parse(await fs.readFile(path.join(artifacts, 'report.json'), 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({ ok: true })
    } finally {
      await cleanupArtifactDir(artifacts)
    }
  }, 60_000)

  it('uses real isolated Electron pages and OS protection for synthetic data, translation and private handback', async () => {
    const artifacts = await createArtifactDir('browser-user-services-')
    const host = path.join(artifacts, 'host'), userData = path.join(artifacts, 'user-data'), report = path.join(artifacts, 'report.json')
    await fs.mkdir(host, { recursive: true })
    await fs.mkdir(userData, { recursive: true })
    const runner = `import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import http from 'node:http';import {app,BrowserWindow,safeStorage} from 'electron';
      import {BrowserWorkbenchService} from ${moduleRef('electron/services/browser/browser-workbench-service.ts')};
      import {BrowserUserDataStore} from ${moduleRef('electron/services/browser/browser-user-data-store.ts')};
      import {BrowserTranslationService} from ${moduleRef('electron/services/browser/browser-translation-service.ts')};
      import {BrowserUserServices} from ${moduleRef('electron/services/browser/browser-user-services.ts')};
      import {runBrowserAccountToolFixture} from ${moduleRef('electron/services/browser/browser-account-tool.fixture.ts')};
      import {BrowserAccountWorkflow,installBrowserAccountWorkflow} from ${moduleRef('electron/services/browser/browser-account-workflow.ts')};
      import {createBrowserTranslationModel} from ${moduleRef('electron/ipc/browser/browser-translation-model.ts')};
      import {createSyntheticTranslationProvider} from ${moduleRef('electron/services/browser/browser-translation-provider.fixture.ts')};
      import {loadConfig,saveConfig} from ${moduleRef('electron/services/config/config-store.ts')};
      const host=${JSON.stringify(host)},userData=${JSON.stringify(userData)},report=${JSON.stringify(report)};app.setPath('userData',userData);let win,server,provider;let stage='start';const stageAt=async value=>{stage=value;await fs.writeFile(report,JSON.stringify({ok:false,stage,pending:true}));};
      const until=async(check)=>{const end=Date.now()+8000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,20));}throw new Error('fixture condition timed out')};
      app.whenReady().then(async()=>{await stageAt('ready');
        assert.equal(await safeStorage.isAsyncEncryptionAvailable(),true);
        server=http.createServer((req,res)=>{res.setHeader('content-type','text/html;charset=utf-8');if(req.url==='/form'){res.end('<html lang="en"><title>Test form</title><form id="test" action="/verify" method="post"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Login</button></form><p>Private test page</p></html>');return;}if(req.url==='/verify'){res.end('<title>Extra verification</title><form action="/business" method="post"><input autocomplete="one-time-code" name="code"><button>Verify</button></form>');return;}if(req.url==='/business'){res.end('<title>Synthetic business</title><p>Business content</p>');return;}res.end('<html lang="en"><title>Test article</title><p id="first">Hello world</p><a href="/form">Sign in</a><p>Second paragraph</p></html>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
        win=new BrowserWindow({show:false,width:900,height:650,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}});await win.loadURL('about:blank');
        const browser=new BrowserWorkbenchService(()=>win,{isEnabled:()=>true});const opened=await browser.open({url:origin+'/article'});const tabId=opened.activeTabId,target={engine:'embedded',tabId};await until(()=>!browser.getState().loading);
        const data=new BrowserUserDataStore(path.join(userData,'synthetic.enc')),translations=new BrowserTranslationService(path.join(userData,'synthetic-translations.json'));
        const services=new BrowserUserServices(data,translations,{page:()=>{const page=browser.getState().tabs.find(row=>row.id===tabId);return{url:page.url,title:page.title,documentRevision:page.documentRevision}},content:(_target,command,revision)=>browser.userPageContent(tabId,command,revision),siteInfo:()=>browser.siteInfo(tabId),protect:()=>browser.protectAutofillPage(tabId),finish:()=>browser.finishPrivatePage(tabId)},async()=>({provider:'local-fixture',model:'synthetic',complete:async input=>input.paragraphs.map(row=>({id:row.id,text:'译：'+row.text}))}));
        await stageAt('site');assert.equal((await services.siteInfo(target)).security,'insecure');
        await stageAt('translation');const translation=await services.translate(target,{language:'中文'});await until(async()=>(await translations.state()).records.find(row=>row.id===translation.id).status==='completed');await services.show(target,translation.id);
        const view=win.contentView.children.find(view=>'webContents' in view&&view.webContents!==win.webContents),page=view.webContents;assert.equal(await page.executeJavaScript('document.getElementById("first").textContent'),'译：Hello world');assert.equal(await page.executeJavaScript('document.querySelector("a").getAttribute("href")'),'/form');await services.show(target,null);assert.equal(await page.executeJavaScript('document.getElementById("first").textContent'),'Hello world');
        await stageAt('context-point');win.showInactive();browser.setBounds({x:0,y:0,width:900,height:600});
        page.setBackgroundThrottling(false);
        await page.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        let contextReady=false;const stopContext=browser.subscribeContextMenu(()=>{contextReady=true});const point=await page.executeJavaScript('(()=>{const b=document.getElementById("first").getBoundingClientRect();return{x:(b.x+10)*'+page.getZoomFactor()+',y:(b.y+5)*'+page.getZoomFactor()+'}})()');page.emit('context-menu',{preventDefault(){}},{...point,selectionText:''});await until(()=>contextReady);browser.setBounds(null);const captured=await browser.captureContextMenu(tabId,'annotation',()=>{});assert.equal(captured.capture.text,'Hello world');assert.equal(captured.capture.purpose,'annotation');stopContext();
        await stageAt('protected-store');const account=await data.saveAccount({origin,site:'Test only',alias:'Synthetic',username:'SYNTHETIC_USER',password:'SYNTHETIC_PASSWORD'});const card=await data.saveCard({name:'Synthetic',holder:'TEST ONLY',number:'4111111111111111',expiry:'12/29',cvv:'123',saveCvv:true,billingAddressId:''});const reopened=new BrowserUserDataStore(path.join(userData,'synthetic.enc'));assert.equal((await reopened.readEntry('card',card)).cvv,'123');assert.ok(!(await fs.readFile(path.join(userData,'synthetic.enc'),'utf8')).includes('SYNTHETIC_PASSWORD'));assert.ok(!JSON.stringify(await data.list()).includes('SYNTHETIC_PASSWORD'));
        await stageAt('fill');await browser.open({url:origin+'/form',tabId});await until(()=>!browser.getState().loading);const suggestions=await services.suggestions(target),form=suggestions.forms.find(row=>row.kind==='account');const result=await services.fill(target,{documentRevision:suggestions.documentRevision,reference:{kind:'account',id:account},formId:form.id});assert.equal(result.filled,2);assert.equal(await page.executeJavaScript('document.querySelector("input[type=password]").value'),'SYNTHETIC_PASSWORD');await assert.rejects(()=>browser.captureSnapshot({tabId,includeScreenshot:true}),/browser_private_login_waiting_user/);await assert.rejects(()=>services.finish(target),/页面仍有/);
        await stageAt('handback');await browser.open({url:origin+'/article',tabId});await until(()=>!browser.getState().loading);await services.finish(target);assert.ok((await browser.captureSnapshot({tabId})).text.includes('Hello world'));await assert.rejects(()=>services.fill(target,{documentRevision:suggestions.documentRevision,reference:{kind:'account',id:account},formId:form.id}),/browser_document_changed/);
        await stageAt('private-workflow');await browser.open({url:origin+'/form',tabId});await until(()=>!browser.getState().loading);
        const workflowServices=new BrowserUserServices(data,translations,{page:target=>{const tab=browser.getState().tabs.find(tab=>tab.id===target.tabId);return{url:tab.url,title:tab.title,documentRevision:tab.documentRevision,sessionId:tab.sessionId}},content:(target,command,revision,assert)=>browser.userPageContent(target.tabId,command,revision,assert),siteInfo:target=>browser.siteInfo(target.tabId),protect:target=>browser.protectAutofillPage(target.tabId),finish:target=>browser.finishPrivatePage(target.tabId)},async()=>{throw new Error('No Provider use in private login fixture')});
        const workflow=new BrowserAccountWorkflow(workflowServices,{page:target=>{const tab=browser.getState().tabs.find(tab=>tab.id===target.tabId);return{url:tab.url,documentRevision:tab.documentRevision,sessionId:tab.sessionId}},createPrivate:target=>browser.createPrivateLoginTab(target),hasPage:target=>browser.hasPage(target),handback:async(target,caller)=>{browser.beginControl(target.tabId,caller,true);browser.completeControl(target.tabId,caller.callId)}});installBrowserAccountWorkflow(()=>workflow);
        const caller={sessionId:'synthetic-workflow',rootSessionId:'synthetic-workflow',turnId:'turn',callId:'call',workspaceId:'synthetic',actor:'main-agent',label:'Synthetic sign-in test'};const pending=workflow.request({target,caller,accountId:account,purpose:'Verify private sign-in',assertCurrent:()=>{}});await until(()=>workflow.state().logins.length===1);const prompt=workflow.state().logins[0];assert.ok(!JSON.stringify(prompt).includes('SYNTHETIC_PASSWORD'));await workflow.approve(prompt.id,account,true);const privateTarget=workflow.state().logins[0].target;assert.notEqual(privateTarget.tabId,tabId);await until(()=>browser.getState().tabs.find(tab=>tab.id===privateTarget.tabId).url.endsWith('/verify'));await assert.rejects(()=>browser.captureSnapshot({tabId:privateTarget.tabId,includeScreenshot:true}),/browser_private_login_waiting_user/);
        const privateContents=win.contentView.children.find(view=>'webContents'in view&&view.webContents.getURL()===origin+'/verify').webContents;await privateContents.executeJavaScript('document.querySelector("input").value="SYNTHETIC_OTP"');await assert.rejects(()=>workflow.finish(prompt.id),/页面仍有/);await browser.open({url:origin+'/business',tabId:privateTarget.tabId});await until(()=>!browser.getState().tabs.find(tab=>tab.id===privateTarget.tabId).loading);await workflow.finish(prompt.id);const returned=await pending;assert.equal(returned.authenticated,'user-confirmed');assert.ok(!JSON.stringify(returned).includes('SYNTHETIC_PASSWORD'));assert.ok((await browser.captureSnapshot({tabId:privateTarget.tabId})).text.includes('Business content'));browser.closeTab(privateTarget.tabId);
        await stageAt('registered-login-tool');await runBrowserAccountToolFixture(browser,workflow,account,userData,origin+'/form',${moduleRef('build/plugins/browser-control')});workflow.close();
        await stageAt('Provider-Core-fixture');provider=await createSyntheticTranslationProvider();const config=loadConfig();saveConfig({...config,providers:{openai:{apiKey:'SYNTHETIC_KEY',baseUrl:provider.baseUrl,defaultModel:'synthetic',protocol:'responses'}}});const adapter=await createBrowserTranslationModel({language:'中文',instructions:'',provider:'openai',model:'synthetic',automaticOrigins:[],automaticLanguages:[]});let usage;const translated=await adapter.complete({paragraphs:[{id:'local',text:'Fixture text'}],language:'中文',instructions:'',signal:new AbortController().signal,onUsage:(inputTokens,outputTokens)=>usage={inputTokens,outputTokens}});assert.deepEqual(translated,[{id:'local',text:'模型译：Fixture text'}]);assert.equal(provider.requests.length,1);assert.equal(provider.requests[0].authorization,'Bearer SYNTHETIC_KEY');
        await fs.writeFile(report,JSON.stringify({ok:true,stage,syntheticOnly:true,checks:['real-page-text','source-restoration','OS-encrypted-CVV','secret-free-projection','private-screenshot-block','handback','stale-form-rejection']}));browser.closeTab(tabId);
      }).then(()=>{win?.destroy();server?.close();provider?.close();app.exit(0)}).catch(async error=>{await fs.writeFile(report,JSON.stringify({ok:false,stage,error:String(error),stack:error.stack}));win?.destroy();server?.close();provider?.close();app.exit(1)});`
    try {
      await build({ stdin: { contents: runner, resolveDir: project, loader: 'ts' }, outfile: path.join(host, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', loader: { '.py': 'text' }, external: ['electron', 'playwright-core', 'better-sqlite3'], tsconfig: path.join(project, 'tsconfig.json'), plugins: [fixtureRawSources] })
      const failure = await runElectronProcess([path.join(host, 'main.cjs')], { cwd: host, timeout: 45_000 })
      const result = await fs.readFile(report, 'utf8').then(value => JSON.parse(value)).catch(() => ({ ok: false, error: String(failure), output: failure && typeof failure === 'object' ? { stdout: (failure as { stdout?: string }).stdout, stderr: (failure as { stderr?: string }).stderr } : undefined }))
      expect(result, JSON.stringify({ result, commandFailure: failure ? String(failure) : undefined })).toMatchObject({ ok: true, syntheticOnly: true })
    } finally {
      await cleanupArtifactDir(artifacts)
    }
  }, 60_000)

  it('renders the trusted synthetic card and address editor against actual Host persistence', async () => {
    const directory = await createArtifactDir('browser-user-settings-')
    const host = path.join(directory, 'host'), report = path.join(directory, 'report.json'), userData = path.join(directory, 'user-data')
    await fs.mkdir(host); await fs.mkdir(userData)
    try {
      await build({
        stdin: {
          contents: `import{contextBridge,ipcRenderer}from'electron';contextBridge.exposeInMainWorld('workbench',{getLocalePreference:async()=> 'zh-CN',browserUserDataRequest:request=>ipcRenderer.invoke('browser-workbench:user-data',request),browserWorkbenchGetState:()=>ipcRenderer.invoke('browser-workbench:get-state'),browserAccountWorkflowRequest:request=>ipcRenderer.invoke('browser-workbench:account-workflow',request),onBrowserAccountWorkflowChanged:callback=>{const listener=()=>callback();ipcRenderer.on('browser-workbench:account-workflow-changed',listener);return()=>ipcRenderer.removeListener('browser-workbench:account-workflow-changed',listener)}});`,
          loader: 'ts',
          resolveDir: project,
        },
        bundle: true,
        platform: 'node',
        outfile: path.join(host, 'preload.cjs'),
        external: ['electron'],
      })
      await build({
        stdin: {
          contents: `import React from'react';import{createRoot}from'react-dom/client';import{MemoryRouter}from'react-router-dom';import{BrowserUserDataSettings}from ${moduleRef('src/features/browser/BrowserUserDataSettings.tsx')};import{BrowserAccountWorkflowProvider}from ${moduleRef('src/features/browser/BrowserAccountWorkflowProvider.tsx')};import{BrowserAccountWorkflowOverlay}from ${moduleRef('src/features/browser/BrowserAccountWorkflowUi.tsx')};import{I18nProvider}from ${moduleRef('src/i18n/I18nProvider.tsx')};import ${moduleRef('src/styles/variables.css')};import ${moduleRef('src/frontends/default/prototype.css')};createRoot(document.getElementById('root')).render(<I18nProvider><MemoryRouter><BrowserAccountWorkflowProvider><BrowserUserDataSettings/><BrowserAccountWorkflowOverlay sessionId={null}/></BrowserAccountWorkflowProvider></MemoryRouter></I18nProvider>);`,
          loader: 'tsx',
          resolveDir: project,
        },
        bundle: true,
        platform: 'browser',
        outfile: path.join(host, 'renderer.js'),
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await fs.writeFile(path.join(host, 'index.html'), '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>body{margin:0;background:var(--app-bg);font-family:var(--font-ui),sans-serif}#root{height:100vh;overflow:auto}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      await build({
        stdin: {
          loader: 'ts',
          resolveDir: project,
          contents: `import assert from'node:assert/strict';import fs from'node:fs/promises';import path from'node:path';import http from'node:http';import{getExtensionManager}from ${moduleRef('electron/services/extensions/extension-manager-instance.ts')};import{getBrowserWorkbenchHost}from ${moduleRef('electron/services/browser/browser-workbench-service.ts')};import{getBrowserAccountWorkflow}from ${moduleRef('electron/services/browser/browser-account-workflow.ts')};import{submitSyntheticAccount}from ${moduleRef('electron/services/browser/browser-private-form.fixture.ts')};import{app,BrowserWindow}from'electron';import{registerBrowserWorkbenchHandlers}from ${moduleRef('electron/ipc/browser/browser-workbench-handler.ts')};import{createHostPinnedAppLocation}from ${hostLocationModule};app.setPath('userData',${JSON.stringify(userData)});let win,server,stage='start';const report=${JSON.stringify(report)},host=${JSON.stringify(host)};const until=async check=>{const end=Date.now()+7000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,20));}throw new Error('UI condition timed out')};app.whenReady().then(async()=>{await getExtensionManager().installDirectory(${moduleRef('build/plugins/browser-control')});const entry=path.join(host,'index.html');win=new BrowserWindow({show:false,width:920,height:780,webPreferences:{preload:path.join(host,'preload.cjs'),sandbox:true,contextIsolation:true}});registerBrowserWorkbenchHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));await win.loadFile(entry);const js=code=>win.webContents.executeJavaScript(code);const click=label=>js('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+JSON.stringify(label)+')?.click()');const fill=(label,value)=>js('(()=>{const f=document.querySelector('+JSON.stringify('[aria-label="'+label+'"]')+');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(f,'+JSON.stringify(value)+');f.dispatchEvent(new Event("input",{bubbles:true}));})()');await until(()=>js('document.body.textContent.includes("添加账号")'));stage='card';await click('银行卡');await click('添加银行卡');await until(()=>js('Boolean(document.querySelector("[aria-label=卡号]"))'));await fill('卡号','4111111111111111');await fill('持卡人','TEST ONLY');await fill('有效期','12/29');await fill('安全码','123');assert.equal(await js('document.querySelector("input[type=checkbox]").checked'),false);await js('document.querySelector("input[type=checkbox]").click()');await fs.writeFile(path.join(host,'card.png'),(await win.webContents.capturePage()).toPNG());await click('保存');await until(()=>js('document.body.textContent.includes("1111")'));const data=await js('window.workbench.browserUserDataRequest({method:"list"})');assert.equal(data.cards[0].saveCvv,true);assert.ok(!JSON.stringify(data).includes('4111111111111111'));stage='address';await click('地址与联系信息');await click('添加地址');await until(()=>js('Boolean(document.querySelector("[aria-label=邮编]"))'));for(const[key,value]of Object.entries({'别名':'Synthetic','姓名':'TEST ONLY','国家/地区':'香港','地址行 1':'Fictional Street','邮编':'001234'}))await fill(key,value);await fs.writeFile(path.join(host,'address.png'),(await win.webContents.capturePage()).toPNG());await click('保存');await until(()=>js('document.body.textContent.includes("Fictional Street")'));const saved=await js('window.workbench.browserUserDataRequest({method:"list"})');assert.equal(saved.addresses[0].postal,'001234');stage='narrow';win.setContentSize(380,760);await click('编辑');await until(()=>js('Boolean(document.querySelector("[aria-label=邮编]"))'));assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'),true);await fs.writeFile(path.join(host,'narrow.png'),(await win.webContents.capturePage()).toPNG());await click('取消');win.setContentSize(920,780);stage='save-offer';server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');res.end(req.url.startsWith('/login')?'<title>Synthetic site</title><form action="/business" method="post"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>'+(req.url==='/login-spa'?'<script>document.querySelector("form").addEventListener("submit",event=>{event.preventDefault();setTimeout(()=>document.body.innerHTML="<p data-fixture-business>SPA business</p>",50)})</script>':''):'<title>Synthetic business</title><p>Business page</p>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;const browser=getBrowserWorkbenchHost();const untrusted=await submitSyntheticAccount(browser,win,origin+'/login','TEST_OFFER_USER','TEST_OFFER_PASSWORD',false);assert.equal(getBrowserAccountWorkflow().state().offers.length,0);browser.closeTab(untrusted.tabId);const target=await submitSyntheticAccount(browser,win,origin+'/login','TEST_OFFER_USER','TEST_OFFER_PASSWORD');await until(()=>js('document.querySelectorAll(".hbs-browser-save-bubble .hbs-browser-save-secret code").length===1'));assert.equal(await js('document.querySelector(".hbs-browser-save-bubble")?.getAttribute("aria-label")'),'保存网站账号');assert.equal(await js('document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-secret code")?.textContent'),'••••••••');assert.equal(await js('document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-summary strong")?.textContent'),'TEST_OFFER_USER');await fs.writeFile(path.join(host,'save-offer.png'),(await win.webContents.capturePage()).toPNG());await click('保存');await until(()=>getBrowserAccountWorkflow().state().offers.length===0);const accounts=await js('window.workbench.browserUserDataRequest({method:"list"})');assert.equal(accounts.accounts[0].username,'TEST_OFFER_USER');assert.equal(accounts.accounts[0].site,'Synthetic site');assert.ok(!JSON.stringify(accounts).includes('TEST_OFFER_PASSWORD'));browser.closeTab(target.tabId);stage='unchanged-submit';const unchanged=await submitSyntheticAccount(browser,win,origin+'/login','TEST_OFFER_USER','TEST_OFFER_PASSWORD');assert.equal(getBrowserAccountWorkflow().state().offers.length,0);browser.closeTab(unchanged.tabId);stage='update-submit';const changed=await submitSyntheticAccount(browser,win,origin+'/login','TEST_OFFER_USER','CHANGED_TEST_PASSWORD');await until(()=>js('Boolean(document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-secret code"))'));assert.equal(await js('document.querySelector(".hbs-browser-save-bubble")?.getAttribute("aria-label")'),'更新网站账号');assert.equal(await js('Array.from(document.querySelectorAll(".hbs-browser-save-detail-fields label")).find(l=>l.textContent.includes("别名"))?.querySelector("input")?.value'),'TEST_OFFER_USER');assert.equal(await js('document.querySelector(".hbs-browser-save-bubble-titles small")?.textContent'),'127.0.0.1');await click('暂不');await until(()=>getBrowserAccountWorkflow().state().offers.length===0);assert.equal((await js('window.workbench.browserUserDataRequest({method:"read",kind:"account",id:'+JSON.stringify(accounts.accounts[0].id)+'})')).password,'TEST_OFFER_PASSWORD');browser.closeTab(changed.tabId);const update=await submitSyntheticAccount(browser,win,origin+'/login','TEST_OFFER_USER','CHANGED_TEST_PASSWORD');await until(()=>js('Boolean(document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-secret code"))'));await click('保存');await until(()=>getBrowserAccountWorkflow().state().offers.length===0);assert.equal((await js('window.workbench.browserUserDataRequest({method:"read",kind:"account",id:'+JSON.stringify(accounts.accounts[0].id)+'})')).password,'CHANGED_TEST_PASSWORD');browser.closeTab(update.tabId);stage='SPA-submit';const spa=await submitSyntheticAccount(browser,win,origin+'/login-spa','TEST_SPA_USER','TEST_SPA_PASSWORD');await until(()=>js('Boolean(document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-secret code"))'));assert.equal(await js('document.querySelector(".hbs-browser-save-bubble .hbs-browser-save-summary strong")?.textContent'),'TEST_SPA_USER');await click('暂不');await until(()=>getBrowserAccountWorkflow().state().offers.length===0);assert.equal((await js('window.workbench.browserUserDataRequest({method:"list"})')).accounts.length,1);browser.closeTab(spa.tabId);await fs.writeFile(report,JSON.stringify({ok:true,syntheticOnly:true,stage,screenshots:['card.png','address.png','narrow.png','save-offer.png']}));}).then(()=>{server?.close();win?.destroy();app.exit(0)}).catch(async e=>{await fs.writeFile(report,JSON.stringify({ok:false,stage,error:String(e),stack:e.stack}));server?.close();win?.destroy();app.exit(1)});`,
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: path.join(host, 'main.cjs'),
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources, {
          name: 'fixture-os-auth',
          setup(builder) {
            builder.onResolve({ filter: /(?:^|\/)browser-os-auth$/ }, () => ({ path: 'browser-os-auth-fixture', namespace: 'fixture-os-auth' }))
            builder.onLoad({ filter: /.*/, namespace: 'fixture-os-auth' }, () => ({ contents: 'export class BrowserOsAuth { async configured() { return true } async verify() {} close() {} }', loader: 'ts' }))
          },
        }],
      })
      const failure = await runElectronProcess([path.join(host, 'main.cjs')], { cwd: host, timeout: 45_000 })
      expect(JSON.parse(await fs.readFile(report, 'utf8')), failure ? String(failure) : undefined).toMatchObject({ ok: true, syntheticOnly: true })
    } finally {
      if (process.env.HBS_BROWSER_TEST_KEEP_ARTIFACTS === '1') {
        for (const name of ['card.png', 'address.png', 'narrow.png', 'save-offer.png']) {
          await fs.copyFile(path.join(host, name), path.join(directory, name)).catch((error: { code?: string }) => { if (error.code !== 'ENOENT') throw error })
        }
        await fs.rm(host, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        await fs.rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } else {
        await cleanupArtifactDir(directory)
      }
    }
  }, 60_000)
})
