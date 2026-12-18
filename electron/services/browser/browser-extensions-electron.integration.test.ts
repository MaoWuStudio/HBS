// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { fixtureRawSources } from '../host/test-support/electron-fixture'
import { runBrowserBridgeFixture } from './browser-tab-bridge-runner.fixture'
import {
  buildBrowserSurfaceHarness,
  buildExtensionPreload,
  cleanupArtifactDir,
  createArtifactDir,
  execute,
  moduleRef,
  project,
  runElectronProcess,
} from './test-support/browser-electron-harness'

describe('Electron browser extensions integration', () => {
  it('runs extension installation, isolated user scripts, filtering, downloads, and lifecycle in the native browser', async () => {
    const root = await createArtifactDir('browser-extensions-')
    const host = path.join(root, 'host')
    await fs.mkdir(host); await fs.mkdir(path.join(root, 'user-data'))
    try {
      if (process.env.HBS_BROWSER_EXTENSION_BUILT_PRELOAD === '1') {
        await fs.copyFile('dist-electron/browser-extension-preload.js', path.join(host, 'browser-extension-preload.js'))
      } else {
        await buildExtensionPreload(host)
      }
      await build({
        entryPoints: [path.join(project, 'electron/services/browser/browser-extensions.fixture.ts')],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        loader: { '.py': 'text' },
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronProcess([path.join(host, 'main.cjs'), root], { cwd: host, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 })
      const result: unknown = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'))
      expect(failure, JSON.stringify(result)).toBeUndefined()
      expect(result).toMatchObject({ ok: true })
      const restoreFailure = await runElectronProcess([path.join(host, 'main.cjs'), root, '--restore'], { cwd: host, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 })
      expect(restoreFailure).toBeUndefined()
      const restored: unknown = JSON.parse(await fs.readFile(path.join(root, 'report-restore.json'), 'utf8'))
      expect(restored).toMatchObject({ ok: true, retention: { extensionDataRetained: true, websiteCookieCleared: true } })
    } finally {
      await cleanupArtifactDir(root, 'Browser extension evidence')
    }
  }, 120_000)

  it('operates the extension manager against Host and fits long names in narrow light and dark windows', async () => {
    const root = await createArtifactDir('browser-extension-ui-')
    const host = path.join(root, 'host')
    await fs.mkdir(host); await fs.mkdir(path.join(root, 'user-data'))
    try {
      await buildExtensionPreload(host)
      await build({
        stdin: {
          contents: `import{contextBridge,ipcRenderer}from'electron';contextBridge.exposeInMainWorld('extensions',{request:input=>ipcRenderer.invoke('fixture:extension',input),subscribe:callback=>{const listener=()=>callback({type:'extensions'});ipcRenderer.on('fixture:changed',listener);return()=>ipcRenderer.off('fixture:changed',listener)}})`,
          loader: 'ts',
          resolveDir: project,
        },
        outfile: path.join(host, 'preload.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
      })
      await build({
        stdin: {
          contents: `import React from'react';import{createRoot}from'react-dom/client';import{BrowserExtensionsMenu}from ${moduleRef('plugins/browser/src/BrowserExtensionsMenu.tsx')};import ${moduleRef('plugins/browser/src/BrowserToolbarMenus.css')};import ${moduleRef('src/styles/variables.css')};import ${moduleRef('src/frontends/default/prototype.css')};createRoot(document.getElementById('root')).render(<div style={{display:'flex',justifyContent:'flex-end',padding:12}}><BrowserExtensionsMenu visible closeSignal={false} onOpen={()=>{}}/></div>);`,
          loader: 'tsx',
          resolveDir: project,
        },
        outfile: path.join(host, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [{
          name: 'native-extension-transport',
          setup(builder) {
            builder.onLoad({ filter: /[\\/]plugins[\\/]browser[\\/]src[\\/]bridge\.ts$/ }, () => ({
              loader: 'ts',
              contents: 'export const browserClient={request:(_method,input)=>window.extensions.request(input),subscribe:listener=>window.extensions.subscribe(listener)}',
            }))
          },
        }],
      })
      await fs.writeFile(path.join(host, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>body{font-family:system-ui}button,input{font:inherit}button{border:0;background:transparent;color:inherit}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      const runner = `import{app,BrowserWindow,ipcMain,dialog}from'electron';import fs from'node:fs/promises';import path from'node:path';import assert from'node:assert/strict';import{BrowserWorkbenchService}from ${moduleRef('electron/services/browser/browser-workbench-service.ts')};
        const root=${JSON.stringify(root)},host=${JSON.stringify(host)};app.setPath('userData',path.join(root,'user-data'));const report={};let win,stage='setup';const sleep=ms=>new Promise(r=>setTimeout(r,ms));const until=async(f)=>{const end=Date.now()+8000;while(Date.now()<end){if(await f())return;await sleep(30)}throw Error(stage+' timed out')};
        // Keep hidden-window screenshot checks independent of the desktop GPU.
        app.disableHardwareAcceleration()
        app.whenReady().then(async()=>{win=new BrowserWindow({show:false,width:700,height:640,webPreferences:{preload:path.join(host,'preload.cjs'),sandbox:true,contextIsolation:true}});const browser=new BrowserWorkbenchService(()=>win,{isEnabled:()=>true,extensionPreload:path.join(host,'browser-extension-preload.js')});ipcMain.handle('fixture:extension',(_event,input)=>browser.extensionsRequest(input));browser.subscribeExtensions(()=>win.webContents.send('fixture:changed'));dialog.showMessageBox=async()=>({response:0,checkboxChecked:true});
          for(const[name,index]of [['示例脚本扩展',0],['用于检查长名称和窄窗口截断的浏览器扩展 · A very long extension name',1]]){const source=path.join(root,'source-'+index);await fs.mkdir(source);await fs.writeFile(path.join(source,'manifest.json'),JSON.stringify({manifest_version:3,name,version:'1.0.0',permissions:['storage','userScripts']}));dialog.showOpenDialog=async()=>({canceled:false,filePaths:[source]});const picked=await browser.extensionsRequest({action:'pick',kind:'folder'});await browser.extensionsRequest({action:'install',candidateIds:picked.candidates.map(item=>item.id)})}
          await win.loadFile(path.join(host,'index.html'));const js=code=>win.webContents.executeJavaScript(code);const click=label=>js('document.querySelector('+JSON.stringify('button[aria-label="'+label+'"]')+').click()');const text=label=>js('Array.from(document.querySelectorAll("button")).find(e=>e.textContent==='+JSON.stringify(label)+').click()');
          stage='list';await until(()=>js('Boolean(document.querySelector("button[aria-label=扩展]"))'));await click('扩展');await until(()=>js('document.querySelectorAll(".hbs-extension-item").length===2'));await fs.writeFile(path.join(root,'extensions.png'),(await win.webContents.capturePage()).toPNG());
          stage='manager';await text('管理扩展');await click('示例脚本扩展 · 扩展详情');await click('示例脚本扩展 · 启用扩展');assert.equal((await browser.extensionsRequest({action:'list'})).extensions.find(e=>e.name==='示例脚本扩展').enabled,false);await fs.writeFile(path.join(root,'manager.png'),(await win.webContents.capturePage()).toPNG());
          win.setSize(360,640);await sleep(100);const geometry=await js('(()=>{const panel=document.querySelector("[role=dialog]").getBoundingClientRect();return{left:panel.left,right:panel.right,width:innerWidth,rows:[...document.querySelectorAll(".hbs-extension-row")].map(e=>({width:e.clientWidth,scroll:e.scrollWidth}))}})()');assert.ok(geometry.left>=0&&geometry.right<=geometry.width);assert.ok(geometry.rows.every(row=>row.scroll<=row.width));report.narrow=geometry;await fs.writeFile(path.join(root,'manager-narrow.png'),(await win.webContents.capturePage()).toPNG());await js('document.documentElement.dataset.hbsTheme="dark"');await fs.writeFile(path.join(root,'manager-dark.png'),(await win.webContents.capturePage()).toPNG());
          stage='remove';await text('移除');assert.equal(await js('document.querySelector(".hbs-extension-remove input").checked'),false);assert.ok(await js('document.body.innerText.includes("无法恢复")'));await text('取消');assert.equal((await browser.extensionsRequest({action:'list'})).extensions.length,2);await click('关闭');assert.equal(await js('document.activeElement.getAttribute("aria-label")'),'扩展');report.ok=true;
        }).catch(error=>{report.ok=false;report.error=String(error);report.stack=error.stack;report.stage=stage}).finally(async()=>{await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report));app.exit(report.ok?0:1)});`
      await build({ stdin: { contents: runner, loader: 'ts', resolveDir: project }, outfile: path.join(host, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', loader: { '.py': 'text' }, external: ['electron', 'playwright-core', 'better-sqlite3'], tsconfig: path.join(project, 'tsconfig.json'), plugins: [fixtureRawSources] })
      const failure = await runElectronProcess([path.join(host, 'main.cjs')], { cwd: host, timeout: 40_000 })
      const result: unknown = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'))
      const report = result as { stage?: string; error?: string }
      expect(result, [root, report.stage, report.error].filter(Boolean).join(' - ')).toMatchObject({ ok: true })
      expect(failure, root).toBeUndefined()
    } finally {
      await cleanupArtifactDir(root, 'Extension UI evidence')
    }
  }, 60_000)

  it('opens real native side panels with selection actions, tab lifetimes and stable menu overlays', async () => {
    const root = await createArtifactDir('browser-side-panels-')
    const host = path.join(root, 'host')
    await fs.mkdir(host); await fs.mkdir(path.join(root, 'user-data'))
    try {
      await buildBrowserSurfaceHarness(host, 'position:absolute;inset:.5px;width:auto')
      await build({
        entryPoints: [path.join(project, 'electron/services/browser/browser-extension-side-panels.fixture.ts')],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        loader: { '.py': 'text' },
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronProcess([path.join(host, 'main.cjs'), root, project], { cwd: host, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 })
      const report = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8')) as unknown
      if (failure) await fs.writeFile(path.join(root, 'failure.txt'), String(failure))
      expect(report, root).toMatchObject({ ok: true })
      expect(failure, root).toBeUndefined()
    } finally {
      await cleanupArtifactDir(root, 'Browser side panel evidence')
    }
  }, 200_000)

  it('keeps browser pixels ready across menus and dispatches real extension selection actions', async () => {
    const root = await createArtifactDir('browser-surface-stability-')
    const host = path.join(root, 'host')
    await fs.mkdir(host); await fs.mkdir(path.join(root, 'user-data'))
    try {
      // Use a disposable TLS identity for the loopback child frame, without touching the OS trust store.
      if (process.platform === 'win32') {
        const script = `$rsa = [Security.Cryptography.RSA]::Create(2048)
$req = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$cert = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-1),[DateTimeOffset]::UtcNow.AddDays(1))
[Convert]::ToBase64String($cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx,''))
[Convert]::ToBase64String($cert.RawData)
$cert.Dispose(); $rsa.Dispose()`
        const { stdout } = await execute(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
        const [pfx, certificate] = stdout.trim().split(/\s+/u)
        await fs.writeFile(path.join(host, 'loopback.pfx'), Buffer.from(pfx, 'base64'))
        await fs.writeFile(path.join(host, 'loopback.crt'), Buffer.from(certificate, 'base64'))
      } else {
        await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '1', '-keyout', 'loopback.key', '-out', 'loopback.crt'], { cwd: host })
      }
      await buildBrowserSurfaceHarness(host, 'position:absolute;inset:.5px')
      await build({
        entryPoints: [path.join(project, 'electron/services/browser/browser-surface-stability.fixture.ts')],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        loader: { '.py': 'text' },
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronProcess([path.join(host, 'main.cjs'), root, project], { cwd: host, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })
      if (failure) await fs.writeFile(path.join(root, 'failure.txt'), String(failure))
      const report = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8').catch(error => { throw new Error(String(failure ?? error)) })) as unknown
      expect(report, JSON.stringify(report)).toMatchObject({ ok: true })
      expect(failure, root).toBeUndefined()
    } finally {
      await cleanupArtifactDir(root)
    }
  }, 80_000)

  it.skipIf(process.env.HBS_BROWSER_EXTENSION_ACCEPTANCE !== '1')('executes the installed Tampermonkey, uBlock Lite, FetchV and Video Downloader packages against controlled websites', async () => {
    const root = await createArtifactDir('browser-installed-extensions-')
    const host = path.join(root, 'host')
    await fs.mkdir(host); await fs.mkdir(path.join(root, 'user-data'))
    try {
      await execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '3', '-c:v', 'libx264', '-b:v', '3M', '-minrate', '3M', '-maxrate', '3M', '-bufsize', '3M', '-x264-params', 'nal-hrd=cbr', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(root, 'sample.mp4')], { windowsHide: true })
      await buildExtensionPreload(host)
      await build({
        entryPoints: [path.join(project, 'electron/services/browser/browser-extensions-installed.fixture.ts')],
        outfile: path.join(host, 'main.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        loader: { '.py': 'text' },
        external: ['electron', 'playwright-core', 'better-sqlite3'],
        tsconfig: path.join(project, 'tsconfig.json'),
        plugins: [fixtureRawSources],
      })
      const failure = await runElectronProcess([path.join(host, 'main.cjs'), root], { cwd: host, timeout: 180_000, maxBuffer: 6 * 1024 * 1024 })
      const result: unknown = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'))
      if (failure) await fs.writeFile(path.join(root, 'failure.txt'), String(failure))
      const report = result as { stage?: string; error?: string }
      expect(result, [root, report.stage, report.error].filter(Boolean).join(' - ')).toMatchObject({ ok: true })
      expect(failure, root).toBeUndefined()
    } finally {
      await cleanupArtifactDir(root, 'Installed extension evidence')
    }
  }, 200_000)

  it('exercises production provider adapters and human approvals against real Electron browser tabs', () => runBrowserBridgeFixture('--provider-acceptance'), 120_000)
})
