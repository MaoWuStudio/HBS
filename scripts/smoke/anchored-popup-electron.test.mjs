// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

// jsdom and a normal browser do not exercise Electron's native drag hit testing.
it.runIf(process.platform === 'win32' && Boolean(process.versions.electron))('keeps application and plugin popover backdrops out of the native drag region', async () => {
  const parent = path.resolve('.tmp/test-artifacts')
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(path.join(parent, 'popup-electron-'))
  if (path.dirname(directory) !== parent) throw new Error('Unexpected popup test directory')
  try {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { useState, useEffect } from 'react';
        import { createRoot } from 'react-dom/client';
        import { AnchoredPopup as AppPopup } from './src/components/ui/AnchoredPopup';
        import { AnchoredPopup as PluginPopup } from './plugins/shared/AnchoredPopup';
        function Case({kind, Popup}) {
          const [open, setOpen] = useState(false);
          return <div data-case={kind} style={{WebkitAppRegion:'drag',height:40}}><span style={{position:'relative',display:'inline-block'}}>
            <button id={kind} onClick={()=>setOpen(!open)}>Toggle</button>
            {open && <Popup onDismiss={()=>setOpen(false)} style={{width:180,background:'white'}}><button>Choice</button></Popup>}
          </span></div>;
        }
        function Fixture(){useEffect(()=>{window.auditReady=true},[]);return <><Case kind="app" Popup={AppPopup}/><Case kind="plugin" Popup={PluginPopup}/><button id="outside">Outside</button></>}
        createRoot(document.getElementById('root')).render(<Fixture/>);
      ` }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    })
    writeFileSync(path.join(directory, 'fixture.js'), result.outputFiles[0].text)
    writeFileSync(path.join(directory, 'fixture.html'), '<!doctype html><html><body><div id="root"></div><script src="fixture.js"></script></body></html>')
    writeFileSync(path.join(directory, 'main.cjs'), `
      const {app,BrowserWindow}=require('electron'); const path=require('path');
      app.setPath('userData',path.join(__dirname,'profile'));
      app.whenReady().then(async()=>{
        const win=new BrowserWindow({show:false,frame:false,width:800,height:600,webPreferences:{backgroundThrottling:false}});
        try {
          await win.loadFile(path.join(__dirname,'fixture.html'));
          const data=await win.webContents.executeJavaScript(\`(async()=>{
            const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
            while(!window.auditReady)await tick();
            const data=[];
            for(const kind of ['app','plugin']){
              document.getElementById(kind).click();await tick();
              const root=document.querySelector('[data-case="'+kind+'"]');const popup=root.querySelector('[data-anchored-popup]');
              const row={kind,ancestor:getComputedStyle(root).webkitAppRegion,open:popup.matches(':popover-open'),popup:getComputedStyle(popup).webkitAppRegion,backdrop:getComputedStyle(popup,'::backdrop').webkitAppRegion};
              document.getElementById('outside').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));await tick();
              row.closed=!root.querySelector('[data-anchored-popup]');data.push(row);
            }return data;
          })()\`);
          process.stdout.write('POPUP_RESULT '+JSON.stringify(data)+'\\n');win.destroy();app.exit(0);
        }catch(error){console.error(error);app.exit(1)}
      });
    `)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const run = spawnSync(process.execPath, [path.join(directory, 'main.cjs')], { env, windowsHide: true, encoding: 'utf8', timeout: 30_000 })
    expect(run.error, run.stderr).toBeUndefined()
    expect(run.status, run.stderr).toBe(0)
    const line = run.stdout.split(/\r?\n/).find(value => value.startsWith('POPUP_RESULT '))
    expect(line).toBeDefined()
    expect(JSON.parse(line.slice('POPUP_RESULT '.length))).toEqual(['app', 'plugin'].map(kind => ({ kind, ancestor: 'drag', open: true, popup: 'no-drag', backdrop: 'no-drag', closed: true })))
  } finally {
    // This fresh directory is the only cleanup target; never touch user profiles.
    rmSync(directory, { recursive: true, force: true })
  }
}, 45_000)
