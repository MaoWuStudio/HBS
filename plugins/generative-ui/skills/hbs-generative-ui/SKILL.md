---
name: hbs-generative-ui
description: 在对话中使用 publish_ui 创作离线沙箱化的交互视图（交互画板、演示台、动态可视化、可调参模拟器、智能看板与可操作 UI 原型预览；支持 React .tsx/.jsx + .css + lucide-react 离线打包、自适应四套主题与状态持久化）。
---

# HBS 交互视图指南（hbs-generative-ui）

用于在当前对话中通过 `publish_ui` 交付离线、强沙箱隔离、自适应四套主题的可操作**交互视图**（涵盖用户口语常说的交互画板、交互演示台、交互可视化、智能看板、智能面板、画布 / Canvas、交互预览或参数模拟器），且**绝不污染用户业务工作区**。

## 一、何时使用与附属指南路由

1. **静态对比、结构与流程**：普通二维对比直接用 Markdown 表格；固定拓扑、时序图、状态机直接用 Mermaid，**不要**为纯静态内容生成卡片。
2. **修改用户项目代码**：直接读写业务工作区源码，**不要**用 `publish_ui` 冒充项目文件交付。
3. **改 HBS 自身颜色或造常驻侧栏插件**：改配色走 `manage_settings`（`appearance.colors.*`）；跨会话常驻工具面板走 `hbs-plugin-author` + `manage_plugins`。
4. **适合 `publish_ui` 的三类核心场景**：
   - **参数推演与动态模拟**：拖动滑块或切换条件实时观察曲线、公式与指标变化；
   - **交互数据可视化**：带多维筛选、序列切换或钻取视图的数据探索卡片；
   - **可操作产品界面原型（UI Mockups）**：功能改版预览、设置页/工作面多方案交互对比、多步业务状态演示。
5. **产品界面原型必读子指南**：凡涉及**产品界面原型、工作面/设置页设计方案对比或多步业务流预览**，编写代码前**必须先按需读取**附属规范：
   `skills_read({ id: "hbs-generative-ui", scope: "system", resource: "references/mockups.md" })`

## 二、创作模式与离线打包契约

Host 支持两种源码输入模式，均封存为内容寻址不可变会话产物：

1. **React 模块化构建（复杂交互与产品原型首选）**
   - 直接将 `.tsx` 或 `.jsx` 作为入口（如 `entry: "preview.tsx"`），配合独立样式表（如 `mockup.css`）及同目录辅助模块（如 `data.ts`），可通过 `publish_ui({ title, summaryText, entry: "preview.tsx", preferredLayout: "wide", files: [...] })` 一步编译封存；代码体量较大需分步编辑时，先 `publish_ui({ action: "prepare_draft", draftSlug })` 获取会话草稿目录读写租约，写完后再 `publish`。
   - **自动挂载**：入口文件 `export default function Preview()` 默认导出组件即可，Host 会自动生成挂载外壳并注入 `/__hbs_kit__/ui-kit.css`、`/__hbs_kit__/ui-kit.js` 与编译后的样式和脚本（若入口自行调用 `createRoot` 亦自动兼容，不会重复挂载）。
   - **离线包白名单**：草稿内允许导入同草稿相对路径模块（`./...`）以及内置纯前端包 `react`、`react-dom/client`、`lucide-react`。导入任何其他包、`node:*`、`electron`、草稿外路径或外部 URL 均会被拦截并返回精确到行列号的编译诊断，按报错行号修复后重新 `publish` 即可。
2. **轻量静态 HTML（简单测算器与原生图表）**
   - 传入 `entry: "index.html"` 与静态 `.html` / `.css` / `.js`，直接使用宿主自动注入的离线 UI Kit 与 SVG 图表辅助函数。
3. **无外框舞台、布局档位与同卡片迭代（`preferredLayout` / `baseArtifactId`）**
   - 宿主内联卡片采用**无常驻外框顶栏**设计（右上角悬停浮现「在工作面展开」按钮），按容器分配宽度以 **`1:1` 原生像素排版**（`transform: none`，常规 `"inline"` 基准约 `736px`，宽幅 `"wide"` 上限 `1024px`），并按真实内容自然高度完整展开（禁止在根节点写 `100vh` 或固定高度内层滚动框）。桌面全页原型、主从双栏看板或多方案画板请传 `preferredLayout: "wide"`；紧凑计算器使用默认 `"inline"`。
   - 用户要求修改已有卡片时传入原卡片的 `baseArtifactId`，Host 会生成 `revision + 1` 并自动继承兼容的 `uiState`，同时保留旧消息快照。

## 三、离线沙箱环境与内置 UI Kit（必守铁律）

