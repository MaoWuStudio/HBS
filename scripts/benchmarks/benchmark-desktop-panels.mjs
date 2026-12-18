// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { launch, seedMixed } from '../fixtures/desktop-app-performance/mixed-app.mjs';
import { writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const options=Object.fromEntries(process.argv.slice(2).map(arg=>{const [key,...rest]=arg.replace(/^--/,'').split('=');return [key,rest.join('=')];}));
const label=options.label??`desktop-panels-${Date.now()}`, count=Number(options.samples??30);
const devUrl=new URL(options['dev-url']??'http://127.0.0.1:5417');
const mainSource=path.resolve(options.source??repo);
assert(label&&Number.isSafeInteger(count)&&count>0);
const run=await launch(label,mainSource,devUrl.origin); const {page,app}=run;
const samples=[], diagnostics=[];
const sourcePath=path.join(repo,'src/frontends/default/workbench/usePrototypeWorkbench.tsx');
const sourceGuard={path:sourcePath}, formalInterval={};
const waitFor=async fn=>{const start=Date.now();while(!await fn()){if(Date.now()-start>30000)throw new Error('Condition timed out');await page.waitForTimeout(50);}};
const sourceHash=async()=>createHash('sha256').update(await readFile(sourcePath)).digest('hex');
function assertStreamsOpen(){assert.equal(run.requests.length,2,'Exactly two background requests');for(const request of run.requests){assert.equal(request.stream,true,'Background requests must stream');assert.equal(request.closedAt,undefined,'Background streams must remain open during formal samples');}}
async function hostWindow(focus=false,eventsSince){return app.evaluate(({BrowserWindow},{focus,eventsSince,devOrigin})=>{const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(devOrigin));if(focus){if(w.isMinimized())w.restore();w.show();w.focus();}const events=globalThis.__panelNativeMeasure?.events??[];return {focused:w.isFocused(),visible:w.isVisible(),minimized:w.isMinimized(),at:Date.now(),eventCursor:events.length,...(eventsSince===undefined?{}:{events:events.slice(eventsSince)})};},{focus,eventsSince,devOrigin:devUrl.origin});}
async function history(){return app.evaluate(async(_,ids)=>{await new Promise(resolve=>setImmediate(resolve));const c=globalThis.__fullAppProbe.exported,s=new(c('HbsHarnessStorage'))({resolveDatabase:c('getDb')});return Promise.all(ids.map(id=>s.load(id)));},run.seed.sessions);}
try{
  run.seed=await seedMixed(run);
  const initial=await history();
  await page.evaluate(async()=>{window.__panelStore=(await import('/src/store/index.ts')).useWorkbenchStore;});
  run.control.chunks=5000;run.control.delay=100;
  for(const id of run.seed.sessions.slice(0,2)){
    await page.evaluate(id=>window.__panelStore.getState().switchSession(id),id);
    const before=run.requests.length;await page.locator('textarea').first().fill('后台持续输出，检查面板交互。');await page.locator('textarea').first().press('Control+Enter');
    await waitFor(()=>run.requests.length===before+1);
  }
  await page.evaluate(id=>window.__panelStore.getState().switchSession(id),run.seed.sessions[2]);
  await page.evaluate(workspacePath=>window.__panelStore.getState().openWorkbenchSurface('files',{path:'sample.ts',workspacePath}),run.seed.directory);
  await page.locator('[data-file-line="1200"]').waitFor({timeout:60000});await page.waitForTimeout(2000);
  await page.evaluate(()=>{
    const p=window.__panelMeasure={events:[],longTasks:[],frames:[],active:false,timeOrigin:performance.timeOrigin};
    const state=()=>({time:performance.now(),visibility:document.visibilityState,focus:document.hasFocus()});
    for(const name of ['focus','blur','visibilitychange'])window.addEventListener(name,()=>p.events.push({type:name,...state()}),true);
    new PerformanceObserver(list=>{for(const x of list.getEntries())if(x.startTime+x.duration>p.start)p.longTasks.push({start:x.startTime,duration:x.duration});}).observe({type:'longtask'});
    let previous=performance.now();function frame(){const now=performance.now();if(p.active)p.frames.push({gap:now-previous,...state()});previous=now;requestAnimationFrame(frame);}requestAnimationFrame(frame);
  });
  const timeOrigin=await page.evaluate(()=>performance.timeOrigin);
  await app.evaluate(({BrowserWindow},devOrigin)=>{
    const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(devOrigin));
    if(globalThis.__panelNativeMeasure)throw new Error('Native window probe already installed');
    const probe=globalThis.__panelNativeMeasure={windowId:w.id,events:[]};
    for(const type of ['show','hide','minimize','restore','focus','blur'])w.on(type,()=>probe.events.push({type,at:Date.now(),focused:w.isFocused(),visible:w.isVisible(),minimized:w.isMinimized()}));
  },devUrl.origin);
  sourceGuard.before={sha256:await sourceHash(),at:Date.now()};
  let cdp;
  if(options.profile==='true'){cdp=await page.context().newCDPSession(page);await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:1000});await cdp.send('Profiler.start');}
  for(let index=-3;index<count;index++){
    if(index===0){formalInterval.start=Date.now();assertStreamsOpen();}
    const pair={};
    for(const surface of ['tasks','files']){
      await hostWindow(true);await waitFor(()=>page.evaluate(()=>document.visibilityState==='visible'&&document.hasFocus()));
      const hostBefore=await hostWindow();
      if(index>=0)assertStreamsOpen();
      const mark=await page.evaluate(surface=>new Promise(resolve=>{
        const p=window.__panelMeasure;p.start=performance.now();p.active=true;p.frames=[];p.longTasks=[];p.events=[];
        const before={focus:document.hasFocus(),visibility:document.visibilityState};
        window.__panelStore.getState().openWorkbenchSurface(surface);
        requestAnimationFrame(()=>{
          const firstRaf=performance.now()-p.start,line=document.querySelector('[data-file-line="1200"]');
          const rendered=Boolean(line?.checkVisibility()&&line.getBoundingClientRect().height),readyMs=performance.now()-p.start;
          requestAnimationFrame(()=>resolve({firstRaf,readyMs,nextFrameMs:performance.now()-p.start,rendered,before,after:{focus:document.hasFocus(),visibility:document.visibilityState},timeOrigin:performance.timeOrigin}));
        });
      }),surface);
      await page.waitForTimeout(400);
      const state=await page.evaluate(()=>{const p=window.__panelMeasure;p.active=false;return {frames:p.frames,longTasks:p.longTasks,events:p.events,surface:window.__panelStore.getState().workbenchPanel.activeSurface,lines:document.querySelectorAll('[data-file-line]').length};});
      assert.equal(mark.timeOrigin,timeOrigin,'No navigation during paired measurement');assert.equal(state.surface,surface);assert.equal(state.lines,1200);assert.equal(mark.rendered,surface==='files');
      const hostAfter=await hostWindow(false,hostBefore.eventCursor);
      if(index>=0)assertStreamsOpen();
      pair[surface]={...mark,...state,hostBefore,hostAfter,foreground:hostBefore.focused&&hostAfter.focused&&hostBefore.visible&&hostAfter.visible&&!hostBefore.minimized&&!hostAfter.minimized&&mark.before.focus&&mark.after.focus&&mark.before.visibility==='visible'&&mark.after.visibility==='visible'&&!state.events.some(e=>e.type==='blur'||e.visibility!=='visible')&&!hostAfter.events.some(e=>['hide','minimize','blur'].includes(e.type)||!e.visible||e.minimized)};
    }
    if(index>=0)samples.push(pair);
    if(index>=0&&(index+1)%10===0)console.log(JSON.stringify({progress:index+1,total:count}));
  }
  formalInterval.end=Date.now();assertStreamsOpen();
  for(const request of run.requests)assert(request.start<=formalInterval.start,'Both streams must start before the formal interval');
  sourceGuard.after={sha256:await sourceHash(),at:Date.now()};
  assert.equal(sourceGuard.after.sha256,sourceGuard.before.sha256,'Measured source must not change during warmups/formal samples');
  if(cdp){const{profile}=await cdp.send('Profiler.stop');await writeFile(path.join(run.directory,'renderer.cpuprofile'),JSON.stringify(profile));await cdp.detach();}
  if(options['hidden-control']==='true'){
    await app.evaluate(({BrowserWindow},devOrigin)=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(devOrigin)).minimize(),devUrl.origin);
    await page.waitForTimeout(100);
    const nativeDuring=await hostWindow();
    const observation=page.evaluate(()=>new Promise(resolve=>{const start=performance.now(),visibility=document.visibilityState,focus=document.hasFocus();requestAnimationFrame(()=>resolve({delay:performance.now()-start,visibility,focus,afterVisibility:document.visibilityState,afterFocus:document.hasFocus()}));}));
    await new Promise(resolve=>setTimeout(resolve,1000));const nativeAfter=await hostWindow(true);diagnostics.push({kind:'intentional-minimize-1000ms',nativeDuring,nativeAfter,result:await observation});
  }
  formalInterval.finishRequestedAt=Date.now();run.control.finish=true;
  await waitFor(async()=>{const rows=await history();return rows.slice(0,2).every(s=>s.turns.length===257&&s.turns.at(-1).status==='completed');});
  await waitFor(()=>run.requests.every(request=>request.closedAt!==undefined));
  for(const request of run.requests){assert.equal(request.finished,true,'Background response must finish normally');assert(request.closedAt>=formalInterval.end,'Background streams must cover the full formal interval');}
  const final=await history();for(let i=0;i<3;i++)assert.deepEqual(final[i].messages.slice(0,512),initial[i].messages);
  const stats=values=>{values=values.toSorted((a,b)=>a-b);return {count:values.length,p50:values[Math.ceil(values.length*.5)-1],p95:values[Math.ceil(values.length*.95)-1],max:values.at(-1)};};
  const summary=Object.fromEntries(['tasks','files'].map(surface=>[surface,{firstRaf:stats(samples.map(x=>x[surface].firstRaf)),ready:stats(samples.map(x=>x[surface].readyMs)),nextFrame:stats(samples.map(x=>x[surface].nextFrameMs)),longTaskCount:samples.reduce((n,x)=>n+x[surface].longTasks.length,0),maxTask:Math.max(0,...samples.flatMap(x=>x[surface].longTasks.map(t=>t.duration))),backgroundSamples:samples.filter(x=>!x[surface].foreground).length}]));
  const nativeEvents=await app.evaluate(()=>globalThis.__panelNativeMeasure.events);
  await writeFile(path.join(run.directory,'results.json'),JSON.stringify({label,count,devUrl:devUrl.origin,mainSource,samples,summary,diagnostics,requests:run.requests,errors:run.errors,sourceHash:sourceGuard.after.sha256,sourceGuard,formalInterval,nativeEvents,profile:options.profile==='true',history:final.map(s=>({messages:s.messages.length,turns:s.turns.length})),scope:'Full development app. Three 256-turn persisted sessions and two background loopback HTTP streams, both verified open throughout the formal interval. DOM and native-window focus/visibility/minimize events retained; no OS physical-paint claim. getBoundingClientRect and second RAF verify layout before reporting readiness. Source hash guard detects changes to the measured SurfaceMount source, not all possible HMR updates. Hidden/minimized control is deliberate, not a performance sample.'},null,2));
  await page.screenshot({path:path.join(run.directory,'completed.png')});
  console.log(JSON.stringify({directory:run.directory,summary,diagnostics,errors:run.errors}));assert.equal(run.errors.length,0);
}catch(error){await writeFile(path.join(run.directory,'failure.json'),JSON.stringify({error:String(error),stack:error.stack,samples,errors:run.errors,sourceGuard,formalInterval,requests:run.requests},null,2));throw error;}finally{run.control.finish=true;await run.close();}
