// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'

export const execute = promisify(execFile)
export const project = path.resolve('.')
export const artifactParent = path.join(project, '.tmp/test-artifacts')
export const moduleRef = (filename: string) => JSON.stringify(path.join(project, filename))

export async function createArtifactDir(prefix: string): Promise<string> {
  await fs.mkdir(artifactParent, { recursive: true })
  return fs.mkdtemp(path.join(artifactParent, prefix))
}

export async function cleanupArtifactDir(directory: string, keepLabel?: string): Promise<void> {
  if (process.env.HBS_BROWSER_TEST_KEEP_ARTIFACTS === '1') {
    if (keepLabel) console.info(`${keepLabel}: ${directory}`)
    return
  }
  if (path.dirname(path.resolve(directory)) === path.resolve(artifactParent)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
  }
}

export async function runElectronProcess(
  args: string[],
  options: { cwd: string; timeout: number; maxBuffer?: number },
): Promise<unknown> {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    await execute(process.execPath, args, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
    })
    return undefined
  } catch (error) {
    return error
  }
}

export async function buildExtensionPreload(host: string): Promise<void> {
  await build({
    entryPoints: [path.join(project, 'electron/services/browser/browser-extension-preload.ts')],
    outfile: path.join(host, 'browser-extension-preload.js'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    tsconfig: path.join(project, 'tsconfig.json'),
  })
}

export async function buildBrowserSurfaceHarness(host: string, rootStyle: string): Promise<void> {
  await buildExtensionPreload(host)
  await build({
    stdin: {
      contents: `import{contextBridge,ipcRenderer}from'electron';contextBridge.exposeInMainWorld('browserFixture',{request:(method,input)=>ipcRenderer.invoke('browser-fixture',{method,input}),subscribe:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('browser-event',listener);return()=>ipcRenderer.off('browser-event',listener)}})`,
      loader: 'ts',
      resolveDir: project,
    },
    outfile: path.join(host, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    external: ['electron'],
  })
  await build({
    stdin: {
      contents: `import React,{useState,useEffect}from'react';import{createRoot}from'react-dom/client';import{WorkbenchBrowserSurface}from ${moduleRef('plugins/browser/src/WorkbenchBrowserSurface.tsx')};import{BrowserEnvironmentProvider}from ${moduleRef('plugins/browser/src/environment.tsx')};import{browserUserApi}from ${moduleRef('plugins/browser/src/browserApi.ts')};import ${moduleRef('src/styles/variables.css')};import ${moduleRef('src/frontends/default/prototype.css')};import ${moduleRef('plugins/browser/src/style.css')};
        window.overlayFrames=[];function Fixture(){const[overlay,setOverlay]=useState(false);useEffect(()=>{const receive=event=>{if(event.source!==window||event.data?.type!=='browser:overlay')return;const image=document.querySelector('[data-browser-page-preview]');window.overlayFrames.push({active:event.data.active,decoded:Boolean(image?.complete&&image.naturalWidth),width:image?.naturalWidth,cssWidth:image?.getBoundingClientRect().width,dpr:devicePixelRatio});setOverlay(event.data.active)};window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive)},[]);return <BrowserEnvironmentProvider value={{language:'zh-CN',sessionId:null,workspaceId:null,workspacePath:null,nativeVisible:!overlay,fileIconMode:'color'}}><WorkbenchBrowserSurface visible layoutKey="stable" userApi={browserUserApi}/></BrowserEnvironmentProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);`,
      loader: 'tsx',
      resolveDir: project,
    },
    outfile: path.join(host, 'renderer.js'),
    bundle: true,
    platform: 'browser',
    tsconfig: path.join(project, 'tsconfig.json'),
    plugins: [{
      name: 'native-browser-transport',
      setup(builder) {
        builder.onLoad({ filter: /[\\/]plugins[\\/]browser[\\/]src[\\/]bridge\.ts$/ }, () => ({
          loader: 'ts',
          contents: 'export const browserClient=window.browserFixture;export const appRequest=async()=>null;export const attachReference=async()=>null;export const notify=()=>{}',
        }))
      },
    }],
  })
  await fs.writeFile(
    path.join(host, 'index.html'),
    `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><style>html,body{height:100%;margin:0}#root{${rootStyle}}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>`,
  )
}
