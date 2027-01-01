// SPDX-License-Identifier: MPL-2.0

const messages: Readonly<Record<string, readonly [string, string]>> = {
  'marketplace.catalog.001': ['Featured', '精选推荐'],
  'marketplace.catalog.002': ['Coding & Developer Tools', '编程与开发者工具'],
  'marketplace.catalog.003': ['Creative', '创意'],
  'marketplace.catalog.004': ['Cloud Hosting & Deployment', '云托管与部署'],
  'marketplace.catalog.005': ['Productivity & Collaboration', '效率与协作'],
  'marketplace.catalog.006': ['OAuth Sign-In', 'OAuth 登录'],
  'marketplace.catalog.007': [
    'Automatically mounts after installation and guides you through Context7 account sign-in in your browser (unlocks dedicated free quota and private library support).',
    '安装后将自动挂载并引导通过浏览器完成 Context7 账号登录授权（解锁独立免费额度与私有库支持）。',
  ],
  'marketplace.catalog.008': [
    'Help me configure route proxying using the latest version of Next.js',
    '用 Next.js 最新版本帮我配置路由代理',
  ],
  'marketplace.catalog.009': [
    'What is the most idiomatic way to model a many-to-many relation in Prisma?',
    'Prisma 里多对多关系怎么写最规范？',
  ],
  'marketplace.catalog.010': [
    'Look up the latest SSR authentication approach in Supabase Auth',
    '查一下 Supabase Auth 最新的 SSR 鉴权方法',
  ],
  'marketplace.catalog.011': [
    'Connect to the official remote Context7 documentation search service (OAuth authorization)',
    '连接 Context7 官方远程文档检索服务（OAuth 授权）',
  ],
  'marketplace.catalog.012': [
    'Includes the built-in context7-mcp lookup skill to resolve library versions before fetching matching documentation snippets',
    '内置 context7-mcp 检索技能，自动先解析库版本再拉取对应文档片段',
  ],
  'marketplace.catalog.013': [
    'Resolve and match Context7-compatible library IDs and available versions by library or framework name.',
    '按库名称或框架名解析并匹配对应的 Context7 兼容库标识与可用版本。',
  ],
  'marketplace.catalog.014': [
    'Extract up-to-date API references and runnable code examples from version-specific official documentation by query relevance.',
    '按问题相关性从指定版本官方文档中抽取最新 API 说明与可运行代码示例。',
  ],
  'marketplace.catalog.015': [
    'Input:  { libraryId: "/vercel/next.js", query: "app router proxy" }\nOutput: Official documentation snippets and code examples for the matching version',
    'Input:  { libraryId: "/vercel/next.js", query: "app router proxy" }\nOutput: 对应版本的官方文档片段与代码示例',
  ],
  'marketplace.catalog.016': ['No Sign-In · Remote MCP', '免登录 · 远程 MCP'],
  'marketplace.catalog.017': [
    'Standard zero-auth remote MCP service. Connects directly to https://mcp.deepwiki.com/mcp once added so you can immediately query architecture and source docs for any public GitHub repository.',
    '标准免登录远程 MCP 服务，添加后直接连接 https://mcp.deepwiki.com/mcp，可立即查询任意公开 GitHub 仓库的架构与源码文档。',
  ],
  'marketplace.catalog.018': [
    'Use DeepWiki to inspect the core architecture and transport implementation of modelcontextprotocol/typescript-sdk',
    '用 DeepWiki 查一下 modelcontextprotocol/typescript-sdk 的核心架构和传输层实现',
  ],
  'marketplace.catalog.019': [
    'Compare how TanStack Query and SWR implement cache invalidation',
    '帮我对比 TanStack Query 和 SWR 在缓存失效设计上的实现差异',
  ],
  'marketplace.catalog.020': [
    'Look up the lifecycle differences between BrowserWindow and WebContentsView in electron/electron',
    '查一下 electron/electron 里 BrowserWindow 与 WebContentsView 的生命周期区别',
  ],
  'marketplace.catalog.021': ['Standard Remote MCP Service', '标准远程 MCP 服务'],
  'marketplace.catalog.022': [
    'Connects directly to https://mcp.deepwiki.com/mcp for zero-auth wiki structure lookup and source Q&A across public GitHub repositories',
    '直连 https://mcp.deepwiki.com/mcp，免登录检索任意公开 GitHub 仓库的文档结构与源码问答',
  ],
  'marketplace.catalog.023': [
    'Retrieve modular wiki outlines and full architecture documentation for any public GitHub repository.',
    '获取任意公开 GitHub 仓库的模块化 Wiki 目录与完整架构解析文档。',
  ],
  'marketplace.catalog.024': [
    'Ask source-grounded questions about implementation details, call chains, or configuration in a target open-source repository.',
    '围绕目标开源仓库的实现原理、调用链或配置细节直接发起源码级问答。',
  ],
  'marketplace.catalog.025': [
    'Official zero-auth remote MCP service. Connects directly to https://mcp.exa.ai/mcp once added to give any model live web search and clean page extraction.',
    '官方免登录远程 MCP 服务，添加后直接连接 https://mcp.exa.ai/mcp，可立即为任意模型补充实时联网搜索与网页正文提取能力。',
  ],
  'marketplace.catalog.026': [
    'Use Exa to search technical articles from the past week about React Compiler in production and summarize key takeaways',
    '用 Exa 搜索最近一周关于 React Compiler 生产环境实践的技术文章并汇总要点',
  ],
  'marketplace.catalog.027': [
    'Fetch the full text of these technical blog posts and organize them into a structured comparison table',
    '抓取这几篇英文技术博客的完整正文，整理成结构化对比表',
  ],
  'marketplace.catalog.028': [
    'Search recent architecture discussions and major release notes for this open-source project',
    '检索这个开源项目最近的架构演进讨论与大版本发布说明',
  ],
  'marketplace.catalog.029': ['Official Remote MCP Service', '官方远程 MCP 服务'],
  'marketplace.catalog.030': [
    'Connects directly to https://mcp.exa.ai/mcp for zero-auth semantic web search and Markdown content extraction',
    '直连 https://mcp.exa.ai/mcp，免登录提供语义联网搜索与网页 Markdown 正文提取',
  ],
  'marketplace.catalog.031': [
    'Search live web pages, technical docs, blogs, and public company or people profiles by semantic intent.',
    '按语义意图检索全网最新网页、技术文档、博客与公开公司/人物资料。',
  ],
  'marketplace.catalog.032': [
    'Batch-extract full page content from target URLs as clean Markdown.',
    '批量抓取指定 URL 的完整网页内容并转为干净 Markdown。',
  ],
  'marketplace.catalog.033': [
    'Adding this connects to the official Firecrawl remote MCP endpoint (https://mcp.firecrawl.dev/v2/mcp-oauth) and guides you through browser OAuth authorization.',
    '点击添加将连接 Firecrawl 官方远程 MCP 端点（https://mcp.firecrawl.dev/v2/mcp-oauth）并引导通过浏览器完成 OAuth 授权。',
  ],
  'marketplace.catalog.034': [
    'Use Firecrawl to scrape this product homepage and pricing page into a structured feature comparison table',
    '用 Firecrawl 抓取这个产品官网和定价页并整理成结构化功能对比表',
  ],
  'marketplace.catalog.035': [
    'List all subpaths on this docs site with firecrawl_map first, then scrape the core API sections',
    '先用 firecrawl_map 列出这份文档站的所有子路径，再抓取核心 API 章节',
  ],
  'marketplace.catalog.036': [
    'Batch-crawl these public reference pages and distill them into clean Markdown notes',
    '批量爬取这组公开资料页面并提炼成干净的 Markdown 笔记',
  ],
  'marketplace.catalog.037': [
    'Connects directly to https://mcp.firecrawl.dev/v2/mcp-oauth (OAuth) for dynamic page scraping, site mapping, and full-site crawling',
    '直连 https://mcp.firecrawl.dev/v2/mcp-oauth（OAuth 授权），支持动态网页抓取、站点地图与整站爬取',
  ],
  'marketplace.catalog.038': [
    'Convert complex dynamically rendered pages into clean Markdown or structured data for competitive research and doc collection.',
    '将复杂动态渲染网页转为干净 Markdown 或结构化内容，适配竞品调研与文档采集。',
  ],
  'marketplace.catalog.039': [
    'Quickly enumerate site link hierarchies and crawl multiple pages by depth and path rules.',
    '快速枚举目标站点链接结构，并按深度与路径规则批量抓取多页内容。',
  ],
  'marketplace.catalog.040': [
    'Connects by default to the official Figma cloud MCP (https://mcp.figma.com/mcp) with browser OAuth and no desktop app required; to use local Figma Desktop Dev Mode instead, change the URL to http://127.0.0.1:3845/mcp in connection settings.',
    '安装后默认连接 Figma 官方云端 MCP（https://mcp.figma.com/mcp）并通过浏览器完成 OAuth 授权，无需桌面端；如需连本机 Figma Desktop Dev Mode，可在连接配置中将地址改为 http://127.0.0.1:3845/mcp。',
  ],
  'marketplace.catalog.041': [
    'Read the frame hierarchy and design variables from this Figma link and build a React component matching our current styling system',
    '读取这个 Figma 链接里的画板结构与设计变量，按当前项目样式系统还原成 React 组件',
  ],
  'marketplace.catalog.042': [
    'Extract color, font-size, and spacing variable tokens from this Figma file and compare them against existing CSS variables',
    '提取这份 Figma 文件的颜色、字号与间距变量令牌并对照现有 CSS 变量',
  ],
  'marketplace.catalog.043': [
    'Generate a Code Connect mapping for the Button component in our design library and verify its variant states',
    '帮我为设计库里的 Button 组件生成 Code Connect 映射并检查变体状态',
  ],
  'marketplace.catalog.044': ['Official Cloud MCP Service', '官方云端 MCP 服务'],
  'marketplace.catalog.045': [
    'Connects by default to https://mcp.figma.com/mcp (browser OAuth supported) without running the desktop app',
    '默认直连 https://mcp.figma.com/mcp（支持浏览器 OAuth 登录），无需运行桌面端',
  ],
  'marketplace.catalog.046': ['Official Skill Suite', '官方技能套件'],
  'marketplace.catalog.047': [
    'Includes design-to-code, variable token inspection, canvas generation, and Code Connect component mapping workflows',
    '包含设计转代码、变量令牌读取、画布生成与 Code Connect 组件映射规范',
  ],
  'marketplace.catalog.048': [
    'Read layer hierarchies, Auto Layout constraints, styles, and design tokens from a Figma file or node URL.',
    '按 Figma 文件或节点链接读取图层结构、Auto Layout 约束、样式与设计令牌。',
  ],
  'marketplace.catalog.049': [
    'Inspect bound color, typography, radius, and spacing variable definitions to align frontend theme tokens.',
    '获取设计稿中绑定的颜色、字号、圆角与间距变量定义，便于对齐前端主题变量。',
  ],
  'marketplace.catalog.050': [
    'Adding this configures the standard remote Canva MCP URL and guides you through Canva account OAuth in your browser.',
    '点击添加将写入 Canva 标准远程 MCP 地址并引导通过浏览器完成 Canva 账号 OAuth 授权。',
  ],
  'marketplace.catalog.051': [
    'Create a product launch presentation draft in Canva with a cover and 5 key-highlight slides',
    '帮我在 Canva 里新建一份产品发布宣讲 PPT 草稿，包含封面和 5 页核心卖点',
  ],
  'marketplace.catalog.052': [
    'Search recent event poster designs in my account and generate vertical social-media size variants',
    '搜索我账号里最近的活动海报设计，帮我生成竖版社媒尺寸变体',
  ],
  'marketplace.catalog.053': [
    'Generate a promotional graphic from this campaign copy using my brand template',
    '根据这份活动文案套用我的品牌模板生成一张宣传配图',
  ],
  'marketplace.catalog.054': [
    'Connects directly to https://mcp.canva.com/mcp to search, generate, edit, and export Canva designs',
    '直连 https://mcp.canva.com/mcp，检索、生成、编辑与导出 Canva 设计稿',
  ],
  'marketplace.catalog.055': [
    'Generate editable Canva posters, presentations, or social assets matching your topic, aspect ratio, and style.',
    '按主题、比例与风格要求直接生成可编辑的 Canva 海报、演示文稿或社媒素材。',
  ],
  'marketplace.catalog.056': [
    'Search existing designs and brand templates, inspect contents, and export files or edit links.',
    '搜索已有设计稿与品牌模板，查看内容并导出对应格式或编辑链接。',
  ],
  'marketplace.catalog.057': [
    'Adding this connects to the official Miro remote MCP endpoint and completes Miro account OAuth in your browser.',
    '点击添加将连接 Miro 官方远程 MCP 端点并通过浏览器完成 Miro 账号 OAuth 授权。',
  ],
  'marketplace.catalog.058': [
    'Draw a system architecture flowchart on my Miro board based on the service module relationships in this repository',
    '根据当前仓库的服务模块关系，在我的 Miro 白板上画一张系统架构流程图',
  ],
  'marketplace.catalog.059': [
    'Read the sticky notes on this Miro brainstorming board and organize them into a structured requirements list',
    '读取这块 Miro 头脑风暴白板里的便签并整理成结构化需求清单',
  ],
  'marketplace.catalog.060': [
    'Lay out a phased release roadmap and dependency map on the Miro board',
    '在白板上按阶段排出一份新版本发布路线图与依赖关系',
  ],
  'marketplace.catalog.061': [
    'Connects directly to https://mcp.miro.com/ to read and write Miro boards, diagrams, sticky notes, and frames',
    '直连 https://mcp.miro.com/，读写 Miro 白板、流程图、便签与结构化框架',
  ],
  'marketplace.catalog.062': [
    'Read sticky notes, frames, connectors, and docs on a board to turn workshop outcomes into specs or code.',
    '读取白板中的便签、框架、连线与文档结构，将讨论沉淀转化为代码或方案。',
  ],
  'marketplace.catalog.063': [
    'Generate architecture diagrams, user-journey flows, and grouped sticky-note cards directly on a board.',
    '直接在白板上生成架构图、用户旅程流程图与分组便签卡片。',
  ],
  'marketplace.catalog.064': [
    'Official zero-auth remote MCP service. Connects directly to https://mcp.excalidraw.com/mcp with no account required to generate hand-drawn diagrams and shareable Excalidraw links.',
    '官方免登录远程 MCP 服务，添加后直接连接 https://mcp.excalidraw.com/mcp，无需账号即可生成手绘风架构图与可分享的 Excalidraw 链接。',
  ],
  'marketplace.catalog.065': [
    'Draw a multi-process IPC and tool-invocation architecture diagram for this project in Excalidraw and export a shareable link',
    '用 Excalidraw 画一张当前项目的多进程 IPC 与工具调用架构图并导出分享链接',
  ],
  'marketplace.catalog.066': [
    'Turn this user registration and payment-callback state machine into a hand-drawn flowchart',
    '把这套用户注册和支付回调状态机画成手绘风流程图',
  ],
  'marketplace.catalog.067': [
    'Sketch a frontend/backend deployment topology marking database, cache, and gateway boundaries',
    '帮我画一张前后端部署拓扑草图，标注数据库、缓存与网关边界',
  ],
  'marketplace.catalog.068': [
    'Connects directly to https://mcp.excalidraw.com/mcp to draw hand-drawn architecture diagrams and export editable share links without sign-in',
    '直连 https://mcp.excalidraw.com/mcp，免登录绘制手绘风架构图并导出可编辑分享链接',
  ],
  'marketplace.catalog.069': [
    'Generate hand-drawn architecture diagrams, flowcharts, and component sketches with live rendering.',
    '按官方元素规范生成手绘风架构图、流程图与组件草图并支持实时渲染。',
  ],
  'marketplace.catalog.070': [
    'Upload generated Excalidraw scenes to excalidraw.com and return ready-to-edit shareable links.',
    '将生成的 Excalidraw 场景上传至 excalidraw.com 并返回可直接打开编辑的分享链接。',
  ],
  'marketplace.catalog.071': [
    'Adding this connects to the official Webflow remote MCP endpoint (https://mcp.webflow.com/mcp) and guides you through browser OAuth authorization.',
    '点击添加将连接 Webflow 官方远程 MCP 端点（https://mcp.webflow.com/mcp）并引导通过浏览器完成 Webflow 账号 OAuth 授权。',
  ],
  'marketplace.catalog.072': [
    'List all sites in my Webflow account and audit the SEO title and meta description on the homepage',
    '列出我 Webflow 账号里的所有站点，并检查官网首页的 SEO 标题与描述配置',
  ],
  'marketplace.catalog.073': [
    'Inspect the Blog CMS collection schema and draft 3 new release-note entries',
    '读取 Blog CMS 集合结构，帮我批量起草并写入 3 篇新版本发布日志条目',
  ],
  'marketplace.catalog.074': [
    'Review marketing landing pages and unpublished drafts to prepare a launch checklist',
    '检查营销落地页的页面列表与未发布草稿，确认无误后准备上线清单',
  ],
  'marketplace.catalog.075': [
    'Connects directly to https://mcp.webflow.com/mcp (OAuth) to manage Webflow sites, pages, and CMS collections',
    '直连 https://mcp.webflow.com/mcp（OAuth 授权），管理 Webflow 站点、页面与 CMS 集合',
  ],
  'marketplace.catalog.076': [
    'List site and page hierarchies, and inspect or update page metadata, custom code, and publish state.',
    '列出站点与页面结构，读取与更新页面元数据、自定义代码及发布状态。',
  ],
  'marketplace.catalog.077': [
    'Inspect CMS schemas and create, update, or batch-manage blog, case-study, and documentation items.',
    '查看 CMS Schema 并创建、更新或批量管理博客、案例与文档条目。',
  ],
  'marketplace.catalog.078': ['No Sign-In · Node.js', '免登录 · Node.js'],
  'marketplace.catalog.079': [
    'Launches npx -y chrome-devtools-mcp@latest locally on demand via standard stdio MCP. Requires Node.js and Google Chrome installed on your machine.',
    '直接通过标准 stdio MCP 配置在本机按需拉起 npx -y chrome-devtools-mcp@latest，需本机已安装 Node.js 与 Chrome 浏览器。',
  ],
  'marketplace.catalog.080': [
    'Open the local preview page and diagnose console errors and failed network requests',
    '打开本地预览页，排查控制台报错和失败的网络请求',
  ],
  'marketplace.catalog.081': [
    'Record an LCP performance trace on the current page and identify the slowest above-the-fold resource',
    '录制当前页面的 LCP 性能追踪并找出首屏最慢的资源',
  ],
  'marketplace.catalog.082': [
    'Audit keyboard focus order and color contrast issues on this modal dialog component',
    '检查这个弹窗组件的无障碍焦点顺序和对比度问题',
  ],
  'marketplace.catalog.083': ['Standard Local MCP Service', '标准本地 MCP 服务'],
  'marketplace.catalog.084': [
    'Runs chrome-devtools-mcp on demand via npx for DOM, Console, Network, and Performance diagnostics',
    '通过 npx 按需运行 chrome-devtools-mcp，支持 DOM、Console、Network 与 Performance 诊断',
  ],
  'marketplace.catalog.085': [
    'Inspect network status codes, response headers, and console logs to pinpoint frontend/backend integration bugs.',
    '抓取页面网络请求状态码、响应头与控制台日志，快速定位前后端联调错误。',
  ],
  'marketplace.catalog.086': [
    'Record real browser load and interaction traces to analyze LCP, long tasks, and layout thrashing.',
    '录制真实浏览器加载与交互性能轨迹，分析 LCP、长任务与重排瓶颈。',
  ],
  'marketplace.catalog.087': [
    'Launches npx -y @playwright/mcp@latest locally on demand via standard stdio MCP. Requires Node.js (>= 20) installed on your machine.',
    '直接通过标准 stdio MCP 配置在本机按需拉起 npx -y @playwright/mcp@latest，需本机已安装 Node.js（>= 20）。',
  ],
  'marketplace.catalog.088': [
    'Open the local dev page with Playwright, walk through the sign-up and sign-in forms, and verify validation messages',
    '用 Playwright 打开本地开发页，走一遍注册与登录表单流程并核对错误提示',
  ],
  'marketplace.catalog.089': [
    'Read the accessibility tree snapshot of the current page and generate a reusable Playwright E2E regression test',
    '读取当前页面的无障碍快照结构，帮我生成可复用的 Playwright E2E 回归测试',
  ],
  'marketplace.catalog.090': [
    'Switch to a mobile viewport, verify click interactions on the navbar and modal, and capture screenshots',
    '切换移动端视口检查这个导航栏和弹窗的点击交互是否正常并截图确认',
  ],
  'marketplace.catalog.091': [
    'Runs @playwright/mcp on demand via npx for deterministic browser automation and regression checks over structured accessibility trees',
    '通过 npx 按需运行 @playwright/mcp，基于结构化无障碍树执行确定性浏览器操作与回归验证',
  ],
  'marketplace.catalog.092': [
    'Open target pages and inspect structured accessibility snapshots to target interactive controls without brittle pixel matching.',
    '打开目标页面并获取结构化无障碍快照，无需纯像素识别即可精准定位交互控件。',
  ],
  'marketplace.catalog.093': [
    'Execute end-to-end clicks, text input, and form submissions, capturing verification screenshots on demand.',
    '执行点击、输入、表单提交等端到端交互操作，并按需抓取页面截图留证。',
  ],
  'marketplace.catalog.094': [
    'Launches npx -y @colbymchenry/codegraph@latest serve --mcp locally on demand via standard stdio MCP (requires Node.js; downloads the platform binary on first run). Run codegraph init (or npx @colbymchenry/codegraph init) once in your target repository to build a local .codegraph/ index.',
    '直接通过标准 stdio MCP 配置在本机按需拉起 npx -y @colbymchenry/codegraph@latest serve --mcp，需本机已安装 Node.js（首次启动会自动下载平台运行包）。使用前请在目标项目目录执行一次 codegraph init（或 npx @colbymchenry/codegraph init）生成本地 .codegraph/ 索引。',
  ],
  'marketplace.catalog.095': [
    'Use CodeGraph to trace the full call chain from request entry to persistence in this repository',
    '用 CodeGraph 梳理当前项目从请求入口到数据持久化的完整调用链',
  ],
  'marketplace.catalog.096': [
    'Analyze callers and blast radius before modifying this core exported function',
    '修改这个核心导出函数之前，先分析它的调用方和影响范围（blast radius）',
  ],
  'marketplace.catalog.097': [
    'Locate which modules implement permission checks and show the key source definitions',
    '帮我快速定位权限校验逻辑分布在哪几个模块，并展示关键源码实现',
  ],
  'marketplace.catalog.098': [
    'Runs @colbymchenry/codegraph serve --mcp on demand via npx for 100% local indexing and cross-file symbol graph queries',
    '通过 npx 按需运行 @colbymchenry/codegraph serve --mcp，100% 本地索引并支持跨文件符号图谱查询',
  ],
  'marketplace.catalog.099': [
    'Returns exact symbol source, cross-file call paths (including dynamic dispatch), and blast-radius analysis in one call across any indexed projectPath.',
    '一次调用返回相关符号的精确源码、跨文件调用路径（含动态分发）及变更影响面分析，支持通过 projectPath 查询任意已建索引的项目。',
  ],
  'marketplace.catalog.100': [
    'Input:  { query: "AuthService loginUser session flow", projectPath: "/path/to/repo" }\nOutput: Symbol source grouped by file, call graph relationships, and impact summary',
    'Input:  { query: "AuthService loginUser session flow", projectPath: "/path/to/repo" }\nOutput: 按文件分组的符号源码、调用关系图与影响面摘要',
  ],
  'marketplace.catalog.101': ['Ready Out of the Box', '即装即用'],
  'marketplace.catalog.102': [
    'Purely local engineering methodology skill pack. Enabled automatically after installation with no account required, suitable for any language or project.',
    '纯本地工程方法论技能包，安装后自动启用，无需账号登录，适用于任意编程语言与项目类型。',
  ],
  'marketplace.catalog.103': [
    'Brainstorm my new feature idea with Superpowers first and produce a step-by-step design doc',
    '我有个新功能想法，先按 Superpowers 帮我做头脑风暴并输出分步设计文档',
  ],
  'marketplace.catalog.104': [
    'Use systematic debugging to find the root cause of this flaky race condition and add a regression unit test',
    '用系统化调试流程定位这个偶发竞态 Bug 的根因并补上回归单测',
  ],
  'marketplace.catalog.105': [
    'Use TDD to write failing tests first, implement this module step by step, and run a code review',
    '用 TDD 方式先写失败测试，再一步步实现这个模块并做代码审查',
  ],
  'marketplace.catalog.106': ['Core Software Engineering Skills', '核心软件工程技能集'],
  'marketplace.catalog.107': [
    'Built-in brainstorming, plan decomposition, test-driven development (TDD), systematic debugging, and code review workflows',
    '内置头脑风暴、方案拆解、测试驱动开发（TDD）、系统化排障与代码审查工作流',
  ],
  'marketplace.catalog.108': [
    'Clarify constraints and boundaries upfront before breaking work into verifiable, low-risk increments.',
    '先厘清约束与边界，再拆出可验证、低风险的增量实施计划。',
  ],
  'marketplace.catalog.109': [
    'Follow reproduction, hypothesis testing, minimal fixes, and test verification to eliminate guesswork.',
    '严格遵循复现、假设验证、最小修复与测试闭环，减少盲改与返工。',
  ],
  'marketplace.catalog.110': [
    'Automatically enables official Gemini API skills and mounts the remote docs MCP with no sign-in required; configure your own API key in application code when calling Gemini models.',
    '安装后自动启用官方 Gemini API 技能并挂载远程文档 MCP，无需账号登录；调用 Gemini 模型接口时在业务代码中配置自己的 API Key 即可。',
  ],
  'marketplace.catalog.111': [
    'Write a stateful multi-turn conversation script using the latest Interactions API',
    '用最新 Interactions API 写一个带状态的多轮对话脚本',
  ],
  'marketplace.catalog.112': [
    'Build low-latency real-time voice streaming and async tool calling with the Gemini Live API',
    '基于 Gemini Live API 实现低延迟实时语音与异步工具调用',
  ],
  'marketplace.catalog.113': [
    'Migrate legacy @google/generative-ai code cleanly to the latest @google/genai SDK',
    '帮我把旧版 @google/generative-ai 代码平滑迁移到最新 @google/genai SDK',
  ],
  'marketplace.catalog.114': ['Official Remote Docs MCP', '官方远程文档 MCP'],
  'marketplace.catalog.115': [
    'Connects directly to gemini-api-docs-mcp.dev for live lookup of current Gemini API and SDK documentation',
    '直连 gemini-api-docs-mcp.dev 实时检索最新 Gemini API 与 SDK 官方文档',
  ],
  'marketplace.catalog.116': ['Official Developer Skills', '官方开发技能集'],
  'marketplace.catalog.117': [
    'Covers gemini-api-dev, gemini-live-api-dev, and multimodal/video/speech generation best practices',
    '覆盖 gemini-api-dev、gemini-live-api-dev 与多模态/视频/语音生成最佳实践',
  ],
  'marketplace.catalog.118': [
    'Search up-to-date Google Gemini API and official SDK documentation and examples by language and scope.',
    '按语言与作用域实时检索 Google Gemini API 与官方 SDK 最新文档和代码示例。',
  ],
  'marketplace.catalog.119': [
    'Input:  { query: "Interactions API streaming", language: "typescript", scope: "sdk" }\nOutput: Current official SDK signatures and runnable examples',
    'Input:  { query: "Interactions API streaming", language: "typescript", scope: "sdk" }\nOutput: 当前官方 SDK 的接口签名与可运行示例',
  ],
  'marketplace.catalog.120': [
    'Fetch full official documentation pages by chunk ID to prevent stale training data and deprecated API hallucinations.',
    '按文档片段 ID 拉取完整官方文档正文，避免旧版训练数据与废弃接口幻觉。',
  ],
  'marketplace.catalog.121': [
    'Official zero-auth remote MCP service. Connects directly to https://developers.openai.com/mcp for live lookup of Responses API, Agents SDK, Realtime API, and OpenAPI specs.',
    '官方免登录远程 MCP 服务，添加后直接连接 https://developers.openai.com/mcp，可实时检索最新 Responses API、Agents SDK、Realtime API 与 OpenAPI 规范。',
  ],
  'marketplace.catalog.122': [
    'Look up the latest streaming tool-call parameters and event payloads in the OpenAI Responses API',
    '查一下 OpenAI Responses API 最新流式工具调用参数和返回事件格式',
  ],
  'marketplace.catalog.123': [
    'Fetch the official OpenAPI specification for /v1/responses and generate TypeScript request types',
    '拉取 /v1/responses 的官方 OpenAPI 规范并生成 TypeScript 请求类型',
  ],
  'marketplace.catalog.124': [
    'Compare use cases and current code examples for the OpenAI Agents SDK and Realtime API',
    '对比 OpenAI Agents SDK 和 Realtime API 的适用场景与最新示例代码',
  ],
  'marketplace.catalog.125': [
    'Connects directly to https://developers.openai.com/mcp for zero-auth lookup of official OpenAI docs and OpenAPI specs',
    '直连 https://developers.openai.com/mcp，免登录检索 OpenAI 官方文档与 OpenAPI 规范',
  ],
  'marketplace.catalog.126': [
    'Search official OpenAI documentation by keyword and fetch full Markdown pages (with section anchor targeting).',
    '按关键词检索 OpenAI 官方文档并拉取完整 Markdown 原文（支持按锚点定位章节）。',
  ],
  'marketplace.catalog.127': [
    'List official OpenAPI endpoints and extract authoritative schemas and language-specific examples.',
    '列出官方 OpenAPI 接口路径并按语言提取权威接口定义与代码示例。',
  ],
  'marketplace.catalog.128': [
    'Official Microsoft zero-auth remote MCP service. Connects directly to https://learn.microsoft.com/api/mcp for live Azure, .NET, TypeScript, VS Code, and Windows documentation.',
    '微软官方免登录远程 MCP 服务，添加后直接连接 https://learn.microsoft.com/api/mcp，可实时检索最新 Azure、.NET、TypeScript、VS Code 与 Windows 官方文档。',
  ],
  'marketplace.catalog.129': [
    'Look up the latest autoscaling configuration and CLI deployment examples for Azure Container Apps',
    '查一下 Azure Container Apps 最新的自动扩缩容配置与 CLI 部署示例',
  ],
  'marketplace.catalog.130': [
    'Search Microsoft Learn for official documentation on the Windows AppContainer sandbox security model',
    '搜索 Microsoft Learn 上关于 Windows AppContainer 沙箱权限模型的官方文档',
  ],
  'marketplace.catalog.131': [
    'Fetch official authentication and streaming code samples for the latest .NET and TypeScript SDKs',
    '帮我拉取最新 .NET / TypeScript SDK 的官方认证与流式调用代码示例',
  ],
  'marketplace.catalog.132': [
    'Connects directly to https://learn.microsoft.com/api/mcp for zero-auth Microsoft and Azure docs and code samples',
    '直连 https://learn.microsoft.com/api/mcp，免登录检索微软与 Azure 官方文档及代码示例',
  ],
  'marketplace.catalog.133': [
    'Search Microsoft and Azure documentation chunks by topic and retrieve full Markdown articles.',
    '按主题检索微软与 Azure 官方文档块，并拉取完整 Markdown 原文。',
  ],
  'marketplace.catalog.134': [
    'Filter official runnable code samples across SDKs, CLIs, and cloud services by programming language.',
    '按编程语言筛选官方 SDK、CLI 与云服务的最新可运行代码示例。',
  ],
  'marketplace.catalog.135': [
    'Official zero-auth remote MCP service for anonymous search across public models, datasets, Daily Papers, and Spaces; for higher rate limits or private repos and Jobs, switch the URL to https://huggingface.co/mcp?login in connection settings.',
    '官方免登录远程 MCP 服务，添加后即可匿名检索公开模型、数据集、每日论文与 Spaces；如需更高额度或访问私有仓库与 Jobs，可在连接配置中将地址改为 https://huggingface.co/mcp?login 完成账号授权。',
  ],
  'marketplace.catalog.136': [
    'Search trending 7B–14B open-weight coding models on Hugging Face and compare parameters and licenses',
    '在 Hugging Face 上搜一下最近热门的 7B–14B 开源代码模型并对比参数与协议',
  ],
  'marketplace.catalog.137': [
    'Check the top multimodal papers on Hugging Face Daily Papers today and summarize their core methods',
    '查看今天 Hugging Face Daily Papers 上热度最高的几篇多模态论文并总结核心方法',
  ],
  'marketplace.catalog.138': [
    'Find public datasets suitable for multilingual RAG evaluation and inspect their README and schema',
    '查找适合中文 RAG 评测的公开数据集并读取其 README 与数据结构说明',
  ],
  'marketplace.catalog.139': [
    'Connects directly to https://huggingface.co/mcp for zero-auth search across open models, datasets, Spaces, Daily Papers, and Hub docs',
    '直连 https://huggingface.co/mcp，免登录检索开源模型、数据集、Spaces、每日论文与 Hub 文档',
  ],
  'marketplace.catalog.140': [
    'Browse and search models, datasets, Spaces, collections, Daily Papers, and repository docs on Hugging Face Hub.',
    '浏览与检索 Hugging Face Hub 上的模型、数据集、Spaces、合集、每日论文与仓库文档内容。',
  ],
  'marketplace.catalog.141': [
    'Inspect account and organization access status for the current session (public search requires no sign-in).',
    '检查当前连接会话的账号与组织访问状态（公开检索默认无需登录）。',
  ],
  'marketplace.catalog.142': ['PAT Required', '需访问令牌 (PAT)'],
  'marketplace.catalog.143': [
    'Configures the official GitHub remote MCP (Authorization: Bearer) and opens the connection dialog. Click "Enter Key" once to save a Fine-grained PAT (stored encrypted in your OS keychain, never written in plaintext). Grant only the minimum permissions needed for target repositories.',
    '添加后将配置 GitHub 官方远程 MCP（Authorization: Bearer）并打开连接窗口，点击「填写密钥」录入一次 Fine-grained PAT（仅保存在系统加密凭据库，不会明文落盘）。建议按需仅勾选目标仓库的最小权限。',
  ],
  'marketplace.catalog.144': ['Create Fine-grained PAT', '创建 Fine-grained PAT'],
  'marketplace.catalog.145': [
    'Select target repositories and minimal permissions, then paste github_pat_... directly without the Bearer prefix.',
    '勾选目标仓库与所需最小权限后复制 github_pat_... 直接粘贴，无需填写 Bearer 前缀。',
  ],
  'marketplace.catalog.146': [
    'List the 10 most recent open Pull Requests in this repository and summarize blocking review comments',
    '列出这个仓库最近 10 个未合并的 Pull Request 并汇总阻塞审查意见',
  ],
  'marketplace.catalog.147': [
    'Inspect failed GitHub Actions workflow logs from today and identify the offending commit',
    '查看今天失败的 GitHub Actions 工作流日志并定位报错提交',
  ],
  'marketplace.catalog.148': [
    'Group open bug issues in this repository by label and recommend triage priorities',
    '帮我按标签整理当前仓库待处理的 Bug Issue 并输出优先级建议',
  ],
  'marketplace.catalog.149': [
    'Connects directly to https://api.githubcopilot.com/mcp/ using Bearer auth backed by a GitHub PAT in the OS keychain',
    '直连 https://api.githubcopilot.com/mcp/，使用系统安全库托管的 GitHub PAT 进行 Bearer 鉴权',
  ],
  'marketplace.catalog.150': [
    'Search code, commit history, branch diffs, and file contents across repositories to align upstream and downstream changes.',
    '跨仓库检索代码、提交历史、分支差异与文件内容，快速对齐上下游实现。',
  ],
  'marketplace.catalog.151': [
    'Read and manage Issues, review PR diffs and comments, and diagnose CI/CD workflow runs.',
    '读取与管理 Issue、审查 PR Diff 与评论、排查 CI/CD 工作流运行状态。',
  ],
  'marketplace.catalog.152': [
    'Adding this connects to the official GitLab remote MCP endpoint (https://gitlab.com/api/v4/mcp) and guides you through browser OAuth authorization.',
    '点击添加将连接 GitLab 官方远程 MCP 端点（https://gitlab.com/api/v4/mcp）并引导通过浏览器完成 GitLab 账号 OAuth 授权。',
  ],
  'marketplace.catalog.153': [
    'List Merge Requests awaiting my review in this GitLab project and summarize key diff risks',
    '列出当前 GitLab 项目中待我评审的 Merge Request 并总结核心 Diff 风险',
  ],
  'marketplace.catalog.154': [
    'Inspect job logs from recently failed GitLab CI/CD pipelines and pinpoint the failure cause',
    '查看最近失败的 GitLab CI/CD Pipeline 作业日志并定位报错原因',
  ],
  'marketplace.catalog.155': [
    'Query high-priority issues by label in this project and generate a sprint triage checklist',
    '按标签检索本项目高优先级 Issue 并生成本迭代排查清单',
  ],
  'marketplace.catalog.156': [
    'Connects directly to https://gitlab.com/api/v4/mcp (OAuth) to manage projects, Merge Requests, Issues, and pipelines',
    '直连 https://gitlab.com/api/v4/mcp（OAuth 授权），管理项目、Merge Request、Issue 与流水线',
  ],
  'marketplace.catalog.157': [
    'Search project code, commits, Merge Request diffs, and review discussion threads.',
    '检索项目代码、提交记录、Merge Request 差异与评审讨论上下文。',
  ],
  'marketplace.catalog.158': [
    'Query and organize team Issues and inspect GitLab CI pipeline status and failed jobs.',
    '查询与整理团队 Issue，排查 GitLab CI 流水线状态与失败作业。',
  ],
  'marketplace.catalog.159': [
    'Purely local skill pack. Enabled automatically after installation with no extra accounts or local daemons required.',
    '纯本地技能包，安装后自动启用，无需额外账号或本机服务。',
  ],
  'marketplace.catalog.160': [
    'Audit the frontend pages in this project and point out places that can upgrade to modern native Web APIs',
    '审查当前项目里的前端页面，指出可以升级为现代原生 Web API 的地方',
  ],
  'marketplace.catalog.161': [
    'Build accessible responsive modals and dropdown menus using native HTML dialog and popover APIs',
    '用现代原生 dialog 与 popover 实现无障碍的响应式弹窗和下拉菜单',
  ],
  'marketplace.catalog.162': [
    'Scaffold a Chrome Extension with a Side Panel following Manifest V3 best practices',
    '按 Manifest V3 最佳实践创建一个带 Side Panel 的 Chrome 扩展骨架',
  ],
  'marketplace.catalog.163': ['Modern Web Best-Practice Skill', '现代 Web 最佳实践技能'],
  'marketplace.catalog.164': [
    'Covers modern HTML/CSS/DOM APIs, forms, accessibility, security, and Core Web Vitals guidance',
    '涵盖现代 HTML/CSS/DOM API、表单、无障碍、安全与 Core Web Vitals 指南',
  ],
  'marketplace.catalog.165': ['Chrome Extension Development Skill', 'Chrome 扩展开发技能'],
  'marketplace.catalog.166': [
    'Includes Manifest V3, Service Worker, Side Panel, and Chrome Web Store review guidelines',
    '内置 Manifest V3、Service Worker、Side Panel 与上架审核规范',
  ],
  'marketplace.catalog.167': [
    'Align with current native browser standards automatically before building pages, dialogs, animations, tables, or CWV fixes.',
    '在编写前端页面、弹窗、动画、表格和性能修复前自动对齐最新原生浏览器标准。',
  ],
  'marketplace.catalog.168': [
    'Provide Manifest V3 architecture, least-privilege permissions, and Chrome Web Store publishing guidance.',
    '提供 Manifest V3 架构、权限最小化与 Chrome Web Store 发布最佳实践。',
  ],
  'marketplace.catalog.169': ['No Sign-In · Android CLI', '免登录 · Android CLI'],
  'marketplace.catalog.170': [
    'Skills take effect immediately on install; install Google\'s official Android CLI (android) locally before running device or build commands.',
    '技能包安装即生效；执行设备与构建命令前，请先在本机安装 Google 官方 Android CLI（android）。',
  ],
  'marketplace.catalog.171': [
    'Check available emulators with Android CLI, boot one, and install and launch the current project',
    '用 Android CLI 检查当前可用的模拟器，启动一台并安装运行当前项目',
  ],
  'marketplace.catalog.172': [
    'Capture a live screenshot and UI view hierarchy from the running Android emulator to debug layout misalignment',
    '抓取当前运行中的 Android 模拟器截屏和 UI 视图层级帮我排查布局错位',
  ],
  'marketplace.catalog.173': [
    'Analyze the packaged APK / AAB artifact breakdown and identify resources and dependencies to slim down',
    '分析打包生成的 APK / AAB 产物结构并指出可以瘦身的资源与依赖',
  ],
  'marketplace.catalog.174': ['Android CLI Skill', 'Android CLI 技能'],
  'marketplace.catalog.175': [
    'Covers project scaffolding, SDK/AVD virtual device management, APK install & debugging, UI inspection, and official docs lookup',
    '覆盖项目初始化、SDK/AVD 虚拟设备管理、APK 安装调试、UI 检查与官方文档检索',
  ],
  'marketplace.catalog.176': [
    'Inspect and configure Android SDK components and create or launch virtual devices via the android CLI.',
    '通过 android CLI 检查与配置 Android SDK 组件、创建并启动虚拟设备。',
  ],
  'marketplace.catalog.177': [
    'Capture live screens and view hierarchies from physical or virtual devices and inspect APK/AAB/AAR artifacts.',
    '抓取真机或模拟器实时画面与视图层级，分析 APK/AAB/AAR 构建产物细节。',
  ],
  'marketplace.catalog.178': [
    'Purely local skill library activated automatically by development task with no account sign-in required.',
    '纯本地技能库，安装后按开发任务自动按需激活，无需账号登录。',
  ],
  'marketplace.catalog.179': [
    'Audit recomposition performance and state hoisting in this Jetpack Compose screen',
    '帮我审计这个 Jetpack Compose 页面的重组性能与状态提升问题',
  ],
  'marketplace.catalog.180': [
    'Upgrade this project to AGP 9 following official migration guidance and resolve incompatible settings',
    '按官方迁移指南把这个项目升级到 AGP 9 并处理不兼容配置',
  ],
  'marketplace.catalog.181': [
    'Analyze this ANR stack trace and R8 ProGuard rules and propose a minimal fix',
    '分析这份 ANR 堆栈和 R8 混淆规则，给出最小修复方案',
  ],
  'marketplace.catalog.182': ['40+ Official Android Skills', '40+ 官方 Android 技能'],
  'marketplace.catalog.183': [
    'Covers Jetpack Compose, Navigation 3, AGP 9, CameraX, R8/ANR performance, security, Play billing, and form factors',
    '涵盖 Jetpack Compose、Navigation 3、AGP 9、CameraX、R8/ANR 性能、安全、Play 与多端形态',
  ],
  'marketplace.catalog.184': [
    'Implement adaptive layouts, XML migrations, performance tuning, and modern navigation using official patterns.',
    '按官方推荐范式实现自适应界面、XML 迁移、性能调优与现代导航架构。',
  ],
  'marketplace.catalog.185': [
    'Assist with AGP upgrades, R8 shrinking analysis, ANR debugging, and Intent/JNI/permission security audits.',
    '辅助完成 AGP 升级、R8 缩减分析、ANR 排障以及 Intent/JNI/权限安全核查。',
  ],
  'marketplace.catalog.186': [
    'Bundled developer skills activate immediately; managing remote account resources prompts Cloudflare OAuth in your browser.',
    '包内开发技能安装即生效；调用远程账户资源管理时将通过浏览器完成 Cloudflare OAuth 授权。',
  ],
  'marketplace.catalog.187': [
    'Design a Cloudflare Worker API backed by a D1 database and KV cache',
    '帮我设计一个带 D1 数据库和 KV 缓存的 Cloudflare Worker API',
  ],
  'marketplace.catalog.188': [
    'Check error logs from the most recent Workers deployment in my account',
    '查看我账号下最近一次 Workers 部署的报错日志',
  ],
  'marketplace.catalog.189': [
    'Write room state management with WebSocket reconnection support using Durable Objects',
    '用 Durable Objects 写一个支持 WebSocket 断线重连的房间状态管理',
  ],
  'marketplace.catalog.190': ['Remote MCP Service', '远程 MCP 服务'],
  'marketplace.catalog.191': [
    'Connects to Cloudflare\'s official hosted MCP to inspect Workers, D1, R2, and deployment status',
    '连接 Cloudflare 官方托管 MCP，查询账号下 Workers、D1、R2 与部署状态',
  ],
  'marketplace.catalog.192': ['Official Developer Skills', '官方开发技能'],
  'marketplace.catalog.193': [
    'Covers Workers, Durable Objects, D1, KV, Queues, and Agents best practices',
    '覆盖 Workers、Durable Objects、D1、KV、Queues 与 Agents 最佳实践',
  ],
  'marketplace.catalog.194': [
    'List and inspect edge services, route bindings, live logs, and recent deployment status.',
    '列出与检查边缘服务、路由配置、实时日志及最近构建部署状态。',
  ],
  'marketplace.catalog.195': [
    'Assist with authoring migration scripts, verifying bindings, and troubleshooting edge storage I/O.',
    '辅助编写迁移脚本、检查绑定配置并排查边缘存储读写异常。',
  ],
  'marketplace.catalog.196': [
    'Skills work out of the box; inspecting live projects and deployment logs requires Vercel account authorization.',
    '技能包即装即用；访问线上项目与部署日志时需完成 Vercel 账号授权。',
  ],
  'marketplace.catalog.197': [
    'Check why my latest Vercel preview deployment failed to build',
    '检查我最近一次 Vercel 预览部署为什么构建失败',
  ],
  'marketplace.catalog.198': [
    'Convert this Next.js route handler to stream responses with the AI SDK',
    '帮我把当前 Next.js 接口改造成 AI SDK 流式输出',
  ],
  'marketplace.catalog.199': [
    'Optimize the build cache configuration for this Turborepo monorepo',
    '优化这个 Turborepo 仓库的构建缓存配置',
  ],
  'marketplace.catalog.200': [
    'Query Vercel projects, environment variables, and build/runtime logs',
    '查询 Vercel 项目列表、环境变量与构建/运行日志',
  ],
  'marketplace.catalog.201': ['Engineering Skill Suite', '工程技能集'],
  'marketplace.catalog.202': [
    'Covers official implementation patterns for Next.js, Vercel AI SDK, and Turborepo',
    '涵盖 Next.js、Vercel AI SDK 与 Turborepo 的官方实现规范',
  ],
  'marketplace.catalog.203': [
    'Fetch build logs, deployment states, and domain configurations across preview and production environments.',
    '拉取预览与生产环境的构建日志、部署状态和域名配置信息。',
  ],
  'marketplace.catalog.204': [
    'Provide up-to-date engineering templates for App Router, streaming tool calls, and cache invalidation.',
    '提供 App Router、流式工具调用与缓存失效策略的最新工程模板。',
  ],
  'marketplace.catalog.205': [
    'Bundled developer skills take effect immediately and mount the official remote Supabase MCP; accessing live projects and databases completes Supabase OAuth in your browser.',
    '包内开发技能安装即生效；同时自动挂载官方远程 Supabase MCP，访问线上项目与数据库时通过浏览器完成 Supabase OAuth 授权。',
  ],
  'marketplace.catalog.206': [
    'Design a Postgres schema and strict RLS policies for a multi-tenant workspace',
    '帮我为多租户工作区设计 Postgres 表结构和严谨的 RLS 策略',
  ],
  'marketplace.catalog.207': [
    'Inspect table schemas and the latest migration history in my current Supabase project',
    '查询我当前 Supabase 项目的表结构与最近一次迁移记录',
  ],
  'marketplace.catalog.208': [
    'Audit this Supabase SSR auth middleware for cookie refresh bugs',
    '检查这段 Supabase SSR 鉴权中间件有没有 Cookie 刷新漏洞',
  ],
  'marketplace.catalog.209': [
    'Connects directly to https://mcp.supabase.com/mcp to manage projects, run read-only queries, and inspect schemas and logs',
    '直连 https://mcp.supabase.com/mcp，管理项目、执行只读查询、查看表结构与日志',
  ],
  'marketplace.catalog.210': ['Official Skill Pack', '官方技能集'],
  'marketplace.catalog.211': [
    'Covers Postgres schema modeling, RLS tenant isolation, SSR Auth, Realtime, and Edge Functions',
    '覆盖 Postgres Schema 建模、RLS 权限隔离、SSR Auth、Realtime 与 Edge Functions',
  ],
  'marketplace.catalog.212': [
    'Inspect table schemas, migration states, security advisors, and Edge Function logs over remote MCP.',
    '通过远程 MCP 检查表结构、迁移状态、安全顾问与 Edge Functions 运行日志。',
  ],
  'marketplace.catalog.213': [
    'Verify index performance, policy pushdown, and row-level security boundaries to prevent accidental full-table exposure.',
    '自动核查索引性能、策略下推以及行级安全边界，避免误放行全表读写。',
  ],
  'marketplace.catalog.214': [
    'This plugin still uses firebase-tools@15.32.1. Do not run firebase_init in existing projects. It may overwrite local security rules even when no new rules are provided. Back up your files and confirm the plugin uses 15.39.0 or later before initializing. Skills work immediately. MCP requires Node.js. Run firebase login before accessing cloud projects.',
    '此插件仍使用 firebase-tools@15.32.1。已有项目请勿运行 firebase_init，即使未提供新规则，也可能覆盖本地安全规则文件。请先备份，确认插件实际使用 15.39.0 或更高版本后再初始化。技能可直接使用。MCP 需要 Node.js，访问云项目前请运行 firebase login。',
  ],
  'marketplace.catalog.215': [
    'Audit Firestore security rules in this project and enforce least-privilege multi-tenant checks',
    '审计当前项目的 Firestore 安全规则并补齐多租户最小权限校验',
  ],
  'marketplace.catalog.216': [
    'Configure Firebase Auth sign-in integration and set up the local Emulator Suite',
    '帮我配置 Firebase Auth 登录集成并搭建本地 Emulator 联调环境',
  ],
  'marketplace.catalog.217': [
    'Review this Cloud Functions trigger and Firebase Hosting rewrite configuration',
    '检查这个 Cloud Functions 触发器与 Firebase Hosting 重写路由配置',
  ],
  'marketplace.catalog.218': ['Official Local MCP Service', '官方本地 MCP 服务'],
  'marketplace.catalog.219': [
    'Includes firebase-tools mcp to manage Firebase projects, Firestore, Auth, and deployment status',
    '内置 firebase-tools mcp，管理 Firebase 项目、Firestore、Auth 与部署状态',
  ],
  'marketplace.catalog.220': [
    'Covers Firestore modeling, security rule audits, Firebase Auth, Cloud Functions, and Hosting practices',
    '覆盖 Firestore 建模、安全规则审计、Firebase Auth、Functions 与 Hosting 实践',
  ],
  'marketplace.catalog.221': [
    'Inspect collection structures and author or audit Firestore and Storage security rule boundaries.',
    '检查集合结构、生成并审计 Firestore 与 Storage 安全规则边界。',
  ],
  'marketplace.catalog.222': [
    'Manage Firebase project configuration, Auth integration, and Functions/Hosting release workflows.',
    '管理 Firebase 项目配置、身份认证集成与云函数/托管发布流程。',
  ],
  'marketplace.catalog.223': [
    'Adding this connects to the official Netlify remote MCP endpoint and completes Netlify account OAuth in your browser.',
    '点击添加将连接 Netlify 官方远程 MCP 端点并通过浏览器完成 Netlify 账号 OAuth 授权。',
  ],
  'marketplace.catalog.224': [
    'List sites in my Netlify account and inspect logs from the latest failed build',
    '列出我 Netlify 账号下的站点并查看最近一次构建失败的日志',
  ],
  'marketplace.catalog.225': [
    'Check environment variables and redirect rules configured for this site',
    '帮我检查这个站点的环境变量和重定向规则配置',
  ],
  'marketplace.catalog.226': [
    'Create a new Netlify Edge Function and verify its route matching rules',
    '创建一个新的 Netlify Edge Function 并核对路由匹配规则',
  ],
  'marketplace.catalog.227': [
    'Connects directly to https://netlify-mcp.netlify.app/mcp to manage sites, deploys, env vars, and function logs',
    '直连 https://netlify-mcp.netlify.app/mcp，管理站点、部署、环境变量与函数日志',
  ],
  'marketplace.catalog.228': [
    'List sites and trigger or inspect deploy statuses and detailed build output logs.',
    '查询站点列表、触发或检查部署状态与详细构建输出日志。',
  ],
  'marketplace.catalog.229': [
    'Inspect and verify project environment variables, forms, custom domains, and edge functions.',
    '查看与核对项目环境变量、表单、域名及边缘函数配置。',
  ],
  'marketplace.catalog.230': [
    'Adding this connects to the official Neon remote MCP endpoint and completes Neon account OAuth in your browser.',
    '点击添加将连接 Neon 官方远程 MCP 端点并通过浏览器完成 Neon 账号 OAuth 授权。',
  ],
  'marketplace.catalog.231': [
    'List Postgres projects and active database branches in my Neon account',
    '列出我 Neon 账号里的 Postgres 项目与当前分支状态',
  ],
  'marketplace.catalog.232': [
    'Create an ephemeral database branch and test this SQL migration for table locks or compatibility issues',
    '创建一个临时数据库分支，测试这份 SQL 迁移脚本有没有锁表或兼容问题',
  ],
  'marketplace.catalog.233': [
    'Analyze the execution plan for this slow query and recommend appropriate indexes',
    '帮我分析这条慢查询的执行计划并建议合适索引',
  ],
  'marketplace.catalog.234': [
    'Connects directly to https://mcp.neon.tech/mcp to manage Serverless Postgres projects, branches, and safe migrations',
    '直连 https://mcp.neon.tech/mcp，管理 Serverless Postgres 项目、分支与安全迁移',
  ],
  'marketplace.catalog.235': [
    'List and create isolated database branches to validate schema changes without touching production.',
    '列出与创建隔离的数据库分支，在不影响生产库的前提下验证 Schema 变更。',
  ],
  'marketplace.catalog.236': [
    'Run read-only diagnostic queries, inspect EXPLAIN plans, and craft safe incremental migrations.',
    '执行只读排查查询、检查执行计划并生成安全的增量迁移方案。',
  ],
  'marketplace.catalog.237': ['API Key Required', '需访问令牌 (API Key)'],
  'marketplace.catalog.238': [
    'Configures the official Render remote MCP (Authorization: Bearer) and opens the connection dialog. Click "Enter Key" once to save your Render API Key (stored encrypted in your OS keychain, never written in plaintext).',
    '添加后将配置 Render 官方远程 MCP（Authorization: Bearer）并打开连接窗口，点击「填写密钥」录入一次 Render API Key（仅保存在系统加密凭据库，不会明文落盘）。',
  ],
  'marketplace.catalog.239': ['Create Render API Key', '创建 Render API Key'],
  'marketplace.catalog.240': [
    'Create an API key in Render Account Settings and paste rnd_... directly without the Bearer prefix.',
    '在 Render 账户设置中创建 API Key 后复制 rnd_... 直接粘贴，无需填写 Bearer 前缀。',
  ],
  'marketplace.catalog.241': [
    'List all live services in my Render account and check recent build or runtime error logs',
    '列出我 Render 账号下所有线上服务，检查最近一次构建或运行报错日志',
  ],
  'marketplace.catalog.242': [
    'Inspect CPU and memory metric trends for our production API service and identify high-latency windows',
    '查看生产 API 服务的 CPU/内存指标趋势并定位高延迟时段',
  ],
  'marketplace.catalog.243': [
    'Check the status and connection parameters of my Render Postgres instance',
    '检查我的 Render Postgres 实例状态与连接参数配置',
  ],
  'marketplace.catalog.244': [
    'Connects directly to https://mcp.render.com/mcp using an OS-keychain API key to manage services, logs, and databases',
    '直连 https://mcp.render.com/mcp，使用系统安全库托管的 API Key 管理服务、日志与数据库',
  ],
  'marketplace.catalog.245': [
    'List hosted services and deploy history, and stream build or runtime logs to diagnose live incidents.',
    '列出托管服务与部署历史，拉取实时构建与运行日志定位线上异常。',
  ],
  'marketplace.catalog.246': [
    'Query service resource metrics, environment variables, and managed Postgres / Key Value instance states.',
    '查询服务资源指标、环境变量配置以及托管 Postgres/Key Value 实例状态。',
  ],
  'marketplace.catalog.247': [
    'Connecting to the remote Stripe MCP guides you through Stripe OAuth authorization.',
    '连接远程 Stripe MCP 时将引导完成 Stripe OAuth 授权。',
  ],
  'marketplace.catalog.248': [
    'Integrate Stripe Checkout subscription billing and handle renewal and cancellation webhooks',
    '帮我接入 Stripe Checkout 订阅计费并处理续费与取消 Webhook',
  ],
  'marketplace.catalog.249': [
    'Review this webhook signature verification and idempotent retry logic for edge cases',
    '核对这段 Webhook 验签和幂等重试逻辑有没有隐患',
  ],
  'marketplace.catalog.250': [
    'Migrate legacy Charges API calls cleanly to PaymentIntents',
    '帮我把旧版 Charges API 平滑迁移到 PaymentIntents',
  ],
  'marketplace.catalog.251': [
    'Connects to mcp.stripe.com to search current billing API docs and inspect test-mode objects',
    '连接 mcp.stripe.com 检索最新计费 API 文档并查看测试环境对象',
  ],
  'marketplace.catalog.252': ['Official Integration Skills', '官方集成技能'],
  'marketplace.catalog.253': [
    'Covers Checkout, subscription lifecycles, webhook signature verification, and API version upgrades',
    '涵盖 Checkout、订阅生命周期、Webhook 验签与 API 版本升级实践',
  ],
  'marketplace.catalog.254': [
    'Look up payment, subscription, invoice, and Connect integration patterns for the current API version.',
    '查询当前 API 版本的支付、订阅、发票和 Connect 集成规范。',
  ],
  'marketplace.catalog.255': [
    'Inspect customers, prices, PaymentIntents, and event streams in your test environment.',
    '辅助核对测试环境中的客户、价格方案、支付意图与事件流水。',
  ],
  'marketplace.catalog.256': [
    'Adding this connects to the official PayPal remote MCP endpoint (https://mcp.paypal.com/mcp) and guides you through browser OAuth authorization.',
    '点击添加将连接 PayPal 官方远程 MCP 端点（https://mcp.paypal.com/mcp）并引导通过浏览器完成 PayPal 账号 OAuth 授权。',
  ],
  'marketplace.catalog.257': [
    'Query PayPal transactions and order statuses from the past 7 days and summarize refund anomalies',
    '查询最近 7 天的 PayPal 交易与订单状态并汇总退款异常',
  ],
  'marketplace.catalog.258': [
    'Draft an itemized PayPal invoice and verify tax fields',
    '帮我起草一张包含项目明细的 PayPal 发票草稿并核对税率字段',
  ],
  'marketplace.catalog.259': [
    'Review this server-side order creation and webhook verification code against the PayPal Orders v2 API',
    '结合 PayPal Orders v2 API 帮我检查这段服务端下单与回调验签代码',
  ],
  'marketplace.catalog.260': [
    'Connects directly to https://mcp.paypal.com/mcp (OAuth) to inspect orders, invoices, subscriptions, and transactions',
    '直连 https://mcp.paypal.com/mcp（OAuth 授权），查询订单、发票、订阅与交易流水',
  ],
  'marketplace.catalog.261': [
    'Query order and transaction records, and create or manage customer invoices and payment links.',
    '查询订单与交易记录，创建与管理客户发票和收款链接。',
  ],
  'marketplace.catalog.262': [
    'Inspect subscription plans, billing cycles, and dispute context to assist support and reconciliation.',
    '查看订阅计划、账单周期与争议工单上下文，辅助客服与对账排查。',
  ],
  'marketplace.catalog.263': [
    'Sign in to your Sentry account in the browser after installation to access authorized organizations and project issues.',
    '安装后通过浏览器登录 Sentry 账号即可访问有权限的组织与项目错误记录。',
  ],
  'marketplace.catalog.264': [
    'Fetch the top 5 highest-volume new Sentry issues today and group them by root cause',
    '拉取今天新增报错次数最多的 5 个 Sentry Issue 并归类根因',
  ],
  'marketplace.catalog.265': [
    'Analyze this Sentry stack trace against our repository source and propose a minimal fix',
    '结合当前仓库代码分析这个 Sentry 堆栈报错并给出最小修复',
  ],
  'marketplace.catalog.266': [
    'Compare the last two releases to check for newly introduced error regressions',
    '对比最近两个发布版本有没有新引入的异常回归',
  ],
  'marketplace.catalog.267': [
    'Connects directly to Sentry organizations and projects to inspect issue details, stack frames, and releases',
    '直连 Sentry 组织与项目，读取 Issue 详情、堆栈帧与 Release 记录',
  ],
  'marketplace.catalog.268': ['Incident Triage Skills', '故障排查技能'],
  'marketplace.catalog.269': [
    'Correlates production error context with local source code to pinpoint root causes and verify fixes',
    '将线上报错上下文与本地源码联动，辅助定位根因并验证回归',
  ],
  'marketplace.catalog.270': [
    'Retrieve full exception stack traces, breadcrumbs, and affected user counts by project, environment, or Issue ID.',
    '按项目、环境或 Issue ID 检索完整异常堆栈、面包屑日志与影响用户数。',
  ],
  'marketplace.catalog.271': [
    'Compare error rates before and after releases to isolate regressions quickly.',
    '核对版本发布前后的错误率变化，快速定位引入回归的改动范围。',
  ],
  'marketplace.catalog.272': [
    'Adding this connects to the official PostHog remote MCP endpoint and completes PostHog account OAuth in your browser.',
    '点击添加将连接 PostHog 官方远程 MCP 端点并通过浏览器完成 PostHog 账号 OAuth 授权。',
  ],
  'marketplace.catalog.273': [
    'Query conversion funnel metrics from sign-up to first core action over the past 7 days',
    '查一下过去 7 天新用户注册到首次核心操作完成的转化漏斗数据',
  ],
  'marketplace.catalog.274': [
    'List active Feature Flags in the current project and verify rollout percentages',
    '列出当前项目里开启中的 Feature Flags 并核对灰度百分比',
  ],
  'marketplace.catalog.275': [
    'Fetch the fastest-growing frontend error events recently and trace their cause in code',
    '拉取最近新增频率最高的几条前端错误事件并结合代码定位原因',
  ],
  'marketplace.catalog.276': [
    'Connects directly to https://mcp.posthog.com/mcp to query analytics, funnels, Feature Flags, and error tracking',
    '直连 https://mcp.posthog.com/mcp，查询埋点分析、漏斗、Feature Flag 与错误追踪',
  ],
  'marketplace.catalog.277': [
    'Run product analytics queries by event, time window, and properties to derive retention and funnel insights.',
    '按事件、时间窗与属性运行产品分析查询，直接得出留存与漏斗结论。',
  ],
  'marketplace.catalog.278': [
    'Inspect and manage feature flag rollouts, A/B experiment variants, and release impact.',
    '查看与管理灰度开关配置、A/B 实验分组与发布影响。',
  ],
  'marketplace.catalog.279': [
    'Official Apache-2.0 open-source skill collection activated automatically by task with no sign-in required. Document generation and conversion scripts (PDF/DOCX/PPTX/XLSX) use your local Python or Node.js runtime.',
    '官方 Apache-2.0 开源技能合集，安装后按任务自动按需激活，无需账号登录。文档生成与编辑技能（PDF/DOCX/PPTX/XLSX）在执行格式转换脚本时依赖本机 Python 或 Node.js 环境。',
  ],
  'marketplace.catalog.280': [
    'Turn this Markdown proposal into a polished Word (.docx) or PowerPoint (.pptx) presentation',
    '帮我把这份 Markdown 方案整理成排版精致的 Word (.docx) 或 PowerPoint (.pptx) 汇报文档',
  ],
  'marketplace.catalog.281': [
    'Extract tabular data from this PDF into an Excel (.xlsx) workbook with summary formulas',
    '提取这份 PDF 里的表格数据并生成带公式汇总的 Excel (.xlsx) 工作簿',
  ],
  'marketplace.catalog.282': [
    'Redesign this landing page with the frontend-design skill to remove boilerplate styling and establish strong visual hierarchy',
    '按 frontend-design 技能重做这个落地页，去掉模板感并建立鲜明的视觉层次',
  ],
  'marketplace.catalog.283': ['Office Document Skill Suite', '办公文档处理技能套件'],
  'marketplace.catalog.284': [
    'Built-in creation, parsing, layout, and validation workflows for PDF, Word (.docx), PowerPoint (.pptx), and Excel (.xlsx)',
    '内置 PDF、Word (.docx)、PowerPoint (.pptx) 与 Excel (.xlsx) 的创建、解析、排版与校验流程',
  ],
  'marketplace.catalog.285': ['Frontend Design & Engineering Skills', '前端设计与工程技能集'],
  'marketplace.catalog.286': [
    'Includes official frontend-design, doc-coauthoring, canvas-design, mcp-builder, and webapp-testing skills',
    '涵盖 frontend-design、doc-coauthoring、canvas-design、mcp-builder 与 webapp-testing 等官方技能',
  ],
  'marketplace.catalog.287': [
    'Systematically generate, edit, extract tables and forms, and verify visual formatting across Office and PDF files.',
    '系统化生成、编辑、提取表格与表单，并核查 Office 与 PDF 文档的排版质量。',
  ],
  'marketplace.catalog.288': [
    'Elevate frontend visual craft and typography while verifying interactive behavior with automation scripts.',
    '提升前端界面设计辨识度与排版质感，并配合自动化脚本验收交互细节。',
  ],
  'marketplace.catalog.289': [
    'Adding this connects to the official Atlassian remote MCP endpoint and completes Atlassian account OAuth in your browser.',
    '点击添加将连接 Atlassian 官方远程 MCP 端点并通过浏览器完成 Atlassian 账号 OAuth 授权。',
  ],
  'marketplace.catalog.290': [
    'List open Jira issues assigned to me in the current Sprint grouped by priority',
    '列出当前 Sprint 里分配给我的未关闭 Jira Issue 并按优先级汇总',
  ],
  'marketplace.catalog.291': [
    'Search Confluence for the auth module design doc and verify implementation details against current code',
    '在 Confluence 里搜索认证模块的设计文档，对照当前代码核对实现细节',
  ],
  'marketplace.catalog.292': [
    'Draft a Jira bug comment summarizing this fix and update the issue status',
    '根据本次修复内容生成一份 Jira 缺陷单评论并更新对应状态',
  ],
  'marketplace.catalog.293': [
    'Connects directly to https://mcp.atlassian.com/v1/mcp to read and write Jira and Confluence content on authorized sites',
    '直连 https://mcp.atlassian.com/v1/mcp，读写授权站点内的 Jira 与 Confluence 内容',
  ],
  'marketplace.catalog.294': [
    'Search tasks and bugs with JQL or keywords, create subtasks, and sync development progress.',
    '使用 JQL 或关键词搜索任务与缺陷单，创建子任务并同步开发进展。',
  ],
  'marketplace.catalog.295': [
    'Search and read team PRDs, technical specs, and runbooks to ground implementation and code reviews.',
    '检索并读取团队 PRD、技术方案与运行手册，辅助编码与评审。',
  ],
  'marketplace.catalog.296': [
    'Adding this configures the standard remote Linear MCP URL and guides you through browser OAuth authorization.',
    '点击添加将直接写入 Linear 标准远程 MCP 地址并引导通过浏览器完成 OAuth 授权。',
  ],
  'marketplace.catalog.297': [
    'List high-priority Linear issues assigned to me in the current cycle',
    '列出当前迭代周期里分配给我的高优先级 Linear Issue',
  ],
  'marketplace.catalog.298': [
    'Break this requirements doc into actionable subtasks in Linear',
    '根据这个需求文档在 Linear 里拆成可执行的子任务',
  ],
  'marketplace.catalog.299': [
    'Post a summary comment of this bug fix to the corresponding Linear issue',
    '把这个 Bug 修复的改动总结同步评论到对应的 Linear 单里',
  ],
  'marketplace.catalog.300': [
    'Connects directly to Linear\'s official https://mcp.linear.app/mcp to read and write Issues, Projects, Cycles, and comments',
    '直连 Linear 官方托管的 https://mcp.linear.app/mcp，读写 Issue、Project、Cycle 与评论',
  ],
  'marketplace.catalog.301': [
    'Query issue details and linked context by assignee, state, label, and cycle.',
    '按负责人、状态、标签与迭代周期检索 Issue 详情与关联上下文。',
  ],
  'marketplace.catalog.302': [
    'Break down subtasks, update states, and post implementation summaries directly from your dev flow.',
    '在开发流中直接拆分子任务、更新状态并记录实现摘要。',
  ],
  'marketplace.catalog.303': [
    'Complete Notion account and page-scope authorization in your browser before accessing workspace pages.',
    '访问工作区页面前需在浏览器中完成 Notion 账号及页面范围授权。',
  ],
  'marketplace.catalog.304': [
    'Search my Notion workspace for last week\'s product review notes and summarize action items',
    '在我的 Notion 知识库里搜一下上周的产品评审纪要并总结待办',
  ],
  'marketplace.catalog.305': [
    'Read this technical spec in Notion and check which items remain unimplemented in our codebase',
    '读取这份技术方案文档，对照当前代码检查还有哪些未实现项',
  ],
  'marketplace.catalog.306': [
    'Record today\'s API changes as structured entries in our Notion database',
    '把今天完成的接口变更整理成结构化条目写入 Notion 数据库',
  ],
  'marketplace.catalog.307': [
    'Search and read authorized Notion pages, block trees, and structured database entries',
    '检索授权范围内的 Notion 页面、块内容与结构化数据库条目',
  ],
  'marketplace.catalog.308': ['Knowledge Base Collaboration Skills', '知识库协同技能'],
  'marketplace.catalog.309': [
    'Built-in workflows for doc lookup, meeting-note synthesis, and structured database writes',
    '内置文档检索、会议纪要整理与数据库规范写入流程',
  ],
  'marketplace.catalog.310': [
    'Search specs, meeting notes, and team conventions across pages and databases with full block structure.',
    '跨页面与数据库检索方案文档、会议记录与团队规范，读取完整结构内容。',
  ],
  'marketplace.catalog.311': [
    'Create or append pages from templates and update database properties and task trackers.',
    '按既有模板创建或追加页面、更新数据库属性与任务记录。',
  ],
  'marketplace.catalog.312': [
    'Adding this connects to the official Airtable remote MCP endpoint (https://mcp.airtable.com/mcp) and guides you through browser OAuth and Base scope authorization.',
    '点击添加将连接 Airtable 官方远程 MCP 端点（https://mcp.airtable.com/mcp）并引导通过浏览器完成 Airtable 账号与目标 Base 范围授权。',
  ],
  'marketplace.catalog.313': [
    'List my authorized Airtable Bases and inspect the schema and high-priority rows of the product roadmap table',
    '列出我授权的 Airtable Bases，查看产品需求表的字段结构与高优先级条目',
  ],
  'marketplace.catalog.314': [
    'Turn this customer feedback summary into structured records in the corresponding Airtable table',
    '把这份客户反馈汇总整理成结构化记录写入对应的 Airtable 数据表',
  ],
  'marketplace.catalog.315': [
    'Filter Blocked tasks for this week and group the report by owner',
    '筛选本周状态为 Blocked 的任务记录并按负责人分组汇报',
  ],
  'marketplace.catalog.316': [
    'Connects directly to https://mcp.airtable.com/mcp (OAuth) to read and write Airtable bases, schemas, and record comments',
    '直连 https://mcp.airtable.com/mcp（OAuth 授权），读写 Airtable 多维表格、字段结构与记录评论',
  ],
  'marketplace.catalog.317': [
    'List authorized Bases, tables, and field definitions to align structured schemas accurately.',
    '列出授权工作区下的 Base、数据表与字段类型定义，准确对齐数据结构。',
  ],
  'marketplace.catalog.318': [
    'Filter, batch-insert, or update structured records and linked comments.',
    '按条件检索、批量新增或更新结构化记录与关联评论。',
  ],
  'marketplace.catalog.319': [
    'Adding this connects to the official Zapier remote MCP endpoint (https://mcp.zapier.com/api/v1/connect) with browser OAuth; select which app actions to expose to AI at mcp.zapier.com.',
    '点击添加将连接 Zapier 官方远程 MCP 端点（https://mcp.zapier.com/api/v1/connect）并引导通过浏览器完成 Zapier OAuth 授权；在 mcp.zapier.com 勾选要开放给 AI 的应用动作即可。',
  ],
  'marketplace.catalog.320': [
    'Check my unread priority emails today via Zapier and sync key action items to my task list',
    '通过 Zapier 查看我今天未读的重要邮件并把关键待办同步到任务列表',
  ],
  'marketplace.catalog.321': [
    'Post this release announcement to the target Slack channel via Zapier and update CRM notes',
    '把这份版本发布公告通过 Zapier 转发到指定 Slack 频道并更新 CRM 备注',
  ],
  'marketplace.catalog.322': [
    'Inspect the automation actions enabled in my Zapier MCP and chain a cross-app workflow',
    '检查我在 Zapier MCP 里已启用的自动化动作，帮我串起一条跨应用工作流',
  ],
  'marketplace.catalog.323': ['Official Remote MCP Bridge', '官方远程 MCP 桥接服务'],
  'marketplace.catalog.324': [
    'Connects directly to https://mcp.zapier.com/api/v1/connect (OAuth) to invoke cross-app actions you enable in Zapier',
    '直连 https://mcp.zapier.com/api/v1/connect（OAuth 授权），按需调用你在 Zapier 开放的跨应用动作',
  ],
  'marketplace.catalog.325': [
    'Invoke 8,000+ external app actions (email, calendar, Slack, CRM, and more) authorized in Zapier.',
    '统一调用在 Zapier 授权开放的 8,000+ 外部应用动作（邮件、日历、Slack、CRM 等）。',
  ],
  'marketplace.catalog.326': [
    'Toggle individual read/write app actions in the Zapier console for fine-grained least-privilege control.',
    '可在 Zapier 控制台精细控制每个应用的读写动作开关，按需授权更安全。',
  ],
  'marketplace.catalog.327': [
    'Adding this connects to the official ClickUp remote MCP endpoint and completes ClickUp account OAuth in your browser.',
    '点击添加将连接 ClickUp 官方远程 MCP 端点并通过浏览器完成 ClickUp 账号 OAuth 授权。',
  ],
  'marketplace.catalog.328': [
    'Check my ClickUp tasks due this week sorted by urgency',
    '查看我本周在 ClickUp 里即将到期的任务并按紧急程度排序',
  ],
  'marketplace.catalog.329': [
    'Break this launch checklist into ClickUp tasks under the corresponding list',
    '把这份上线清单拆解成 ClickUp 任务并挂到对应列表下',
  ],
  'marketplace.catalog.330': [
    'Summarize the latest decisions in this task\'s comment thread and update its status',
    '总结这个任务评论区里的最新决策并更新任务状态',
  ],
  'marketplace.catalog.331': [
    'Connects directly to https://mcp.clickup.com/mcp to read and write ClickUp tasks, docs, lists, and comments',
    '直连 https://mcp.clickup.com/mcp，读写 ClickUp 任务、文档、列表与评论',
  ],
  'marketplace.catalog.332': [
    'Search tasks across spaces, folders, and lists, and create, assign, or update task statuses.',
    '按空间、文件夹与列表检索任务，快速新建、分配负责人与更新状态。',
  ],
  'marketplace.catalog.333': [
    'Read task discussions and workspace docs to bring collaboration context straight into your session.',
    '读取任务讨论与工作区文档，将协作上下文直接带入当前会话。',
  ],
}

function language(index: 0 | 1): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(messages).map(([key, value]) => [key, value[index]]),
  )
}

export const EN_US_MARKETPLACE_CATALOG_MESSAGES = language(0)
export const ZH_CN_MARKETPLACE_CATALOG_MESSAGES = language(1)
