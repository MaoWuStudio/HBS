// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { ManualService } from '../services/app-resources/manual-service'

describe('desktop Chromium rendering and theme cascade', () => {
  it('renders settings and file receipts, app approvals and the manual in real Chromium', async () => {
    const project = path.resolve('.')
    const artifacts = path.join(project, '.tmp/test-artifacts', `desktop-tools-visual-${randomUUID()}`)
    await fsPromises.mkdir(artifacts, { recursive: true })
    const at = (file: string) => JSON.stringify(path.join(project, file))
    const catalog = new ManualService(path.join(project, 'docs/manual')).listCatalog()
    const pages = Object.fromEntries(await Promise.all(['zh-CN/index.md', 'zh-CN/使用帮助/设置.md'].map(async (file) => [
      file,
      await fsPromises.readFile(path.join(project, 'docs/manual', file), 'utf8'),
    ])))
    try {
      const source = `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter} from 'react-router-dom';
      import {I18nProvider,useI18n} from ${at('src/i18n/I18nProvider.tsx')};import {HbsFrontendProvider} from '@hongbaoshu/frontend-api/experimental';
      import {PrototypeSettingsChangeStep} from ${at('src/frontends/default/chat/PrototypeSettingsChange.tsx')};import {PrototypeFileBatchStep} from ${at('src/frontends/default/chat/PrototypeFileBatch.tsx')};
      import {PrototypeHelpPage} from ${at('src/frontends/default/content/PrototypeHelpPage.tsx')};import {PrototypeInterruptions} from ${at('src/frontends/default/chat/PrototypeInterruptions.tsx')};
      import {SessionConversationRuntimeProvider} from ${at('src/frontend-runtime/SessionConversationRuntime.tsx')};import {createLegacyApprovalController} from ${at('src/frontend-runtime/legacyApprovalController.ts')};
      import {createLegacyHbsFrontendRuntime} from ${at('src/frontend-runtime/legacyFrontendClient.ts')};import {useWorkbenchStore,initialState} from ${at('src/store/index.ts')};
      import {createTranslator} from ${at('shared/i18n/core.ts')};import ${at('src/styles/variables.css')};import ${at('src/frontends/default/prototype.css')};
      const settings={schemaVersion:1,kind:'settings',status:'partial',sessionId:'main',changeId:'settings',values:[],changes:[{key:'appearance.themePreset',label:'主题',before:'light',after:'dark',beforeLabel:'标准白色',afterLabel:'深色科技'},{key:'userProfile.name',label:'称呼',before:'原称呼',after:'老周'}],units:[{id:'config',keys:['appearance.themePreset','userProfile.name'],persistence:'committed',application:'applied'},{id:'renderer:reading-width',keys:['appearance.readingWidth'],persistence:'failed',application:'failed',error:'settings_renderer_unavailable'}]};
      const moved={schemaVersion:1,kind:'file-operations',sessionId:'main',action:'move',status:'partial',changeId:'files',items:[{path:'notes/草稿.md',destinationPath:'archive/草稿.md',operation:'move',state:'completed'},{path:'notes/记录.md',destinationPath:'notes/整理后的记录.md',operation:'rename',state:'failed',error:'file_move_destination_exists'}]};
      const deleted={...moved,action:'delete',status:'completed',changeId:undefined,trash:'system',items:[{path:'temporary.txt',operation:'delete',state:'completed'}]};
      const pages=${JSON.stringify(pages)};const listeners=new Set(),resolved=new Set();let id=0;
      window.workbench={getLocalePreference:async()=> 'zh-CN',setLocalePreference:async()=>{},onSettingsChanged:()=>()=>{},getSettingsChange:async()=>settings,undoSettingsChange:async()=>({...settings,status:'undone',changeId:undefined}),onSettingsChangeUpdated:()=>()=>{},readFileBatch:async()=>moved,undoFileBatch:async()=>({...moved,status:'undone',changeId:undefined}),onFileBatchChanged:()=>()=>{},listManualCatalog:async()=>(${JSON.stringify(catalog)}),readManual:async(address)=>{const key=decodeURIComponent(address.slice('hongbaoshu://help/'.length));return {title:key,path:address,content:pages[key]??pages['zh-CN/index.md']}}};
      const host={onHbsToolApprovalRequested:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},onHbsToolApprovalResolved:fn=>{resolved.add(fn);return()=>resolved.delete(fn)},respondHbsToolApproval:async()=>({ok:true,status:'accepted'})};
      const controller=createLegacyApprovalController({host,getActivePublicSessionId:()=> 'main',isPublicSessionId:id=>id==='main',translator:createTranslator('zh-CN'),createOpaqueId:()=>String(++id)});
      const state={connectionStatus:'connected',reconnectAttempt:0,currentSessionId:'main',sessions:[{id:'main',title:'Main',createdAt:1,lastActivityAt:1,messageCount:0,archived:false}],conversation:{sessionId:'main',items:[],activity:'idle'},currentWorkspace:null,workspaces:[]};
      const runtime=createLegacyHbsFrontendRuntime({state:{getState:()=>state,subscribe:()=>()=>{}},connection:{reconnect:()=>{}},host,workspace:{resolveAvailable:async workspace=>workspace,activate:async({workspace})=>({committed:true,workspace})},session:{beginDraft:async()=> 'started',activate:async()=> 'activated'},conversation:{send:async()=>({status:'admitted',receipt:{sessionId:'main',messageId:'u'}}),stop:async()=> 'stopped'},approval:controller});runtime.attach();
      useWorkbenchStore.setState({...initialState,currentSessionId:'main',sessions:[{id:'main',title:'Main',createdAt:1,updatedAt:1,messageCount:0}]});
      const tool=(name,result)=>({id:name,name,status:'completed',arguments:{},result:JSON.stringify(result)});
      function Frame(){const [mode,setMode]=useState('changes'),{t,locale,setLocalePreference}=useI18n();window.fixture={setMode,locale,setLocale:async value=>{controller.setTranslator(createTranslator(value));await setLocalePreference(value)},approve:kind=>{for(const fn of resolved)fn({schemaVersion:1,requestId:'approval',sessionId:'main',status:'rejected',reasonCode:'test'});const event={schemaVersion:2,requestId:'approval',sessionId:'main',turnId:'t',principalKind:'root-agent',principalId:'root-agent:main',expiresAt:'2099-01-01T00:00:00Z',...(kind==='settings'?{requestKind:'settings_change',toolName:'update_settings',changes:settings.changes}:{requestKind:'file_operations',toolName:'file_move',items:Array.from({length:20},(_,i)=>({path:'notes/报告-'+i+'.md',destinationPath:'archive/报告-'+i+'.md',kind:'file',operation:'move',revision:'v1'}))})};for(const fn of listeners)fn(event)}};
        return mode==='help'?<div style={{height:'100vh'}}><PrototypeHelpPage/></div>:<main style={{maxWidth:760,margin:'0 auto',padding:24}}><h2>{t('settings.change.title')}</h2><PrototypeSettingsChangeStep call={tool('update_settings',settings)} sessionId='main'/><h2>{t('files.batch.targets')}</h2><PrototypeFileBatchStep call={tool('move',moved)}/><PrototypeFileBatchStep call={tool('delete',deleted)}/><div style={{position:'fixed',left:'max(24px, calc(50% - 380px))',right:'max(24px, calc(50% - 380px))',bottom:24,height:0}}><PrototypeInterruptions sessionId='main'/></div></main>}
      document.documentElement.dataset.hbsTheme='light';createRoot(document.getElementById('root')).render(<I18nProvider><MemoryRouter><HbsFrontendProvider client={runtime.client}><SessionConversationRuntimeProvider approval={controller}><Frame/></SessionConversationRuntimeProvider></HbsFrontendProvider></MemoryRouter></I18nProvider>);`
      await build({
        stdin: { contents: source, sourcefile: 'visual.tsx', resolveDir: project, loader: 'tsx' },
        outfile: path.join(artifacts, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        jsx: 'automatic',
        loader: { '.svg': 'dataurl', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
        define: {
          'process.env.NODE_ENV': '"production"',
          'import.meta.env': JSON.stringify({ MODE: 'production', DEV: false, PROD: true }),
          'import.meta.hot': 'undefined',
        },
      })
      await fsPromises.writeFile(
        path.join(artifacts, 'index.html'),
        '<html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
      )
      const runner = `const {app,BrowserWindow}=require('electron'),fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');app.setPath('userData',${JSON.stringify(path.join(artifacts, 'profile'))});let win;
      const pause=ms=>new Promise(r=>setTimeout(r,ms));const until=async(fn)=>{for(let i=0;i<100;i++){if(await fn())return;await pause(30)}throw new Error('view not ready')};
      app.whenReady().then(async()=>{win=new BrowserWindow({show:false,width:1000,height:950,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});await win.loadFile(${JSON.stringify(path.join(artifacts, 'index.html'))});const js=code=>win.webContents.executeJavaScript(code);await until(()=>js('window.fixture?.locale==="zh-CN"'));await pause(80);
      const capture=async(name)=>{assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'),true,'horizontal overflow');await fs.writeFile(path.join(${JSON.stringify(artifacts)},name+'.png'),(await win.webContents.capturePage()).toPNG())};
      await capture('receipts');await js('window.fixture.approve("settings")');await pause(80);await capture('settings-light');await js('window.fixture.approve("files");document.documentElement.dataset.hbsTheme="dark";window.fixture.setLocale("en-US")');await pause(80);await capture('batch-dark');
      win.setSize(720,950);await pause(80);await capture('batch-narrow');await js('window.fixture.setMode("help");document.documentElement.dataset.hbsTheme="light"');await until(()=>js('document.body.textContent.includes("鸿宝书使用说明")'));await capture('manual');
      await until(()=>js('document.querySelectorAll(".hbs-manual-cards section").length===3'));
      assert.equal(await js('getComputedStyle(document.querySelector(".hbs-manual-outline")).display'),'none');
      win.setContentSize(1280,950);
      await until(()=>js('getComputedStyle(document.querySelector(".hbs-manual-outline")).display!=="none"'));
      const surfaces = new Set();
      for (const theme of ['light','dark','paper','eink']) {
        await js('document.documentElement.dataset.hbsTheme='+JSON.stringify(theme));
        const colors = await js('(() => { const s=getComputedStyle(document.querySelector(".hbs-manual")); return [s.backgroundColor,s.color] })()');
        assert.notEqual(colors[0],colors[1]); surfaces.add(colors[0]);
        await capture('manual-'+theme);
      }
      assert.equal(surfaces.size,4);
      await js('Array.from(document.querySelectorAll(".hbs-manual-cards button")).find(a=>a.textContent==="设置").click()');await until(()=>js('document.body.textContent.includes("思考显示只改变")'));await capture('manual-settings');
      await fs.writeFile(path.join(${JSON.stringify(artifacts)},'report.json'),JSON.stringify({ok:true}));}).catch(async error=>{await fs.writeFile(path.join(${JSON.stringify(artifacts)},'report.json'),JSON.stringify({error:String(error),stack:error.stack}))}).finally(()=>{win?.destroy();app.quit()});`
      await fsPromises.writeFile(path.join(artifacts, 'main.cjs'), runner)
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      await promisify(execFile)(process.execPath, [path.join(artifacts, 'main.cjs')], { env, cwd: artifacts, windowsHide: true, timeout: 30_000 })
      expect(JSON.parse(await fsPromises.readFile(path.join(artifacts, 'report.json'), 'utf8'))).toEqual({ ok: true })
      if (process.env.HBS_KEEP_DESKTOP_VISUALS) console.log(`Visual artifacts: ${artifacts}`)
    } finally {
      if (!process.env.HBS_KEEP_DESKTOP_VISUALS) await fsPromises.rm(artifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 45_000)

  it('applies each source palette to the startup canvas, transparent shell, main surface and portals in Chromium', async () => {
    const project = path.resolve('.')
    const parent = path.join(project, '.tmp/test-artifacts')
    const artifacts = path.join(parent, `theme-canvas-${randomUUID()}`)
    const report = path.join(artifacts, 'report.json')
    await fsPromises.mkdir(artifacts, { recursive: true })
    try {
      const source = `import React from 'react';import {createRoot} from 'react-dom/client';import {createPortal} from 'react-dom';
      import {ThemeProvider,useTheme} from ${JSON.stringify(path.join(project, 'src/theme/ThemeProvider.tsx'))};import {ExtensionRegistryProvider} from ${JSON.stringify(path.join(project, 'src/features/extensions/ExtensionRegistry.tsx'))};
      import {ShellTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/ShellTemplate.tsx'))};import {TitleBarTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/TitleBarTemplate.tsx'))};
      import {ActivityBarTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/ActivityBarTemplate.tsx'))};import {ConfigurationSidebarTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/ConfigurationSidebarTemplate.tsx'))};
      import {MainSurfaceTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/MainSurfaceTemplate.tsx'))};import {ConfigurationTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/ConfigurationTemplate.tsx'))};
      import ${JSON.stringify(path.join(project, 'src/styles/variables.css'))};import ${JSON.stringify(path.join(project, 'src/frontends/default/prototype.css'))};
      import {ChatSurfaceTemplate} from ${JSON.stringify(path.join(project, 'src/frontends/default/templates/ChatSurfaceTemplate.tsx'))};
      import {flushSync} from 'react-dom';
      function ChatSplit(){
        const [parked, setParked] = React.useState(false);
        window.measureChat = () => {
          const chat = document.querySelector('[data-surface="chat"]');
          const size = () => {const box = chat.getBoundingClientRect(); return [box.width, box.height]};
          const before = size(), color = getComputedStyle(chat).backgroundColor;
          flushSync(() => setParked(true));
          const hidden = size(), inert = chat.inert;
          flushSync(() => setParked(false));
          return {before, hidden, after: size(), inert, color};
        };
        return <div style={{position:'absolute',left:0,top:0,width:711.5,height:345,display:'flex',pointerEvents:'none'}}>
          <div style={{width:152}}/>
          <ChatSurfaceTemplate values={{chatSurfaceDisplay:parked?'none':'flex',isChat:true}}/>
        </div>;
      }
      const extension={id:'forest',packageId:'forest',name:'Forest',version:'1',enabled:true,source:'local',installedAt:'2026-09-08',settings:{},bundledCapabilities:{skills:false,mcp:false},contributes:{actions:[],apps:[],settings:[],themes:[{id:'custom',label:'Custom',baseTheme:'dark',tokens:{'--app-bg':'#314534','--surface-1':'#415945','--text-primary':'#F1F3E8','--texture':'linear-gradient(90deg,rgba(0,0,0,0.03),transparent)'}}]}};
      let changed=()=>{};window.workbench={getProductBootstrap:async()=>({appearance:{themePreset:'eink',fontScale:100}}),updateProductBootstrap:async()=>{},extensionsList:async()=>({ok:true,value:{extensions:[extension]}}),onExtensionsChanged:listener=>{changed=listener;return()=>{}}};
      function Frame(){const theme=useTheme();window.themeSnapshot={preset:theme.themePreset,resolved:theme.resolvedThemePreset,extension:theme.activeExtensionTheme?.id};return <>
        <ChatSplit/>
        <ShellTemplate values={{}} slots={{TitleBar:<TitleBarTemplate values={{}}/>,ActivityBar:<ActivityBarTemplate values={{}}/>,ConfigurationSidebar:<ConfigurationSidebarTemplate values={{knowledgeSidebarDisplay:'block',sidebarWidth:'248px',sbInnerWidth2:'248px',sbBg:'transparent',isSettings:true,setGroups:[{label:'Personal',items:[{name:'Profile'}]}]}}/>,MainSurface:<MainSurfaceTemplate values={{knowledgeSurfaceDisplay:'flex'}} slots={{Content:<ConfigurationTemplate values={{v:{isFormView:true,isSettings:true,setShowBody:true,setTitle:'Profile',setBlocks:[]}}}/>}}/>}}/>
        <div id="theme-controls">{['light','dark','paper','eink','system'].map(preset=><button key={preset} id={'set-'+preset} onClick={()=>theme.setThemePreset(preset)}>{preset}</button>)}
        <button id="set-extension" onClick={()=>theme.setExtensionTheme({extensionId:'forest',themeId:'custom'})}>Extension</button><button id="disable-extension" onClick={()=>changed({extensions:[{...extension,enabled:false}]})}>Disable</button><button id="enable-extension" onClick={()=>changed({extensions:[extension]})}>Enable</button></div>
        {createPortal(<div id="theme-portal" style={{background:'var(--surface-elevated)'}}>Portal title</div>,document.body)}
      </>};createRoot(document.getElementById('root')).render(<ExtensionRegistryProvider><ThemeProvider><Frame/></ThemeProvider></ExtensionRegistryProvider>);`
      await build({
        stdin: { resolveDir: project, loader: 'tsx', contents: source },
        outfile: path.join(artifacts, 'renderer.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        loader: { '.png': 'dataurl' },
        tsconfig: path.join(project, 'tsconfig.json'),
      })
      const entry = (await fsPromises.readFile(path.join(project, 'index.html'), 'utf8'))
        .replace('<script type="module" src="/src/main.tsx"></script>', '<script src="renderer.js"></script>')
        .replace('</head>', '<link rel="stylesheet" href="renderer.css"></head>')
      await fsPromises.writeFile(path.join(artifacts, 'index.html'), entry)
      const runner = `const {app,BrowserWindow,nativeTheme}=require('electron');const fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict');
      app.setPath('userData',${JSON.stringify(path.join(artifacts, 'user-data'))});nativeTheme.themeSource='light';let win,stage='mount';
      const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(check,label)=>{const end=Date.now()+6000;while(Date.now()<end){if(await check())return;await pause(25)}throw new Error(label)};
      const palettes={light:{canvas:'rgb(248, 247, 244)',surface:'rgb(255, 255, 255)',text:'rgb(33, 31, 28)'},dark:{canvas:'rgb(24, 24, 24)',surface:'rgb(31, 31, 31)',text:'rgb(236, 236, 236)'},paper:{canvas:'rgb(245, 240, 230)',surface:'rgb(251, 248, 241)',text:'rgb(37, 37, 33)'},eink:{canvas:'rgb(227, 228, 223)',surface:'rgb(234, 235, 230)',text:'rgb(30, 31, 28)'},custom:{canvas:'rgb(49, 69, 52)',surface:'rgb(65, 89, 69)',text:'rgb(241, 243, 232)'}};
      const timeout=setTimeout(()=>{fs.writeFile(${JSON.stringify(report)},JSON.stringify({error:'theme test timeout',stage})).finally(()=>app.exit(1))},30000);
      app.whenReady().then(async()=>{win=new BrowserWindow({show:false,width:1000,height:700,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});await win.loadFile(${JSON.stringify(path.join(artifacts, 'index.html'))});const js=code=>win.webContents.executeJavaScript(code);
        const settled=async resolved=>until(()=>js('window.themeSnapshot?.resolved==='+JSON.stringify(resolved)+'&&!document.documentElement.classList.contains("hbs-anim")&&document.getAnimations().every(animation=>animation.playState!=="running")'),'Theme did not settle: '+resolved);
        const colors=()=>js('(()=>{const effective=element=>{for(let node=element;node;node=node.parentElement){const color=getComputedStyle(node).backgroundColor;if(color!=="rgba(0, 0, 0, 0)"&&color!=="transparent")return color}return "transparent"};return {canvas:getComputedStyle(document.getElementById("root")).backgroundColor,body:getComputedStyle(document.body).backgroundColor,html:getComputedStyle(document.documentElement).backgroundColor,titlebar:effective(document.querySelector("[data-screen-label=标题栏]")),rail:effective(document.querySelector("[data-screen-label=功能轨]")),sidebar:effective(document.querySelector("[data-surface=knowledge-sidebar]")),surface:getComputedStyle(document.querySelector("[data-surface=knowledge]")).backgroundColor,portal:getComputedStyle(document.getElementById("theme-portal")).color,texture:getComputedStyle(document.getElementById("root")).backgroundImage}})()');
        const check=async(name,resolved=name)=>{stage=name;await settled(resolved);const actual=await colors(),expected=palettes[name];for(const key of ['canvas','body','html','titlebar','rail','sidebar'])assert.equal(actual[key],expected.canvas,name+' '+key);assert.equal(actual.surface,expected.surface,name+' main surface');assert.equal(actual.portal,expected.text,name+' portal foreground');assert.equal(actual.texture!=='none',name==='paper'||name==='custom',name+' canvas texture')};
        const click=id=>js('document.getElementById('+JSON.stringify(id)+').click()');await check('eink');
        for(const preset of ['light','dark','paper','eink']){
          await click('set-'+preset);await check(preset);
          const chat=await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(window.measureChat()))))');
          assert.equal(chat.inert,true);assert.equal(chat.color,palettes[preset].surface);
          assert.ok(chat.before[0]>550 && chat.before[0]<570);
          assert.deepEqual(chat.hidden,chat.before);assert.deepEqual(chat.after,chat.before);
        }
        await click('set-system');await check('light');nativeTheme.themeSource='dark';await check('dark');assert.equal(await js('window.themeSnapshot.preset'),'system');nativeTheme.themeSource='light';await check('light');
        await click('set-extension');await until(()=>js('window.themeSnapshot.extension==="custom"'),'Extension did not load');await check('custom','dark');await click('disable-extension');await check('light');await click('enable-extension');await check('custom','dark');await click('set-eink');await check('eink');
        await fs.writeFile(${JSON.stringify(report)},JSON.stringify({ok:true}));
      }).catch(async error=>{await fs.writeFile(${JSON.stringify(report)},JSON.stringify({error:String(error),stack:error.stack,stage}))}).finally(()=>{clearTimeout(timeout);win?.destroy();app.quit()});`
      await fsPromises.writeFile(path.join(artifacts, 'main.cjs'), runner)
      const environment: NodeJS.ProcessEnv = { ...process.env }
      delete environment.ELECTRON_RUN_AS_NODE
      let failure: unknown
      try {
        await promisify(execFile)(process.execPath, [path.join(artifacts, 'main.cjs')], { cwd: artifacts, env: environment, windowsHide: true, timeout: 35_000 })
      } catch (error) {
        failure = error
      }
      const result = JSON.parse(await fsPromises.readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toEqual({ ok: true })
    } finally {
      if (path.dirname(artifacts) === parent) await fsPromises.rm(artifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 45_000)
})