- **100% 离线 CSP**：运行于 `sandbox="allow-scripts"` 的隔离 `hbs-gen-ui://` 子帧，严禁引用任何 `http(s)://` 外部脚本、样式、字体或发起外网请求；无 `localStorage` / `indexedDB`；所有 `<form>` 必须 `e.preventDefault()`。
- **四套主题语义变量（`/__hbs_kit__/ui-kit.css` 自动注入）**：
  - 自动跟随 `light` / `dark` / `paper` / `eink` 切换 `--surface-1..3`、`--text-primary..tertiary`、`--border-subtle`、`--border-strong`、`--accent`（浅色暖陶土 `#B0542F` / 深色 `#D97A4E`）、`--selected`、`--danger`、`--success` 与图表色 `--viz-series-1..6`。禁止把背景或文字硬编码为死白死黑。
  - 内置容器查询与组件类：`.hbs-stack`、`.hbs-row`、`.hbs-kpi-grid`、`.hbs-grid-2`、`.hbs-grid-3`、`.hbs-master-detail`、`.hbs-panel`、`.hbs-kpi`、`.hbs-field`、`.hbs-btn`、`.hbs-btn-primary`、`.hbs-btn-danger`、`.hbs-tabs` / `.hbs-tab`、`.hbs-carousel`（底栏 `< 1 / 2 方案名 ▴ >` 方案轮播器，直接子项声明 `data-variant="方案名"`）、`.hbs-mockup-shell` / `.hbs-mockup-topbar` / `.hbs-mockup-split`、`.hbs-table`，以及主题化原生 `<dialog>` 与 `:focus-visible` 焦点环。

## 四、`window.hbsUi` 状态桥与离线图表 API

卡片内交互在本地零延迟计算，仅通过 `window.hbsUi` 与宿主同步持久状态或发起带参追问：

```tsx
// 1. 初始化恢复持久状态与当前方案（跨会话重开、分支与内联/右侧工作面切换自动恢复）
window.hbsUi.onReady(({ uiState, theme }) => {
  if (uiState && typeof uiState.variant === "string") {
    window.hbsUi.setVariant(uiState.variant);
  }
});

// 2. 监听底栏 .hbs-carousel 方案切换并同步持久状态（<= 16KB 状态 + <= 8KB 摘要，不触发模型请求）
window.hbsUi.onVariantChange(({ variant }) => {
  window.hbsUi.setState({ variant, filter }, `当前方案：${variant}，筛选条件：${filter}`);
});

// 3. 将当前参数或选定方案带入聊天输入框（由用户确认发送，绝不自动发出消息）
window.hbsUi.attachToDraft({ summaryText: summary, label: "当前视图状态" });
window.hbsUi.askWithParams({
  summaryText: summary,
  promptText: "按当前选中的方案继续细化实现",
  label: "选定原型方案"
});

// 4. 原生 HTML 场景亦可直接调用零依赖离线 SVG 图表：
// window.hbsUi.renderLineChart(el, { labels, series })
// window.hbsUi.renderBarChart(el, { labels, series })
// window.hbsUi.renderDonutChart(el, { items, centerLabel })
```

### 可选的运行控制与复测

游戏、仿真和动画需要暂停、单步或复现问题时，可以通过 `window.hbsUi?.runtime?.register` 注册当前实例。只提供能真实执行的回调，离开宿主后保留页面自己的操作入口。示例中的 `simulation` 和 `canvas` 由页面实现。

```js
const binding = window.hbsUi?.runtime?.register({
  title: document.title, phase: "running",
  inspect: () => simulation.describe(),
  pause: () => simulation.pause(),
  resume: () => simulation.resume(),
  step: ({ frames = 1 }) => simulation.advance(frames),
  frame: () => {
    simulation.draw()
    return { image: canvas.toDataURL("image/png"), state: simulation.describe() }
  }
})
```

用 `binding?.update({ phase, detail })` 同步页面自主发生的变化，销毁时调用 `binding?.close()`。回调返回 JSON 或空值。需要复测时可以提供 `scenes` 和 `loadScene({ name })`，或实现 `checkpoint({ name })` 与 `restore({ name })`。页面自己保存检查点数据，标明它在什么条件下可以恢复。

需要检查实际运行结果时，按需查询 `inspect_runtime` 和 `control_runtime`。从当前会话发现实例，仅调用实例声明的动作。读取画面和状态后修改，再用相同初始条件验证。进入预设场景只能验证那个场景，交互流程还需实际走一遍。重新发布后重新发现目标，区分已验证、无法复现和未测试的部分。

## 五、交付质量准则

- 首屏直接呈现核心可操作区域、关键指标或方案对比舞台，不要在卡片顶部堆砌冗余说明横幅；聊天回复正文简明交代操作方式或核心差异即可，不重复抄写卡片内的完整列表。
- 关键控件变更（切换方案、调整滑块、筛选条件）同步调用 `window.hbsUi.setState(uiState, modelSummary)`，让用户刷新或展开到工作面后状态不丢失。
