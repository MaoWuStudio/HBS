// SPDX-License-Identifier: MPL-2.0
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
export async function measure(run, label, samples=30) {
  const {app,page}=run;
  run.control.chunks=1;run.control.delay=0;
  await app.evaluate(()=>{
    const p=globalThis.__fullAppProbe, db=p.exported('getDb')();
    p.sql=[];p.lags=[];
    if(!p.instrumented) {
      p.instrumented=true;
      const prototype=Object.getPrototypeOf(db.prepare('SELECT 1')), original=prototype.run;
      prototype.run=function(...args){const start=performance.now();try{return original.apply(this,args)}finally{const duration=performance.now()-start;if(duration>1)p.sql.push({sql:this.source.replace(/\s+/g,' ').trim(),start,duration})}};
      let last=performance.now();p.timer=setInterval(()=>{const now=performance.now();if(now-last>25)p.lags.push({start:last,duration:now-last});last=now},10);p.timer.unref();
    }
  });
  await page.evaluate(async()=>{
    const {useWorkbenchStore}=await import('/src/store/index.ts');
    window.__appMeasure={active:false,marks:{},inputs:[],longTasks:[],frames:[]};
    const measure=window.__appMeasure;
    document.addEventListener('click',event=>{const button=event.target.closest?.('button');if(button && (button.getAttribute('aria-label')==='新对话'||button.textContent.trim()==='新对话')){measure.newStart=performance.now();delete measure.newEmpty}},true);
    document.addEventListener('keydown',event=>{if(event.target instanceof HTMLTextAreaElement&&event.key==='Enter'&&event.ctrlKey){measure.start=performance.now();measure.timeOrigin=performance.timeOrigin;measure.active=true;measure.marks={};measure.frames=[];measure.existingMessages=new Set(useWorkbenchStore.getState().messages.map(message=>message.id))}},true);
    let previous=performance.now();
    function frame(){const now=performance.now();if(measure.newStart&&!document.querySelector('.hbs-conversation-messages'))measure.newEmpty??=now-measure.newStart;if(measure.active){const s=useWorkbenchStore.getState(),m=measure.marks;const set=k=>{m[k]??=now-measure.start};if(document.querySelector('.hbs-conversation-messages'))set('conversation');if(document.querySelector('button[aria-label="停止生成"]'))set('feedback');if(s.messages.some(x=>!measure.existingMessages.has(x.id)&&x.role==='user'))set('user');if(s.messages.some(x=>!measure.existingMessages.has(x.id)&&x.role==='assistant'&&x.content))set('text');if(s.messages.some(x=>!measure.existingMessages.has(x.id)&&x.role==='assistant'&&x.isComplete))set('complete');measure.frames.push(now-previous);}previous=now;requestAnimationFrame(frame)}requestAnimationFrame(frame);
    new PerformanceObserver(list=>{if(measure.active)measure.longTasks.push(...list.getEntries().map(x=>({start:x.startTime,duration:x.duration})))}).observe({type:'longtask'});
  });
  const results=[];
  for(let index=-3;index<samples;index++){
    await app.evaluate(()=>{const p=globalThis.__fullAppProbe;p.reset();p.sql.length=0;p.lags.length=0});
    if(run.control.historySession) {
      await page.evaluate(id=>window.__benchmarkStore.getState().setSession(id),run.control.historySession);
      await page.waitForFunction(()=>window.__benchmarkStore.getState().messages.length>0);
      await page.waitForTimeout(250);
    }
    if(!run.control.continueSession) {
      await page.getByRole('button',{name:'新对话',exact:true}).click();
      await page.waitForFunction(()=>!document.querySelector('.hbs-conversation-messages'));
    }
    await page.locator('textarea').first().fill(`完整开发版首发 ${index}。`);
    await page.evaluate(()=>window.__appMeasure.longTasks=[]);
    await page.locator('textarea').first().press('Control+Enter');
    await page.waitForFunction(()=>window.__appMeasure.marks.complete!==undefined,null,{timeout:30000});
    const renderer=await page.evaluate(async()=>{window.__appMeasure.active=false;const s=(await import('/src/store/index.ts')).useWorkbenchStore.getState();return {...window.__appMeasure,state:{session:s.currentSessionId,messages:s.messages.map(x=>({role:x.role,content:x.content,complete:x.isComplete}))}}});
    const host=await app.evaluate(()=>{const p=globalThis.__fullAppProbe;return {spans:p.spans,sql:p.sql,lags:p.lags}});
    if(index>=0)results.push({renderer,host});
    await page.waitForTimeout(150);
  }
  const stats=values=>{values.sort((a,b)=>a-b);return {count:values.length,p50:values[Math.ceil(values.length*.5)-1],p95:values[Math.ceil(values.length*.95)-1],max:values.at(-1)}};
  const summary=Object.fromEntries(['feedback','conversation','user','text','complete'].map(key=>[key,stats(results.flatMap(x=>x.renderer.marks[key]===undefined?[]:[x.renderer.marks[key]]))]));
  summary.newConversation=stats(results.map(x=>x.renderer.newEmpty));
  const report={label,samples,results,summary,errors:run.errors,scope:'Actual Vite development server and full Main/preload/default workbench, local deterministic HTTP provider. Actual IPC/SQLite/config/runtime assembly, foreground native window. RAF observations are frame opportunities, not physical paint.'};
  await writeFile(path.join(run.directory,`${label}.json`),JSON.stringify(report,null,2));
  return {summary,sql:results.flatMap(r=>r.host.sql).sort((a,b)=>b.duration-a.duration).slice(0,6),lag:stats(results.flatMap(r=>r.host.lags.map(x=>x.duration))),errors:run.errors};
}
