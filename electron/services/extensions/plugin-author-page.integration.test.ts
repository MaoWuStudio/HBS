// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build, type Loader } from 'esbuild'
import { fixtureRawSources, hostLocationModule } from '../host/test-support/electron-fixture'
import { rendererFixtureAssets } from './test-support/renderer-fixture-assets'
import { describe, expect, it } from 'vitest'

const execute = promisify(execFile)
const project = path.resolve('.')
const artifactParent = path.join(project, '.tmp/test-artifacts')
const modulePath = (relative: string) => JSON.stringify(path.join(project, relative))

const RENDERER_ASSET_LOADERS: Record<string, Loader> = {
  '.gif': 'dataurl',
  '.png': 'dataurl',
  '.svg': 'dataurl',
  '.ttf': 'dataurl',
  '.woff': 'dataurl',
  '.woff2': 'dataurl',
  '.wasm': 'dataurl',
}

async function runElectronChild(
  scriptPath: string,
  args: string[],
  options: { cwd?: string; timeout: number; maxBuffer?: number },
): Promise<unknown> {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    await execute(process.execPath, [scriptPath, ...args], {
      env,
      cwd: options.cwd,
      windowsHide: true,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
    })
    return undefined
  } catch (error) {
    return error
  }
}

async function removeArtifactDir(directory: string): Promise<void> {
  if (path.dirname(directory) === artifactParent) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

describe('extension isolated page & Electron UI integration', () => {
  it('runs the public HTML-only author example through the real isolated frame bridge and Host persistence', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'plugin-author-page-'))
    const host = path.join(directory, 'host')
    await fs.mkdir(host)
    try {
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `
            import {contextBridge,ipcRenderer} from 'electron';
            import {EXTENSION_CHANNELS as E} from ${modulePath('shared/extensions/extensionContracts.ts')};
            contextBridge.exposeInMainWorld('workbench', {
              bootstrap:()=>ipcRenderer.invoke('fixture:bootstrap'),
              onExtensionsPrepareClose:listener=>{const fn=(_event,value)=>listener(value);ipcRenderer.on(E.prepareClose,fn);return()=>ipcRenderer.removeListener(E.prepareClose,fn)},
              extensionsFinishClose:input=>ipcRenderer.invoke(E.finishClose,input),
              extensionsReadAppDocument:value=>ipcRenderer.invoke(E.readAppDocument,value),
              extensionsReadAppState:value=>ipcRenderer.invoke(E.readAppState,value),
              extensionsWriteAppState:value=>ipcRenderer.invoke(E.writeAppState,value),
              extensionsSetEnabled:value=>ipcRenderer.invoke(E.setEnabled,value),
            });
          `,
        },
        outfile: path.join(host, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
      })
      await build({
        stdin: {
          resolveDir: project,
          loader: 'tsx',
          contents: `
            import React,{useState} from 'react';import{createRoot}from'react-dom/client';
            import{ExtensionAppFrame}from ${modulePath('src/features/extensions/ExtensionAppView.tsx')};
            window.workbench.bootstrap().then(extensionId=>{
              function Fixture(){const[document,setDocument]=useState(null);
                window.reloadExample=async()=>{const result=await window.workbench.extensionsReadAppDocument({extensionId,appId:'page',instanceId:crypto.randomUUID()});if(!result.ok)throw new Error(result.error.message);setDocument(result.value)};
                window.toggleExample=enabled=>window.workbench.extensionsSetEnabled({extensionId,enabled});
                return document?<ExtensionAppFrame key={document.url} document={document}/>:null;
              }
              createRoot(document.getElementById('root')).render(<Fixture/>);
              const start=()=>window.reloadExample?window.reloadExample():setTimeout(start,10);start();
            });
          `,
        },
        outfile: path.join(host, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        define: { 'import.meta.env.MODE': '"test"' },
        loader: RENDERER_ASSET_LOADERS,
        plugins: [rendererFixtureAssets],
      })
      await fs.writeFile(
        path.join(host, 'index.html'),
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>body{--accent:#123456;--text-primary:#222;margin:0}iframe{width:100%;height:500px}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
      )
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `
            import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import{app,BrowserWindow,protocol,ipcMain}from'electron';
            import{getExtensionManager}from ${modulePath('electron/services/extensions/extension-manager-instance.ts')};
            import{registerExtensionsHandlers}from ${modulePath('electron/ipc/extensions/extensions-handler.ts')};
            import{createHostPinnedAppLocation}from ${hostLocationModule};
            const directory=${JSON.stringify(directory)},host=${JSON.stringify(host)};app.setPath('userData',path.join(directory,'user-data'));
            protocol.registerSchemesAsPrivileged([{scheme:'hbs-extension',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
            const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const until=async(fn,label)=>{for(let n=0;n<100;n++){if(await fn())return;await sleep(50)}throw new Error(label)};
            app.whenReady().then(async()=>{try{
              const manager=getExtensionManager(), source=path.join(directory,'example');
              await fs.cp(${modulePath('examples/extensions/page-only')},source,{recursive:true});
              const manifestFile=path.join(source,'plugin.json'), manifest=JSON.parse(await fs.readFile(manifestFile,'utf8'));
              manifest.extensions['com.hongbaoshu'].contributes.apps[0].closeHandshake=true;
              await fs.writeFile(manifestFile,JSON.stringify(manifest));
              await fs.appendFile(path.join(source,'ui/page.js'),${JSON.stringify(`
                window.addEventListener('message', async event => {
                  if (event.source !== parent || event.data?.channel !== 'hbs:app-closing') return
                  const { requestId } = event.data
                  try {
                    await request('state:set', { state: { ...state, flushed: true } })
                    parent.postMessage({ channel: 'hbs:app-close-result', requestId, settled: true }, '*')
                  } catch { parent.postMessage({ channel: 'hbs:app-close-result', requestId, settled: false }, '*') }
                })
              `)});
              await fs.writeFile(path.join(source,'ui','processor.js'),'registerProcessor("fixture",class extends AudioWorkletProcessor { process(){return false} })');
              const installed=await manager.installDirectory(source);
              ipcMain.handle('fixture:bootstrap',()=>installed.id);
              const entry=path.join(host,'index.html');
              const win=new BrowserWindow({show:false,width:800,height:600,webPreferences:{backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(host,'preload.cjs')}});
              registerExtensionsHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));
              let headers;
              win.webContents.session.webRequest.onCompleted(details=>{if(details.resourceType==='mainFrame')headers=details.responseHeaders||{}});
              await win.loadFile(entry);const ui=code=>win.webContents.executeJavaScript(code);
              assert.equal(await ui('crossOriginIsolated'),false);
              assert.ok(headers);assert.ok(!Object.keys(headers).some(k=>/^cross-origin-(?:opener|embedder)-policy$/i.test(k)));
              const frames=()=>win.webContents.mainFrame.frames.filter(frame=>frame.url.startsWith('hbs-extension:'));
              await until(async()=>frames().length===1&&await frames()[0].executeJavaScript('document.getElementById("status")?.textContent==="已连接"'),'Author page not connected');
              let frame=frames()[0];
              assert.equal(await frame.executeJavaScript(${JSON.stringify(`(async()=>{
                await WebAssembly.compile(Uint8Array.of(0,97,115,109,1,0,0,0))
                const url=URL.createObjectURL(new Blob(['postMessage(42)'],{type:'text/javascript'})), worker=new Worker(url)
                try { await new Promise((resolve,reject)=>{worker.onmessage=e=>e.data===42?resolve():reject();worker.onerror=reject}) }
                finally { worker.terminate(); URL.revokeObjectURL(url) }
                const context=new OfflineAudioContext(1,128,44100)
                await context.audioWorklet.addModule(new URL('processor.js',document.baseURI))
                const node=new AudioWorkletNode(context,'fixture');node.connect(context.destination);await context.startRendering();return true
              })()`)}),true);
              assert.deepEqual(await frame.executeJavaScript('({origin:window.origin,preload:typeof window.workbench,theme:getComputedStyle(document.documentElement).getPropertyValue("--accent"),parentReadable:(()=>{try{return Boolean(parent.document.body)}catch{return false}})()})'),{origin:'null',preload:'undefined',theme:'#123456',parentReadable:false});
              await frame.executeJavaScript('document.getElementById("increment").click()');
              await until(async()=>(await manager.readAppState(installed.id,'page')).state.count===1,'Public state request did not save');
              assert.equal(await frame.executeJavaScript('document.getElementById("count").value'),'1');
              await fs.writeFile(path.join(directory,'stage'),'reloading');
              const firstUrl=frame.url;
              await ui('window.reloadExample()');
              await until(async()=>frames().length===1&&frames()[0].url!==firstUrl&&await frames()[0].executeJavaScript('document.getElementById("count")?.value==="1"'),'Reload did not retain data');
              frame=frames()[0];
              await fs.writeFile(path.join(directory,'stage'),'disabling');
              assert.equal((await ui('window.toggleExample(false)')).ok,true);
              await fs.writeFile(path.join(directory,'stage'),'disabled');
              await frame.executeJavaScript('document.getElementById("increment").click()');
              await fs.writeFile(path.join(directory,'stage'),'checking retired frame');
              await until(async()=>await frame.executeJavaScript('document.getElementById("status").textContent!=="已连接"'),'Old frame request was not rejected');
              await fs.writeFile(path.join(directory,'stage'),'re-enabling');
              assert.equal((await ui('window.toggleExample(true)')).ok,true);
              await fs.writeFile(path.join(directory,'stage'),'re-enabled');
              assert.equal((await manager.readAppState(installed.id,'page')).state.flushed,true);
              const disabledUrl=frame.url;
              await ui('window.reloadExample()');
              await fs.writeFile(path.join(directory,'stage'),'verifying reloaded frame');
              await until(async()=>frames().length===1&&frames()[0].url!==disabledUrl&&await frames()[0].executeJavaScript('document.getElementById("count")?.value==="1"'),'Re-enable lost state or admitted disabled call');
              await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:true}));win.destroy();app.exit(0);
            }catch(error){await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:false,error:String(error),stack:error.stack}));app.exit(1)}});
          `,
        },
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core', 'xlsx', 'mammoth', 'fflate', 'fast-xml-parser'],
        loader: { '.py': 'text' },
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronChild(path.join(host, 'main.cjs'), [], { timeout: 45_000, maxBuffer: 1024 * 1024 })
      const report = JSON.parse(
        await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch(async () => {
          throw new Error(
            'Author page fixture stopped at ' + (await fs.readFile(path.join(directory, 'stage'), 'utf8').catch(() => 'startup')),
            { cause: failure },
          )
        }),
      )
      expect(report, JSON.stringify(report)).toEqual({ ok: true })
    } finally {
      await removeArtifactDir(directory)
    }
  }, 60_000)

  it('runs an installed app in a real opaque Electron frame with local resources, durable state and scoped navigation', async () => {
    const artifacts = path.join(artifactParent, `extension-browser-${randomUUID()}`)
    const hostDirectory = path.join(artifacts, 'host')
    const source = path.join(artifacts, 'independent-package')
    const userData = path.join(artifacts, 'user-data')
    const reportPath = path.join(artifacts, 'report.json')
    await fs.mkdir(hostDirectory, { recursive: true })
    await fs.mkdir(userData, { recursive: true })
    await fs.cp(path.join(project, 'examples/extensions/hello-workbench'), source, { recursive: true })
    const fixtureManifest = path.join(source, '.hbs/extension.json')
    const manifest = JSON.parse(await fs.readFile(fixtureManifest, 'utf8'))
    manifest.contributes.hooks = [{ id: 'version', name: 'Git version', event: 'SessionStart', type: 'command', command: 'git --version' }]
    await fs.writeFile(fixtureManifest, JSON.stringify(manifest))
    await fs.writeFile(path.join(source, 'app/next.html'), '<!doctype html><html><body><p id="next">Package navigation works</p></body></html>')
    try {
      await build({
        stdin: {
          contents: `import { contextBridge, ipcRenderer } from 'electron';
            import { EXTENSION_CHANNELS as C } from ${modulePath('shared/extensions/extensionContracts.ts')};
            contextBridge.exposeInMainWorld('workbench', {
              extensionsList: () => ipcRenderer.invoke(C.list),
              extensionsReadAppDocument: (input) => ipcRenderer.invoke(C.readAppDocument, input),
              extensionsReadAppState: (input) => ipcRenderer.invoke(C.readAppState, input),
              extensionsWriteAppState: (input) => ipcRenderer.invoke(C.writeAppState, input),
              extensionsSetEnabled: (input) => ipcRenderer.invoke(C.setEnabled, input),
              extensionsSetHookTrust: (input) => ipcRenderer.invoke(C.setHookTrust, input),
              onExtensionsPopoverSafeMode: cb => { const handler=(_event,url)=>cb(url); ipcRenderer.on(C.popoverSafeMode,handler); return ()=>ipcRenderer.removeListener(C.popoverSafeMode,handler); },
            });`,
          resolveDir: project,
          loader: 'ts',
        },
        outfile: path.join(hostDirectory, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
      })
      await build({
        stdin: {
          contents: `import React from 'react'; import { createRoot } from 'react-dom/client';
            import { ExtensionAppFrame } from ${modulePath('src/features/extensions/ExtensionAppView.tsx')};
            import { PluginHooksPanel } from ${modulePath('src/frontends/default/plugins/PluginHooksPanel.tsx')};
            import { WorkbenchCommandsProvider, useWorkbenchCommand } from ${modulePath('src/features/commands/workbenchCommands.tsx')};
            const root = createRoot(document.getElementById('root'));
            const hooksRoot = createRoot(document.body.appendChild(document.createElement('section')));
            const showHooks = extension => hooksRoot.render(<PluginHooksPanel extension={extension} setTrust={async input => {
              const result = await window.workbench.extensionsSetHookTrust(input);
              if (!result.ok) throw new Error(result.error.message);
              showHooks(result.value);
            }} />);
            let documentValue; let generation = 0;
            window.safeModeHits = 0;
            window.nativeSafeModeUrls = [];
            window.workbench.onExtensionsPopoverSafeMode(url => window.nativeSafeModeUrls.push(url));
            function PopoverProbe({app}) {
              useWorkbenchCommand('appearance.css-safe-mode',()=>{window.safeModeHits++});
              const dialog=React.useRef(null);
              React.useLayoutEffect(()=>{dialog.current.showModal()},[]);
              return <dialog ref={dialog}><ExtensionAppFrame document={app} popover /></dialog>;
            }
            window.startExtension = async (shortcut) => {
              if (shortcut) localStorage.setItem('hongbaoshu.frontend.shortcuts.v1', JSON.stringify({ 'appearance.css-safe-mode': shortcut }));
              const inventory = await window.workbench.extensionsList();
              if (!inventory.ok) throw new Error(JSON.stringify(inventory));
              window.extensionId = inventory.value.extensions[0].id;
              showHooks(inventory.value.extensions[0]);
              const result = await window.workbench.extensionsReadAppDocument({extensionId: window.extensionId, appId: 'notebook', ...(shortcut ? {instanceId:'popover-test',popoverSafeModeShortcut:shortcut} : {})});
              if (!result.ok) throw new Error(JSON.stringify(result));
              documentValue = result.value;
              root.render(shortcut ? <WorkbenchCommandsProvider><PopoverProbe app={documentValue}/></WorkbenchCommandsProvider> : React.createElement(ExtensionAppFrame, { key: ++generation, document: documentValue }));
              return { extensionId: window.extensionId, documentUrl: documentValue.url };
            };
            window.remountExtension = () => root.render(React.createElement(ExtensionAppFrame, { key: ++generation, document: documentValue }));`,
          resolveDir: project,
          loader: 'tsx',
        },
        outfile: path.join(hostDirectory, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        define: { 'import.meta.env.MODE': '"test"' },
        loader: { '.css': 'empty', ...RENDERER_ASSET_LOADERS },
        plugins: [rendererFixtureAssets],
      })
      await fs.writeFile(
        path.join(hostDirectory, 'index.html'),
        '<!doctype html><html><body><div id="root"></div><script src="renderer.js"></script></body></html>',
      )
      const runner = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import path from 'node:path';
        import http from 'node:http';
        import { app, BrowserWindow, protocol } from 'electron';
        import { ExtensionManager } from ${modulePath('electron/services/extensions/extension-manager.ts')};
        import { registerExtensionsHandlers } from ${modulePath('electron/ipc/extensions/extensions-handler.ts')};
        import { createHostPinnedAppLocation } from ${hostLocationModule};
        const userData = ${JSON.stringify(userData)};
        const report = ${JSON.stringify(reportPath)};
        const hostDirectory = ${JSON.stringify(hostDirectory)};
        app.setPath('userData', userData);
        protocol.registerSchemesAsPrivileged([{scheme:'hbs-extension',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
        const sleep = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));
        const until = async (check, label) => { const deadline=Date.now()+6000; while(Date.now()<deadline) { try { const result=await Promise.race([check(),sleep(250).then(()=>false)]); if(result) return result; } catch {} await sleep(50); } throw new Error(label); };
        let win; let server; let stage='starting'; const hits=[]; const navigationBlocks=[]; const messages=[];
        const timeout = setTimeout(() => { fs.writeFile(report, JSON.stringify({error:'Browser smoke timed out',stage,messages,frames:win?.webContents.mainFrame.frames.map(frame=>frame.url)})).finally(() => app.exit(1)); }, 25000);
        app.whenReady().then(async () => {
          stage='install';
          const storage = new ExtensionManager(path.join(userData,'extensions'));
          const installed = await storage.installDirectory(${JSON.stringify(source)});
          stage='server';
          server = http.createServer((request,response) => { hits.push(request.url); response.end('<html><body>Ordinary browser page</body></html>'); });
          await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
          const networkUrl = 'http://127.0.0.1:' + server.address().port + '/';
          const entry = path.join(hostDirectory,'index.html');
          stage='window';
          win = new BrowserWindow({show:false,width:1000,height:800,webPreferences:{preload:path.join(hostDirectory,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
          win.webContents.on('console-message', event => messages.push(event.message));
          win.webContents.on('did-fail-load', (_event,code,message,url) => messages.push({code,message,url}));
          registerExtensionsHandlers(() => win, createHostPinnedAppLocation({packagedEntryPath:entry}));
          stage='load-parent';
          await win.loadFile(entry);
          stage='start-app';
          const identity = await win.webContents.executeJavaScript('window.startExtension()');
          stage='app-handshake';
          const currentFrame = () => win.webContents.mainFrame.frames.find(frame => frame.url.startsWith('hbs-extension://'));
          await until(async () => { const frame=currentFrame(); return frame && await frame.executeJavaScript("Boolean(document.getElementById('note') && !document.getElementById('note').disabled)"); }, 'App did not complete the real state bridge handshake');
          const before = await currentFrame().executeJavaScript("(() => { let parentReadable=false; try { void parent.document.body; parentReadable=true; } catch {} return {origin:window.origin,parentReadable,hasPreload:typeof window.workbench !== 'undefined',styles:document.styleSheets.length,image:document.querySelector('img').naturalWidth,note:document.getElementById('note').value}; })()");
          assert.equal(before.origin,'null'); assert.equal(before.parentReadable,false); assert.equal(before.hasPreload,false); assert.ok(before.styles>0); assert.ok(before.image>0);
          stage='hook-trust-boundary';
          const grant = { extensionId: installed.id, hookId: 'version', generation: installed.generation,
            trusted: true, commandDigest: installed.hookTrust.version.commandDigest };
          const trusted = async () => (await storage.list()).extensions[0].hookTrust.version.trusted;
          assert.equal(await trusted(),false);
          await currentFrame().executeJavaScript("new Promise(resolve => { const done = e => { if (e.source === parent && e.data?.requestId === 'trust-barrier') { window.removeEventListener('message', done); resolve(e.data.result.ok); } }; window.addEventListener('message', done); parent.postMessage({channel:'hbs:app',requestId:'trust-attempt',type:'extensions:set-hook-trust',..."+JSON.stringify(grant)+"},'*'); parent.postMessage({channel:'hbs:app',requestId:'trust-barrier',type:'state:get'},'*'); })");
          assert.equal(await trusted(),false);
          for (const expected of [true, false]) {
            await win.webContents.executeJavaScript("document.querySelector('button[role=switch]').click()");
            await until(async () => (await trusted()) === expected &&
              await win.webContents.executeJavaScript("document.querySelector('button[role=switch]').getAttribute('aria-checked')") === String(expected), 'Hook trust switch did not persist');
          }
          stage='save';
          await currentFrame().executeJavaScript("document.getElementById('note').value='persisted by real isolated app'; document.getElementById('note').dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('save').click();");
          await until(() => currentFrame().executeJavaScript("document.getElementById('status').textContent === '已保存'"), 'App did not save');
          assert.equal((await storage.readAppState(installed.id,'notebook')).state.note,'persisted by real isolated app');
          const previousFrameId = currentFrame().frameTreeNodeId;
          await win.webContents.executeJavaScript('window.remountExtension()');
          stage='remount';
          await until(async () => { const frame=currentFrame(); return frame && frame.frameTreeNodeId !== previousFrameId && await frame.executeJavaScript("document.getElementById('note')?.value === 'persisted by real isolated app'"); }, 'App did not restore saved data after remount');
          stage='fetch-network';
          assert.equal(await currentFrame().executeJavaScript('fetch(' + JSON.stringify(networkUrl+'fetch') + ').then(() => false, () => true)'),true);
          stage='escape-navigation';
          win.webContents.on('will-frame-navigate', event => { messages.push({navigation:event.url,source:event.frame?.url,initiator:event.initiator?.url,blocked:event.defaultPrevented}); if (event.defaultPrevented) navigationBlocks.push(event.url); });
          const originalUrl = currentFrame().url;
          for (const target of [networkUrl+'escape','data:text/html,escape','file:///not-authorized']) {
            await currentFrame().executeJavaScript('window.name="renamed-by-app"; window.location.href=' + JSON.stringify(target)).catch(() => {});
            await sleep(80);
            assert.equal(currentFrame()?.url,originalUrl,'Extension frame escaped to '+target);
          }
          assert.equal(hits.length,0); assert.ok(navigationBlocks.includes(networkUrl+'escape')); assert.ok(navigationBlocks.includes('data:text/html,escape'));
          stage='ordinary-navigation';
          await win.webContents.executeJavaScript('(() => { const frame=document.createElement("iframe"); frame.id="ordinary"; frame.src=' + JSON.stringify(networkUrl+'ordinary') + '; document.body.append(frame); })()');
          await until(() => hits.includes('/ordinary'), 'The extension guard blocked an unrelated browser frame');
          stage='local-navigation';
          await currentFrame().executeJavaScript("window.location.href = new URL('next.html',document.baseURI).href").catch(() => {});
          await until(async () => { const frame=currentFrame(); return frame && await frame.executeJavaScript("Boolean(document.getElementById('next'))"); }, 'Same-package navigation failed');
          const stateTarget = {extensionId:identity.extensionId,appId:'notebook',documentUrl:identity.documentUrl};
          assert.equal((await win.webContents.executeJavaScript('window.workbench.extensionsReadAppState('+JSON.stringify(stateTarget)+')')).ok,true);
          stage='blank-navigation';
          const localFrameId = currentFrame().frameTreeNodeId;
          await currentFrame().executeJavaScript("window.location.href='about:blank'").catch(() => {});
          await until(() => win.webContents.mainFrame.frames.some(frame=>frame.frameTreeNodeId===localFrameId && frame.url==='about:blank'), 'Internal blank navigation did not complete');
          assert.equal((await win.webContents.executeJavaScript('window.workbench.extensionsReadAppState('+JSON.stringify(stateTarget)+')')).ok,false);
          const blankFrame = win.webContents.mainFrame.frames.find(frame=>frame.frameTreeNodeId===localFrameId);
          await blankFrame.executeJavaScript('window.location.href='+JSON.stringify(networkUrl+'blank-escape')).catch(() => {});
          await sleep(80);
          assert.equal(win.webContents.mainFrame.frames.find(frame=>frame.frameTreeNodeId===localFrameId)?.url,'about:blank');
          await win.webContents.executeJavaScript('window.remountExtension()');
          await until(async () => { const frame=currentFrame(); return frame && await frame.executeJavaScript("document.getElementById('note')?.value === 'persisted by real isolated app'"); }, 'App could not be reopened after its internal blank navigation');
          stage='popover-keyboard';
          const popover=await win.webContents.executeJavaScript("window.startExtension('Ctrl+Alt+Shift+K')");
          await until(async()=>currentFrame()?.url===popover.documentUrl && await currentFrame().executeJavaScript("Boolean(document.getElementById('note') && !document.getElementById('note').disabled)"),'Popover frame not ready');
          await win.webContents.executeJavaScript("document.querySelector('iframe').focus()");
          await currentFrame().executeJavaScript("document.getElementById('note').focus(); document.getElementById('note').dispatchEvent(new KeyboardEvent('keydown',{key:'K',ctrlKey:true,altKey:true,shiftKey:true,bubbles:true})); parent.postMessage({channel:'hbs:app',requestId:'spoof',type:'workbench:shortcut',command:'appearance.css-safe-mode'},'*')");
          assert.equal(win.webContents.focusedFrame?.url,popover.documentUrl);
          const press=key=>{for(const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({type,keyCode:key,modifiers:['control','alt','shift']})};
          press('S');
          await sleep(60);
          assert.equal(await win.webContents.executeJavaScript('window.safeModeHits'),0);
          assert.deepEqual(await win.webContents.executeJavaScript('window.nativeSafeModeUrls'),[]);
          press('K');
          await until(()=>win.webContents.executeJavaScript('window.safeModeHits===1'),'Host shortcut did not reach the focused popover');
          assert.deepEqual(await win.webContents.executeJavaScript('window.nativeSafeModeUrls'),[popover.documentUrl]);
          const afterLocalNavigation = currentFrame().url;
          stage='disable';
          await win.webContents.executeJavaScript('window.workbench.extensionsSetEnabled({extensionId:window.extensionId,enabled:false})');
          await currentFrame().executeJavaScript('window.location.href='+JSON.stringify(networkUrl+'disabled-escape')).catch(() => {});
          await sleep(80);
          assert.equal(currentFrame()?.url,afterLocalNavigation);
          assert.equal(hits.filter(hit => hit !== '/ordinary').length,0);
          await fs.writeFile(report,JSON.stringify({ok:true,identity,before,stored:(await new ExtensionManager(path.join(userData,'extensions')).list()).extensions[0].enabled,navigationBlocks,ordinaryRequests:hits}));
        }).then(() => { clearTimeout(timeout); win?.destroy(); server?.close(); app.exit(0); }).catch(async error => { clearTimeout(timeout); await fs.writeFile(report,JSON.stringify({error:String(error),stack:error.stack,stage,messages,frames:win?.webContents.mainFrame.frames.map(frame=>frame.url)})); win?.destroy(); server?.close(); app.exit(1); });
      `
      await build({
        stdin: { contents: runner, resolveDir: project, loader: 'ts' },
        outfile: path.join(hostDirectory, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core'],
        plugins: [fixtureRawSources],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      const failure = await runElectronChild(path.join(hostDirectory, 'main.cjs'), [], { cwd: hostDirectory, timeout: 35_000 })
      const result = JSON.parse(await fs.readFile(reportPath, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({
        ok: true,
        before: { origin: 'null', parentReadable: false, hasPreload: false },
        stored: false,
      })
    } finally {
      await removeArtifactDir(artifacts)
    }
  }, 60_000)

  it('renders installed browser activity in an opaque frame, with screenshots and truthful ended/unknown states', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'browser-plugin-ui-'))
    try {
      await build({
        stdin: {
          resolveDir: project,
          loader: 'tsx',
          contents: `
            import React from 'react'; import {createRoot} from 'react-dom/client';
            import {ExtensionAppFrame} from ${modulePath('src/features/extensions/ExtensionAppView.tsx')};
            const root=createRoot(document.getElementById('root')); window.show=(document,context)=>root.render(<ExtensionAppFrame document={document} context={context}/>);
          `,
        },
        outfile: path.join(directory, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        define: { 'import.meta.env.MODE': '"test"' },
        loader: { '.css': 'empty', ...RENDERER_ASSET_LOADERS },
        plugins: [rendererFixtureAssets],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await fs.writeFile(
        path.join(directory, 'index.html'),
        '<!doctype html><html><head><meta charset="UTF-8"><style>html,body,#root{margin:0;height:100%}#root{display:flex}iframe{border:0;flex:1;width:100%}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
      )
      const runner = path.join(directory, 'main.cjs')
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `
            import assert from 'node:assert/strict'; import fs from 'node:fs/promises'; import path from 'node:path'; import {app,BrowserWindow,protocol} from 'electron';
            import {ExtensionManager} from ${modulePath('electron/services/extensions/extension-manager.ts')};
            const directory=${JSON.stringify(directory)}; app.setPath('userData',path.join(directory,'user-data'));
            protocol.registerSchemesAsPrivileged([{scheme:'hbs-extension',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
            let win, page; const timeout=setTimeout(()=>app.exit(2),25000); const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            async function until(fn){for(let n=0;n<100;n++){try{if(await fn())return}catch{}await sleep(50)}throw new Error('Activity frame did not render')}
            async function capturePng(target){let last;for(let n=0;n<20;n++){try{return (await target.webContents.capturePage()).toPNG()}catch(e){last=e;await sleep(50)}}throw last}
            app.whenReady().then(async()=>{
              const owner=new ExtensionManager(path.join(directory,'extensions'));const installed=await owner.installDirectory(${modulePath('build/plugins/browser-control')});
              protocol.handle('hbs-extension',request=>owner.readResource(request));const document=await owner.readAppDocument(installed.id,'activity');
              page=new BrowserWindow({show:false,width:960,height:600,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
              await page.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<body style="font:20px system-ui;padding:60px;background:#f4f7fb"><h1>Browser test page</h1><label>Name <input value="Embedded"></label><p style="color:#23704e">Saved Embedded</p><button>Save</button></body>'));
              let screenshotDataUrl='';await until(async()=>{const image=await page.webContents.capturePage();if(new Set(image.getBitmap()).size<=16)return false;screenshotDataUrl=image.toDataURL();return true});
              win=new BrowserWindow({show:false,width:520,height:780,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});await win.loadFile(path.join(directory,'index.html'));
              const context={locale:'zh-CN',theme:{},session:{sessionId:'test',engine:'headless',connected:false,tabs:[{id:'0',title:'Browser test page',url:'http://127.0.0.1/test',active:true}],screenshotDataUrl,screenshotAt:1789810000000,activity:{action:'browser_click',status:'unknown',startedAt:1}}};
              await win.webContents.executeJavaScript('window.show('+JSON.stringify(document)+','+JSON.stringify(context)+')');
              const frame=()=>win.webContents.mainFrame.frames.find(frame=>frame.url.startsWith('hbs-extension:'));
              await until(async()=>frame()&&await frame().executeJavaScript('document.body?.textContent.includes("结果待确认") && document.querySelector("img")?.naturalWidth > 0'));
              const evidence=await frame().executeJavaScript('({origin:window.origin,hasPreload:typeof window.workbench !== "undefined",text:document.body.textContent})');
              assert.equal(evidence.origin,'null');assert.equal(evidence.hasPreload,false);assert.match(evidence.text,/会话已结束/);assert.match(evidence.text,/最近观测到的标签页/);
              await frame().executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await sleep(75);
              await fs.writeFile(path.join(directory,'activity-light.png'),await capturePng(win));
              context.theme={'--surface-1':'#202327','--text-primary':'#ececec','--text-secondary':'#a9b0b8','--border-subtle':'#40454c','--danger':'#ff9090'};
              await win.webContents.executeJavaScript('window.show('+JSON.stringify(document)+','+JSON.stringify(context)+')');await sleep(100);
              await fs.writeFile(path.join(directory,'activity-dark.png'),await capturePng(win));
              context.session.activity.status='completed';context.session.connected=true;await win.webContents.executeJavaScript('window.show('+JSON.stringify(document)+','+JSON.stringify(context)+')');
              await until(async()=>await frame().executeJavaScript('document.body?.textContent.includes("已完成") && !document.body?.textContent.includes("结果待确认")'));
              await owner.setEnabled(installed.id,false);assert.equal((await owner.readResource(new Request(document.url))).status,404);
              await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:true}));clearTimeout(timeout);win.destroy();page.destroy();app.exit(0);
            }).catch(async(error)=>{await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:false,error:String(error),stack:error.stack}));app.exit(1)});
          `,
        },
        outfile: runner,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core', 'xlsx', 'mammoth', 'fflate', 'fast-xml-parser'],
        loader: { '.py': 'text' },
        plugins: [fixtureRawSources],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      const error = await runElectronChild(runner, [], { timeout: 30_000 })
      const report = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch(() => { throw error }))
      expect(report, JSON.stringify(report)).toMatchObject({ ok: true })
    } finally {
      if (process.env.HBS_BROWSER_TEST_KEEP_ARTIFACTS === '1') console.info(`Browser plugin visual artifacts: ${directory}`)
      else await removeArtifactDir(directory)
    }
  }, 45_000)

  it('runs an ordinary context plugin through real Electron IPC, isolated frames and workbench placements', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'context-workbench-'))
    const hostDirectory = path.join(directory, 'host')
    await fs.mkdir(hostDirectory, { recursive: true })
    try {
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `
            import {contextBridge,ipcRenderer} from 'electron';
            import {EXTENSION_CHANNELS as E} from ${modulePath('shared/extensions/extensionContracts.ts')};
            import {CONTEXT_POLICY_CHANNELS as C} from ${modulePath('shared/chat/conversationContextPolicy.ts')};
            const listen=(channel,listener)=>{const callback=(_event,value)=>listener(value);ipcRenderer.on(channel,callback);return()=>ipcRenderer.removeListener(channel,callback)};
            contextBridge.exposeInMainWorld('workbench',{
              fixtureBootstrap:()=>ipcRenderer.invoke('fixture:bootstrap'),
              extensionsList:()=>ipcRenderer.invoke(E.list),extensionsReadAppDocument:input=>ipcRenderer.invoke(E.readAppDocument,input),extensionsCloseAppDocument:input=>ipcRenderer.invoke(E.closeAppDocument,input),
              extensionsReadAppState:input=>ipcRenderer.invoke(E.readAppState,input),extensionsWriteAppState:input=>ipcRenderer.invoke(E.writeAppState,input),
              extensionsReadContextPolicy:input=>ipcRenderer.invoke(E.readContextPolicy,input),extensionsUpdateContextPolicy:input=>ipcRenderer.invoke(E.updateContextPolicy,input),
              extensionsSetEnabled:input=>ipcRenderer.invoke(E.setEnabled,input),onExtensionsChanged:listener=>listen(E.changed,listener),
              readConversationContextPolicy:input=>ipcRenderer.invoke(C.read,input),bindConversationContextPolicy:input=>ipcRenderer.invoke(C.bind,input),updateConversationContextPolicy:input=>ipcRenderer.invoke(C.update,input),
              releaseConversationContextPolicyBinding:input=>ipcRenderer.invoke(C.release,input),onConversationContextPolicyChanged:listener=>listen(C.changed,listener),
            });
          `,
        },
        outfile: path.join(hostDirectory, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
      })
      await build({
        stdin: {
          resolveDir: project,
          loader: 'tsx',
          contents: `
            import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{MemoryRouter}from'react-router-dom';
            import ${modulePath('src/frontends/default/shell/SidebarMotion.css')};
            import{HbsFrontendProvider}from'@hongbaoshu/frontend-api/experimental';
            import{initialState,useWorkbenchStore}from ${modulePath('src/store/index.ts')};
            import{createLegacyContextPolicyCapability}from ${modulePath('src/frontend-runtime/legacyContextPolicyCapability.ts')};
            import{ConversationContextPolicyControls}from ${modulePath('src/features/chat/context/ConversationContextPolicyControls.tsx')};
            import{ComposerTemplate}from ${modulePath('src/frontends/default/templates/ComposerTemplate.tsx')};
            import{ExtensionRegistryProvider}from ${modulePath('src/features/extensions/ExtensionRegistry.tsx')};
            import{ExtensionActions}from ${modulePath('src/features/extensions/ExtensionActions.tsx')};
            import{PrototypeUiProvider}from ${modulePath('src/frontends/default/shell/PrototypeUi.tsx')};
            import{WorkbenchFileActionsProvider}from ${modulePath('src/frontends/default/workbench/WorkbenchFileActions.tsx')};
            import{usePrototypeWorkbench}from ${modulePath('src/frontends/default/workbench/usePrototypeWorkbench.tsx')};
            const noop=()=>{},readable=value=>({getSnapshot:()=>value,subscribe:()=>noop});
            const tasks={tasks:[],outputStateByTaskKey:{},onToggleTask:noop,onLoadMore:noop,onCancel:noop,onRemove:noop,onClear:noop,confirmClear:async()=>false};
            window.workbench.fixtureBootstrap().then(data=>{
              const models=[{id:'api_fixture::model-a',name:'演示模型',modelId:'model-a',provider:'fixture',providerId:'fixture',channelName:'Fixture',channelType:'api',backendType:'native_agent',available:true}];
              useWorkbenchStore.setState({...initialState,currentSessionId:data.sessions[0].id,sessions:data.sessions,selectedBackendType:'native_agent',selectedModel:models[0].id,availableModels:models,connectionStatus:'connected'});
              const client={contractVersion:1,capabilities:{contextPolicyV1:createLegacyContextPolicyCapability(window.workbench)},
                sessions:{getSnapshot:()=>({activeSessionId:useWorkbenchStore.getState().currentSessionId,items:data.sessions}),subscribe:()=>noop},
                models:{getSnapshot:()=>({selectedModelId:models[0].id,items:models}),subscribe:()=>noop},workspaces:readable({activeWorkspaceId:null,items:[]}),conversation:readable({sessionId:null,items:[],activity:'idle'}),connection:readable({status:'connected'}),appWindow:readable({isMaximized:false,controlsAvailable:false})};
              function Fixture(){const [width,setWidth]=useState(260);const sid=useWorkbenchStore(state=>state.currentSessionId);const pane=usePrototypeWorkbench({sidebarWidth:width,setSidebarWidth:setWidth,onQuickOpen:noop,taskCenter:tasks});
                return <><div style={{display:'flex',height:'100%',minHeight:0}}><nav data-screen-label="功能轨" style={{width:46,paddingTop:20,background:'var(--surface-2)'}}><ExtensionActions placement="activity-bar"/></nav><section style={{flex:1,minWidth:0,display:'flex',flexDirection:'column',padding:20}}><h2>会话 {sid===data.sessions[0].id?'A':'B'}</h2><p>同一个业务接口，同时用于默认界面与可安装插件。</p><div style={{flex:1}}/><ComposerTemplate values={{value:'',onInput:noop,placeholder:'输入消息…',taOn:true,taH:'60px',taMinH:'60px',taMaxH:'100px',rightChips:[{aria:'模型',label:'演示模型',hasLabel:true,padX:'8px'}],notGenerating:true,sendDisabled:true}} slots={{ModelControls:<ConversationContextPolicyControls sessionId={sid} modelId={models[0].id}/>}}/></section>{pane.dock}{pane.expanded}</div>{pane.floating}</>}
              window.fixture={select:index=>useWorkbenchStore.setState({currentSessionId:index===null?null:data.sessions[index].id}),place:placement=>useWorkbenchStore.getState().setWorkbenchPanelPlacement(placement),panel:()=>useWorkbenchStore.getState().workbenchPanel};
              createRoot(document.getElementById('root')).render(<HbsFrontendProvider client={client}><MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider><ExtensionRegistryProvider><Fixture/></ExtensionRegistryProvider></WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter></HbsFrontendProvider>);
            });
          `,
        },
        outfile: path.join(hostDirectory, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        loader: RENDERER_ASSET_LOADERS,
        define: { 'import.meta.env': JSON.stringify({ MODE: 'production', DEV: false, PROD: true }), 'import.meta.hot': 'undefined' },
        plugins: [rendererFixtureAssets],
      })
      await fs.writeFile(
        path.join(hostDirectory, 'index.html'),
        `<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"><style>
        :root{--surface-1:#fff;--surface-2:#f6f4f0;--surface-3:#eee;--text-primary:#25221f;--text-secondary:#5f5b55;--text-tertiary:#8a8278;--text-faint:#aaa;--border-subtle:#e4ded6;--border-strong:#b3a99e;--hover:#eeeae4;--selected:#e9e3d9;--accent:#b6522c;--accent-hover:#974422;--accent-glow:#b6522c22;--danger:#b34030;--disabled:#d5cfc6;--font-ui:system-ui}
        html,body,#root{margin:0;height:100%;font:13px system-ui;color:var(--text-primary);background:var(--surface-1)}button,input,textarea{font:inherit}button{border:0}*{box-sizing:border-box}
        </style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>`,
      )
      const runner = path.join(hostDirectory, 'main.cjs')
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: String.raw`
            import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import{app,BrowserWindow,protocol,ipcMain}from'electron';
            import{getExtensionManager}from ${modulePath('electron/services/extensions/extension-manager-instance.ts')};
            import{registerExtensionsHandlers}from ${modulePath('electron/ipc/extensions/extensions-handler.ts')};
            import{registerConversationContextPolicyHandlers}from ${modulePath('electron/ipc/chat/context/conversation-context-policy-handler.ts')};
            import{createHostPinnedAppLocation}from ${hostLocationModule};
            import{createMainOwnedSession}from ${modulePath('electron/services/persistence/main-owned-session-service.ts')};
            import{getDb,getSessionMetadata,closeDatabase}from ${modulePath('electron/services/persistence/database/app-database.ts')};
            import{readConversationInputBudgetPolicy}from ${modulePath('shared/chat/conversationContextPolicy.ts')};
            import{EXTENSION_CHANNELS}from ${modulePath('shared/extensions/extensionContracts.ts')};
            const directory=${JSON.stringify(directory)},hostDirectory=${JSON.stringify(hostDirectory)};app.setPath('userData',path.join(directory,'user-data'));
            protocol.registerSchemesAsPrivileged([{scheme:'hbs-extension',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
            let win,stage='setup';const messages=[];const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
            const until=async(fn,label)=>{for(let n=0;n<120;n++){try{if(await fn())return}catch{}await sleep(40)}throw new Error(label)};
            const timeout=setTimeout(()=>{fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:false,stage,messages,error:'timeout'})).finally(()=>app.exit(2))},45000);
            app.whenReady().then(async()=>{
              const sessions=['A','B'].map(title=>createMainOwnedSession({title,provisional:false,initialMetadata:{preferredBackendType:'native_agent',preferredApiProvider:'fixture',preferredModelId:'api_fixture::model-a'}}));
              ipcMain.handle('fixture:bootstrap',()=>({sessions}));
              const entry=path.join(hostDirectory,'index.html');const location=createHostPinnedAppLocation({packagedEntryPath:entry});
              win=new BrowserWindow({show:false,width:1120,height:780,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(hostDirectory,'preload.cjs'),backgroundThrottling:false}});
              win.webContents.on('console-message',event=>messages.push(event.message));
              registerExtensionsHandlers(()=>win,location);registerConversationContextPolicyHandlers(()=>win,location);await win.loadFile(entry);
              const ui=code=>win.webContents.executeJavaScript(code);const budget=index=>readConversationInputBudgetPolicy(getSessionMetadata(sessions[index].id)).inputBudgetTokens;
              const paint=async()=>{await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await sleep(100)};
              stage='no-plugin';await until(()=>ui('Boolean(window.fixture&&document.querySelector(\'[data-screen-label="功能轨"]\'))'),'Composer did not mount');await paint();
              assert.equal((await getExtensionManager().list()).extensions.length,0);assert.equal(budget(0),null);
              assert.equal(await ui('document.querySelectorAll(".context-policy-control,.context-policy-controls").length'),0);
              await fs.writeFile(path.join(directory,'default-empty.png'),(await win.webContents.capturePage()).toPNG());
              const sessionCount=()=>getDb().prepare('SELECT COUNT(*) AS count FROM sessions').get().count;
              const beforeDraft=sessionCount();await ui('window.fixture.select(null)');await paint();
              assert.equal(await ui('document.querySelectorAll(".context-policy-control,.context-policy-controls").length'),0);assert.equal(sessionCount(),beforeDraft);
              await ui('window.fixture.select(0)');
              const installed=await getExtensionManager().installDirectory(${modulePath('examples/extensions/context-workbench')});
              win.webContents.send(EXTENSION_CHANNELS.changed,await getExtensionManager().list());
              stage='control';await until(()=>ui('Boolean(document.querySelector(\'[aria-label="上下文"]\'))'),'Contributed control missing');
              await ui('document.querySelector(\'[aria-label="上下文"]\').click()');await until(()=>ui('Boolean(document.querySelector(\'.context-policy-dialog input[type="checkbox"]\'))'),'Budget dialog missing');
              await ui('document.querySelector(\'.context-policy-dialog input[type="checkbox"]\').click();const input=document.querySelector(\'.context-policy-dialog input[type="number"]\');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"23000");input.dispatchEvent(new Event("input",{bubbles:true}));');
              await ui('document.querySelector(".context-policy-apply").click()');await until(()=>budget(0)===23000,'Control did not reach durable Host setting');
              await paint();await fs.writeFile(path.join(directory,'control.png'),(await win.webContents.capturePage()).toPNG());await ui('document.querySelector(\'.context-policy-dialog [aria-label="关闭"]\').click()');
              stage='workbench';await ui('document.querySelector(\'[aria-label="上下文工作台"]\').click()');
              const frames=()=>win.webContents.mainFrame.frames.filter(frame=>frame.url.startsWith('hbs-extension:'));
              await until(async()=>frames().length===1&&await frames()[0].executeJavaScript('document.getElementById("effective")?.textContent==="23,000"'),'Plugin frame did not receive its bound setting');
              const first=frames()[0];const origin=await first.executeJavaScript('({origin:window.origin,preload:typeof window.workbench,capacity:document.getElementById("capacity").textContent,parentAccessible:(()=>{try{return Boolean(parent.document.body)}catch{return false}})()})');
              assert.equal(origin.origin,'null');assert.equal(origin.preload,'undefined');assert.equal(origin.parentAccessible,false);assert.equal(origin.capacity,'未知');
              let externalForms=0;win.webContents.session.webRequest.onBeforeRequest({urls:['https://example.invalid/*']},(_details,callback)=>{externalForms++;callback({cancel:true})});
              const priorUrl=first.url;await first.executeJavaScript('const probe=document.createElement("form");probe.action="https://example.invalid/form-check";probe.method="post";document.body.append(probe);probe.submit();probe.remove()');await sleep(75);assert.equal(externalForms,0);assert.equal(first.url,priorUrl);
              await first.executeJavaScript('window.survivedPlacement="same-document";document.getElementById("budget").value="30000";document.getElementById("policy-form").requestSubmit()');
              await until(()=>budget(0)===30000,'Plugin update did not reach Host');assert.equal(budget(1),null);
              await until(()=>first.executeJavaScript('document.getElementById("status").textContent==="已保存，将从下一轮开始采用。"&&document.getElementById("budget").value==="30000"'),'Plugin did not acknowledge its saved budget');
              await first.executeJavaScript('document.getElementById("budget").value="41000";document.getElementById("budget").dispatchEvent(new Event("input",{bubbles:true}))');
              stage='placements';assert.equal(await ui('typeof document.body.moveBefore'),'function');
              for(const placement of ['floating','expanded','docked']){
                await ui('window.fixture.place('+JSON.stringify(placement)+')');
                await until(()=>ui('(()=>{const frame=document.querySelector("iframe");if(!frame||window.fixture.panel().placement!=='+JSON.stringify(placement)+')return false;const rect=frame.getBoundingClientRect();return rect.width>200&&rect.left>=-1&&rect.right<=innerWidth+1&&document.getAnimations().every(animation=>!(animation.effect?.target instanceof Element&&animation.effect.target.contains(frame))||animation.playState==="finished")})()'),'Placement did not settle: '+placement);
                assert.equal(await first.executeJavaScript('window.survivedPlacement'),'same-document');assert.equal(await first.executeJavaScript('document.getElementById("budget").value'),'41000');
              }
              await paint();
              const dockLayout=await ui('(()=>{const frame=document.querySelector("iframe");const parents=[];for(let node=frame;node;node=node.parentElement)parents.push({tag:node.tagName,cls:node.className,hidden:node.hidden,label:node.getAttribute("data-screen-label"),style:node.getAttribute("style"),closed:node.getAttribute("data-closed"),widthVariable:getComputedStyle(node).getPropertyValue("--hbs-dock-width"),rect:node.getBoundingClientRect().toJSON(),display:getComputedStyle(node).display});return {width:innerWidth,panel:window.fixture.panel(),parents}})()');
              assert.ok(dockLayout.parents[0].rect.width>200&&dockLayout.parents[0].rect.right<=dockLayout.width+1,JSON.stringify(dockLayout));
              await paint();await fs.writeFile(path.join(directory,'workbench.png'),(await win.webContents.capturePage()).toPNG());
              stage='two-contexts';await ui('window.fixture.select(1)');await ui('document.querySelector(\'[aria-label="上下文工作台"]\').click()');await until(()=>frames().length===2,'Second app instance missing');
              const second=frames().find(frame=>frame!==first);await until(()=>second.executeJavaScript('document.getElementById("scope")?.textContent.includes("B")'),'Second instance not bound to B');
              await second.executeJavaScript('document.getElementById("automatic").click();document.getElementById("budget").value="12000";document.getElementById("policy-form").requestSubmit()');
              await until(()=>budget(1)===12000,'Second instance did not write B');assert.equal(budget(0),30000);
              const attack=await first.executeJavaScript('(async()=>{const call=(type,change={})=>new Promise(resolve=>{const requestId=crypto.randomUUID();const listen=event=>{if(event.data?.requestId===requestId){window.removeEventListener("message",listen);resolve(event.data.result)}};window.addEventListener("message",listen);parent.postMessage({channel:"hbs:app",requestId,type,...change},"*")});const own=await call("context-policy:get");return await call("context-policy:update",{sessionId:'+JSON.stringify(sessions[1].id)+',expectedRevision:own.value.revision,inputBudgetTokens:31000})})()');
              assert.equal(attack.ok,true);assert.equal(attack.value.sessionId,sessions[0].id);assert.equal(budget(0),31000);assert.equal(budget(1),12000);
              win.setSize(760,780);await sleep(150);await paint();await fs.writeFile(path.join(directory,'narrow.png'),(await win.webContents.capturePage()).toPNG());
              const layout=await ui('Array.from(document.querySelectorAll("iframe")).map(frame=>({rect:frame.getBoundingClientRect().toJSON(),display:getComputedStyle(frame).display,visibility:getComputedStyle(frame).visibility}))');
              stage='disable';const disabled=await ui('window.workbench.extensionsSetEnabled({extensionId:'+JSON.stringify(installed.id)+',enabled:false})');assert.equal(disabled.ok,true);
              await until(()=>ui('document.querySelectorAll("iframe").length===0&&document.querySelector(\'.context-policy-control small\')?.textContent==="12,000"'),'Saved-budget recovery control missing after disable');
              assert.equal(budget(0),31000);assert.equal(budget(1),12000);assert.equal((await ui('window.fixture.panel()')).tabs.length,0);
              stage='reset-fallback';await ui('document.querySelector(\'[aria-label="上下文预算"]\').click()');
              await until(()=>ui('Boolean(document.querySelector(\'.context-policy-dialog input[type="checkbox"]\'))'),'Recovery dialog missing');
              await paint();await fs.writeFile(path.join(directory,'fallback.png'),(await win.webContents.capturePage()).toPNG());
              await ui('document.querySelector(\'.context-policy-dialog input[type="checkbox"]\').click()');await ui('document.querySelector(".context-policy-apply").click()');
              await until(()=>budget(1)===null,'Recovery control did not restore the default');await paint();
              assert.equal(await ui('Boolean(document.querySelector(".context-policy-dialog")&&document.querySelector(".context-policy-control"))'),true);
              await fs.writeFile(path.join(directory,'reset-open.png'),(await win.webContents.capturePage()).toPNG());
              await ui('document.querySelector(\'.context-policy-dialog [aria-label="关闭"]\').click()');
              await until(()=>ui('document.querySelectorAll(".context-policy-control,.context-policy-controls,.context-policy-dialog").length===0'),'Reset recovery control did not disappear after close');
              await ui('window.fixture.select(0)');await until(()=>ui('document.querySelector(\'.context-policy-control small\')?.textContent==="31,000"'),'Other session lost its recovery control');
              await ui('window.fixture.select(null)');await paint();assert.equal(await ui('document.querySelectorAll(".context-policy-control").length'),0);assert.equal(sessionCount(),beforeDraft);
              await ui('window.fixture.select(1)');await paint();assert.equal(await ui('document.querySelectorAll(".context-policy-control").length'),0);
              stage='reenable';assert.equal((await ui('window.workbench.extensionsSetEnabled({extensionId:'+JSON.stringify(installed.id)+',enabled:true})')).ok,true);
              await until(()=>ui('Boolean(document.querySelector(\'[aria-label="上下文"]\'))'),'Plugin control missing without explicit budget');
              assert.equal((await ui('window.workbench.extensionsSetEnabled({extensionId:'+JSON.stringify(installed.id)+',enabled:false})')).ok,true);
              await until(()=>ui('document.querySelectorAll(".context-policy-control,.context-policy-controls").length===0'),'Unconfigured fallback remained after disable');
              assert.equal(budget(0),31000);assert.equal(budget(1),null);
              await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:true,messages,layout}));clearTimeout(timeout);await closeDatabase();win.destroy();app.exit(0);
            }).catch(async error=>{clearTimeout(timeout);await fs.writeFile(path.join(directory,'report.json'),JSON.stringify({ok:false,stage,error:String(error),stack:error.stack,messages}));await closeDatabase();win?.destroy();app.exit(1)});
          `,
        },
        outfile: runner,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core'],
        plugins: [fixtureRawSources],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      const failure = await runElectronChild(runner, [], { cwd: hostDirectory, timeout: 50_000, maxBuffer: 1024 * 1024 })
      const report = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch(() => { throw failure }))
      expect(report, JSON.stringify(report)).toMatchObject({ ok: true })
      if (process.env.HBS_U1_VISUAL_REVIEW === '1') {
        process.stdout.write(`U1_VISUAL_READY ${directory}\n`)
        const deadline = Date.now() + 90_000
        while (Date.now() < deadline) {
          if (await fs.stat(path.join(directory, 'visual-reviewed')).then(() => true, () => false)) break
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
    } finally {
      await removeArtifactDir(directory)
    }
  }, 160_000)

  it('maps real BlockNote selections to the second identical source range, including inline formatting', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'documents-selection-'))
    try {
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `
            import { BlockNoteEditor } from '@blocknote/core';
            import { TextSelection } from '@tiptap/pm/state';
            import { blockSelection, blockSourceSelection } from './plugins/documents/src/sourceEditing';
            window.probe = async () => {
              const editor = BlockNoteEditor.create(); editor.mount(document.querySelector('#editor'));
              const results = [];
              for (const source of ['重复 重复\\n', '**重复** **重复**\\n', '重复\\n\\n重复\\n']) {
                editor.replaceBlocks(editor.document, await editor.tryParseMarkdownToBlocks(source));
                let seen = 0, selected = -1;
                editor.prosemirrorState.doc.descendants((node, pos) => {
                  if (!node.isText) return;
                  for (let at = node.text.indexOf('重复'); at >= 0; at = node.text.indexOf('重复', at + 2)) if (++seen === 2) selected = pos + at;
                });
                editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.setSelection(TextSelection.create(editor.prosemirrorState.doc, selected, selected + 2)));
                const before = editor.prosemirrorState.doc.toJSON();
                const anchor = await blockSelection(editor, source);
                const returned = anchor && await blockSourceSelection(editor, source, anchor);
                results.push({ anchor, expected: source.lastIndexOf('重复'), returned, expectedPosition: selected, unchanged: JSON.stringify(before) === JSON.stringify(editor.prosemirrorState.doc.toJSON()) });
              }
              editor.unmount(); return results;
            };
          `,
        },
        outfile: path.join(directory, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await fs.writeFile(path.join(directory, 'index.html'), '<meta charset="utf-8"><div id="editor"></div><script src="renderer.js"></script>')
      await fs.writeFile(
        path.join(directory, 'main.cjs'),
        `const {app,BrowserWindow}=require('electron'); const fs=require('node:fs');
        app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,webPreferences:{sandbox:true}});try{await win.loadFile(${JSON.stringify(path.join(directory, 'index.html'))});const result=await win.webContents.executeJavaScript('window.probe()');fs.writeFileSync(${JSON.stringify(path.join(directory, 'report.json'))},JSON.stringify(result));app.exit(0)}catch(e){console.error(e);app.exit(1)}})`,
      )
      const failure = await runElectronChild(path.join(directory, 'main.cjs'), [], { timeout: 30_000 })
      if (failure) throw failure
      const results = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8')) as Array<{
        anchor: { from: number; to: number; quote: string }
        expected: number
        returned: { from: number; to: number }
        expectedPosition: number
        unchanged: boolean
      }>
      expect(results).toHaveLength(3)
      for (const result of results) {
        expect(result).toMatchObject({
          anchor: { from: result.expected, to: result.expected + 2, quote: '重复' },
          returned: { from: result.expectedPosition, to: result.expectedPosition + 2 },
          unchanged: true,
        })
      }
    } finally {
      await removeArtifactDir(directory)
    }
  }, 60_000)

  it('installs the Documents candidate and exercises real isolated UI, IPC, Workspace and Harness workflows', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'documents-workbench-'))
    const host = path.join(directory, 'host')
    await fs.mkdir(host)
    try {
      await execute(
        process.execPath,
        [path.join(project, 'node_modules/typescript/bin/tsc'), '--project', path.join(project, 'packages/frontend-api/tsconfig.build.json')],
        { cwd: project, windowsHide: true },
      )
      const { buildDocumentsCandidate } = await import('../../../plugins/documents/build.mjs')
      const bundle = await buildDocumentsCandidate(path.join(directory, 'package'))
      const manifestFile = path.join(bundle, 'plugin.json')
      const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'))
      manifest.name = 'example.d1-notes'
      await fs.writeFile(manifestFile, JSON.stringify(manifest))
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `import ${modulePath('electron/preload.ts')};import{contextBridge,ipcRenderer}from'electron';contextBridge.exposeInMainWorld('d1Bootstrap',()=>ipcRenderer.invoke('d1:bootstrap'));`,
        },
        outfile: path.join(host, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await build({
        absWorkingDir: project,
        entryPoints: ['src/features/extensions/test-support/documents-workbench-renderer.fixture.tsx'],
        outfile: path.join(host, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        define: { 'import.meta.env.MODE': '"test"' },
        loader: RENDERER_ASSET_LOADERS,
        plugins: [rendererFixtureAssets],
      })
      await fs.writeFile(
        path.join(host, 'index.html'),
        `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"><style>
        :root{--surface-1:#fff;--surface-2:#f8f7f4;--surface-3:#eee;--text-primary:#25221f;--text-secondary:#68615b;--text-tertiary:#958b82;--text-faint:#aaa;--border-subtle:#e8e3dc;--border-strong:#b3a99e;--border:#e8e3dc;--hover:#eeeae4;--selected:#eeebe6;--accent:#b5522c;--accent-hover:#974422;--accent-glow:#b5522c22;--danger:#aa342b;--disabled:#d5cfc6;--font-ui:system-ui}
        :root[data-theme=dark]{--surface-1:#211f1d;--surface-2:#292622;--text-primary:#eee7dd;--text-secondary:#c1b7ac;--text-tertiary:#a19589;--border-subtle:#443e37;--selected:#38332e}
        :root[data-theme=paper]{--surface-1:#f5efe2;--surface-2:#ece3d1;--text-primary:#433829;--border-subtle:#dbcfb7}
        :root[data-theme=eink]{--surface-1:#fff;--surface-2:#f1f1f1;--text-primary:#000;--border-subtle:#999;--accent:#000}
        html,body,#root{margin:0;height:100%;font:13px system-ui;color:var(--text-primary);background:var(--surface-1)}*{box-sizing:border-box}button,input,textarea{font:inherit}button{border:0}
        </style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>`,
      )
      await build({
        absWorkingDir: project,
        entryPoints: ['electron/services/extensions/test-support/documents-workbench-main.fixture.ts'],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core'],
        loader: { '.py': 'text' },
        plugins: [fixtureRawSources],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      const failure = await runElectronChild(path.join(host, 'main.cjs'), [directory], {
        cwd: host,
        timeout: 100_000,
        maxBuffer: 2 * 1024 * 1024,
      })
      const report = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch(() => { throw failure }))
      expect(report, JSON.stringify(report)).toMatchObject({ ok: true })
      if (process.env.HBS_D1_VISUAL_REVIEW === '1') {
        process.stdout.write(`D1_VISUAL_READY ${directory}\n`)
        const deadline = Date.now() + 90_000
        while (Date.now() < deadline && !(await fs.stat(path.join(directory, 'visual-reviewed')).then(() => true, () => false))) {
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
    } finally {
      await removeArtifactDir(directory)
    }
  }, 240_000)

  it('installs renamed browser, terminal and Diff packages and runs their real isolated UI through Host domains', async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    const directory = await fs.mkdtemp(path.join(artifactParent, 'workbench-packages-'))
    const host = path.join(directory, 'host')
    await fs.mkdir(host)
    let passed = false
    try {
      const { buildBrowserPlugin } = await import('../../../plugins/browser/build.mjs')
      const { buildTerminalPlugin } = await import('../../../plugins/terminal/build.mjs')
      const { buildDiffPlugin } = await import('../../../plugins/diff/build.mjs')
      for (const [name, builder] of [['browser', buildBrowserPlugin], ['terminal', buildTerminalPlugin], ['diff', buildDiffPlugin]] as const) {
        const bundle = await builder(path.join(directory, name))
        const manifest = JSON.parse(await fs.readFile(path.join(bundle, 'plugin.json'), 'utf8'))
        manifest.name = `example.independent-${name}`
        await fs.writeFile(path.join(bundle, 'plugin.json'), JSON.stringify(manifest))
      }
      await build({
        stdin: {
          resolveDir: project,
          loader: 'ts',
          contents: `import ${modulePath('electron/preload.ts')};import{contextBridge,ipcRenderer}from'electron';contextBridge.exposeInMainWorld('pluginFixtureBootstrap',()=>ipcRenderer.invoke('plugin-fixture:bootstrap'));`,
        },
        outfile: path.join(host, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      await build({
        stdin: {
          resolveDir: project,
          loader: 'tsx',
          contents: `
            import React,{useRef,useState}from'react';import{createRoot}from'react-dom/client';
            import{ExtensionAppFrame}from ${modulePath('src/features/extensions/ExtensionAppView.tsx')};
            import{NativeSurfaceVisibilityProvider,useNativeSurfaceOverlay}from ${modulePath('src/features/workbench/nativeSurfaceVisibility.tsx')};
            import{ContextEstimateTemplate}from ${modulePath('src/frontends/default/templates/ContextEstimateTemplate.tsx')};
            import{PrototypeComposer}from ${modulePath('src/features/chat/composer/PrototypeComposer.tsx')};
            import{GoogleBillingConnection}from ${modulePath('src/features/agent/GoogleBillingConnection.tsx')};
            import{HbsFrontendProvider}from'@hongbaoshu/frontend-api/experimental';
            import ${modulePath('src/frontends/default/prototype.css')};
            import{useWorkbenchStore}from ${modulePath('src/store/index.ts')};
            import{useBrowserControlPresence}from ${modulePath('src/features/browser/useBrowserControlPresence.ts')};
            import{WorkbenchCommandsProvider,useWorkbenchCommand}from ${modulePath('src/features/commands/workbenchCommands.tsx')};
            function ChatOverlay({mode}){const root=useRef(null);useNativeSurfaceOverlay(Boolean(mode),()=>Array.from(root.current?.children||[]));
              return mode&&<div ref={root}><ContextEstimateTemplate values={{gitPopLeft:mode==='overlap'?'500px':'24px',chipBottom:'60px',popMaxH:'400px',ctxHead:'15.2k / 475k (3.2%)',ctxSegs:[{w:'3.2%',c:'var(--accent)'}],ctxQuota:[{name:'账户余额',v:'$0.00'}],ctxCmValue:'跟随会话模型'}}/></div>}
            window.pluginFixtureBootstrap().then(data=>{
              window.localStorage.setItem('hongbaoshu.frontend.shortcuts.v1',JSON.stringify({'quick-open.open':'Ctrl+Shift+P'}));
              const model={id:'fixture::model',name:'Fixture Model',source:{id:'fixture',name:'Fixture',kind:'api'}};
              const resource=snapshot=>({subscribe:()=>()=>{},getSnapshot:()=>snapshot});
              const client={contractVersion:1,capabilities:{},conversation:{...resource({sessionId:data.sessionId,activity:'idle',items:[]}),send:async()=>({ok:false}),stop:async()=>({ok:true})},models:{...resource({selectedModelId:model.id,items:[model]}),select:async()=>({ok:true})}};
              useWorkbenchStore.setState({currentSessionId:data.sessionId,currentWorkspace:data.workspace,workspaces:[data.workspace]});
              function Fixture(){useBrowserControlPresence();const[document,setDocument]=useState(null);const[presentation,setPresentation]=useState({visible:true,layoutKey:'initial',narrow:false});
                useWorkbenchCommand('quick-open.open',()=>{window.fixtureNavigationCount=(window.fixtureNavigationCount||0)+1});
                useWorkbenchCommand('composer.send',()=>{window.fixtureSendCount=(window.fixtureSendCount||0)+1});
                window.pluginFixture={open:async(name,extensionId=data.ids[name])=>{if(document)await window.workbench.extensionsCloseAppDocument({extensionId:document.extensionId,appId:document.appId,documentUrl:document.url});
                  const result=await window.workbench.extensionsReadAppDocument({extensionId,appId:name,instanceId:'fixture-'+name,workbenchTarget:{sessionId:data.sessionId,workspaceId:data.workspace.id}});if(!result.ok)throw Error(JSON.stringify(result));setDocument(result.value);return result.value;},
                  presentation:setPresentation,chatOverlay:mode=>setPresentation(current=>({...current,besideChat:true,chatOverlay:mode})),target:()=>document&&({extensionId:document.extensionId,appId:document.appId,documentUrl:document.url}),
                  stale:target=>window.workbench.extensionsWorkbenchRequest({...target,capability:target.appId==='browser'?'browserV1':target.appId==='diff'?'gitReviewV1':'terminalV1',request:{method:target.appId==='diff'?'read':'getState',input:{}}})};
                const composer=style=><HbsFrontendProvider client={client}><div data-fixture-composer style={style}><PrototypeComposer onCommand={()=>{}} onOpenPermissions={()=>{}} onOpenLedger={()=>{}} onOpenSource={()=>{}}/></div></HbsFrontendProvider>;
                const browser=document&&<ExtensionAppFrame key={document.url} document={document} context={presentation}/>;
                return <NativeSurfaceVisibilityProvider visible={presentation.visible}><ChatOverlay mode={presentation.chatOverlay}/>{presentation.scrollLayout?<div data-fixture-split style={{display:'flex',width:'100%',height:'100%',overflow:'hidden'}}><div data-surface="chat" style={{flex:1,minWidth:0,position:'relative'}}>{composer({position:'absolute',left:'50%',transform:'translateX(-50%)',bottom:24,width:390,maxWidth:'calc(100% - 32px)',zIndex:10})}</div><div style={{flex:'0 0 '+(presentation.browserPaneWidth??900)+'px',height:'100%',display:'flex'}}>{browser}</div></div>:<>{presentation.composer&&composer({position:'fixed',left:160,bottom:24,width:390,zIndex:10})}<div style={{margin:24,marginLeft:presentation.besideChat?430:24,width:presentation.browserWidth??(presentation.besideChat?444:850),height:510,display:'flex'}}>{browser}</div></>}</NativeSurfaceVisibilityProvider>}
              createRoot(document.getElementById('root')).render(<WorkbenchCommandsProvider><Fixture/></WorkbenchCommandsProvider>);
              window.fixtureBillingOpen=()=>{const holder=window.document.createElement('div');window.document.body.append(holder);const popup=createRoot(holder);
                window.fixtureBillingClose=()=>{popup.unmount();holder.remove()};popup.render(<GoogleBillingConnection onClose={()=>window.fixtureBillingClose()}/>)};
            });
          `,
        },
        outfile: path.join(host, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        tsconfig: path.join(project, 'tsconfig.json'),
        loader: RENDERER_ASSET_LOADERS,
        define: { 'import.meta.env': JSON.stringify({ MODE: 'production', DEV: false, PROD: true }), 'import.meta.hot': 'undefined' },
        plugins: [rendererFixtureAssets],
      })
      await fs.writeFile(
        path.join(host, 'index.html'),
        `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"><style>
        :root{--surface-0:#f8f7f4;--surface-1:#fff;--surface-2:#f8f7f4;--surface-elevated:#fff;--text-primary:#25221f;--text-secondary:#68615b;--text-tertiary:#958b82;--text-faint:#aaa;--border-subtle:#e8e3dc;--border-strong:#b3a99e;--hover:#eeeae4;--selected:#eeebe6;--accent:#b5522c;--accent-contrast:#fff;--success:#34844c;--success-soft:#eaf7ed;--danger:#aa342b;--danger-soft:#fff0ed;--warning-text:#886329;--disabled:#d5cfc6;--font-ui:system-ui;--shadow-pop:0 4px 16px #0002}
        html,body,#root{margin:0;height:100%;font:13px system-ui;color:var(--text-primary);background:var(--surface-1)}*{box-sizing:border-box}button,input,textarea{font:inherit}button{border:0}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>`,
      )
      await build({
        absWorkingDir: project,
        entryPoints: ['electron/services/extensions/test-support/workbench-packages-main.fixture.ts'],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'better-sqlite3', 'playwright-core', 'xlsx', 'mammoth', 'fflate', 'fast-xml-parser'],
        loader: { '.py': 'text' },
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [
          fixtureRawSources,
          {
            name: 'fixture-native-runtime-paths',
            setup(builder) {
              builder.onResolve({ filter: /runtime-command-broker-client$/ }, (args) =>
                args.importer.endsWith('mcp-process-containment.ts') ? { path: 'broker-client', namespace: 'fixture-broker' } : undefined,
              )
              builder.onLoad({ filter: /.*/, namespace: 'fixture-broker' }, () => ({
                loader: 'ts',
                resolveDir: project,
                contents: `
                  import{createRuntimeCommandBrokerClient as create,createProductionRuntimeCommandBrokerPathResolver as resolve}from ${modulePath('electron/services/tools/runtime-command/runtime-command-broker-client.ts')};
                  export*from ${modulePath('electron/services/tools/runtime-command/runtime-command-broker-client.ts')};
                  export const createRuntimeCommandBrokerClient=(overrides={})=>create({paths:resolve({isPackaged:false,moduleDir:${JSON.stringify(path.join(project, 'electron/services'))},localAppData:${JSON.stringify(directory)}}),...overrides});
                `,
              }))
            },
          },
        ],
      })
      const failure = await runElectronChild(path.join(host, 'main.cjs'), [directory, project], {
        cwd: project,
        timeout: 140_000,
        maxBuffer: 2 * 1024 * 1024,
      })
      const report = JSON.parse(await fs.readFile(path.join(directory, 'report.json'), 'utf8').catch(() => { throw failure }))
      expect(report, `${directory}\n${JSON.stringify(report)}`).toMatchObject({ ok: true })
      passed = true
    } finally {
      if (passed && process.env.HBS_WORKBENCH_PLUGIN_REVIEW !== '1') await removeArtifactDir(directory)
      else process.stdout.write(`WORKBENCH_PLUGIN_ARTIFACTS ${directory}\n`)
    }
  }, 180_000)
})
