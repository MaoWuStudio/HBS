# 依赖安全与安装补丁

本页记录 `package.json` 的定向版本覆盖（`overrides`）与 `postinstall` 补丁脚本。仅在升级依赖、调整打包工具链或排查 `npm audit` 时查阅。

## 版本锁定与 `overrides`

- **OpenAI 推理请求**。自 SDK 7.80.0 起，非成功响应的错误正文也会检查剩余请求时限。HBS 用 `0` 表示不设 SDK 总时限，[推理客户端](../../electron/services/providers/protocol/openai-inference-client.ts) 仅在此模式下接管本实例的错误正文读取。升级时检查 SDK 私有方法 `readResponseError` 及 [HTTP 错误、取消与显式超时回归](../../electron/services/providers/protocol/portable-model.integration.test.ts)。若上游提供原生关闭总时限的方式，优先移除兼容处理。
- **Windows 资源**。HBS 和 `app-builder-lib` 统一使用 `resedit 3.1.1`。仓库支持的 Node 版本可同步加载其 ES 模块。升级时用 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 在临时文件中核对开发图标、Windows 版本信息和打包工具的资源读写。
- **更新信息比较**。仅为 `electron-updater` 提供本地 [兼容模块](../../scripts/compat/update-info-equal/index.cjs)，保留上游的 `lodash.isequal` 导入名称。比较同一进程的下载元数据时使用 Node 的 `isDeepStrictEqual`，跨进程的下载文件仍由更新器校验。更新器不再依赖该名称时可一并移除映射和兼容模块。
- **Electron 延迟加载**：根依赖用 `file:scripts/compat/lazy` 把 `lazy-val` 映射到 HBS 自有的 [Promise 缓存实现](../../scripts/compat/lazy/index.cjs)，`overrides` 统一更新器和打包工具的解析结果。保留这个导入名称供上游调用，升级 Electron 工具链时用 [dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs) 验证首次访问、并发复用、失败缓存和显式赋值。发行包内的 `node_modules/lazy-val/package.json` 应标记为 `@hongbaoshu/lazy`。
- **KaTeX（`0.19.2`）** 的 JS、CSS 与字体须同版本。同步维护根依赖与 `rehype-katex`、`micromark-extension-math`、`mermaid` 的 `$katex` 覆盖。聊天公式保留 `trust: false` 和 `strict: 'ignore'`，回归长宏参数、流式公式与外链隔离。见 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 与 [MarkdownRendering.test.tsx](../../src/components/content/MarkdownRendering.test.tsx)。
- **SQLite** 的 FTS5 修复见 [CVE-2026-159452](https://github.com/advisories/GHSA-phgp-jprc-6x53) 与 [CVE-2026-159504](https://github.com/advisories/GHSA-m6xg-3grc-g7cq)。`better-sqlite3@13.2.0` 的预编译模块仍含 SQLite 3.54.1。安装和打包前由 [ensure-electron-native.cjs](../../scripts/build/ensure-electron-native.cjs) 在 Electron 内探测，旧版用仓内校验过的 [3.55.0 源码](../../third_party/sqlite/SOURCE.md) 在临时目录重建。候选和实际加载的模块都要通过版本、FTS5 和 `DELETE … LIMIT` 内存库检查。发布校验从 `app.asar` 加载模块复测。上游正式集成修复后，在目标平台复测迁移、历史读取和记忆库，再移除临时源码覆盖和对应版本锁。
- **`minimatch`** 由根清单固定为 `11.0.31`。`eslint`、`@eslint/config-array`、`@typescript-eslint/typescript-estree`、`app-builder-lib`、`@electron/asar`（`4.3.1`）及 `temp` 链通过 `$minimatch` 引用该版本，相关 `glob` 链固定为 `15.0.20`。`@isaacs/nonrecursive-glob-match` 随 `minimatch` 升至 `1.1.14`。**不可对旧 `glob 7` 单独覆盖 `minimatch 11`**（旧 `glob` 依赖已移除的私有 RegExp 字段）。升级时运行 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 与 `npm run lint`。相关公告见[共享匹配缓存](https://github.com/isaacs/minimatch/security/advisories/GHSA-3924-r96c-gp9w)、[字面量转义](https://github.com/isaacs/minimatch/security/advisories/GHSA-c859-jr93-m5j4)、[模式展开](https://github.com/advisories/GHSA-g3hv-75wg-m249)、[长通配模式编译](https://github.com/isaacs/minimatch/security/advisories/GHSA-cf2h-pxjq-68xw)、[缓存内存占用](https://github.com/isaacs/minimatch/security/advisories/GHSA-hqmv-qgp3-jx75)、[优化后匹配缓存内存占用](https://github.com/isaacs/minimatch/security/advisories/GHSA-x3pc-7mcg-p4r2)及[遍历取消](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)。
- **`js-yaml`** 在 `electron-updater` 和打包链中统一使用 `4.3.3`，包含[资源耗尽修复](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)。上游依赖下限覆盖修复版本后可移除 `js-yaml@^4` 的定向覆盖。
- **`app-builder-lib` 的 `ejs`（`5.0.2`）与 `@electron/get`（`5.1.0`）**：覆盖 `ejs@^3` 移除 `jake`/`filelist` 链，由 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 验证 MSI / `msiWrapped` 模板与 XML 转义；同步锁定 `@electron/get 5.1.0`。
- **`semver`** 在 `electron-updater` 和 `app-builder-lib` 下从 `~7.7.3` 定向升级至 `7.8.6`。`tiny-async-pool` 由锁文件保留兼容的 `5.7.3`。两个主版本均包含[版本范围解析修复](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)。
- **`tar` 与原生模块编译** 在 `app-builder-lib` 下使用 `tar 8.2.4`，在 `@electron/rebuild` 下使用支持 `tar 8` 的 `node-gyp 13.2.0`。[`tar 8` 移除了旧的 Node 流接口](https://github.com/isaacs/node-tar/releases/tag/v8.0.0)，不应给 `node-gyp 12` 单独覆盖 `tar`。回归见 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 的归档创建、文件解包与流式头文件提取测试。调整编译链时另用 Electron 实测原生模块编译和加载。
- **`monaco-editor` 与 `mammoth`**。`monaco-editor` 覆盖 `$dompurify` 并通过 Vite 别名将内嵌 sanitizer 重定向至当前安装的 `dompurify`。`mammoth` 锁定 `argparse 2.0.1` 移除 `sprintf-js` 传递链。两者均由 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 验证。
- **浏览器和语音传输**。随包浏览器控制插件以 `runtime/mcp.cjs` 为入口，仅复制与根清单一致的 `playwright-core`。市场中的独立 Playwright MCP 沿用自己的安装方式。主进程使用 Electron WebSocket，`ws` 用于本地测试。引入依赖 `ws` 的新 SDK 入口时需重新检查生产依赖。
- **发行文件裁剪**。仅精简发行副本。离线 JSX 编译显式选择 React 生产入口，保留生产代码和 JSX 运行时。文档预览 Worker 使用 CommonJS，保留 `xlsx.js`、`dist/cpexcel.js`、Mammoth 和 ZIP 的 Node 入口以及许可证。切换入口、调试 WASM 或编码方案时，同步检查 [打包回归](../../scripts/patches/dependency-security.test.mjs)。
- **安全审计命令**：全量与生产依赖分别运行 `npm audit` 与 `npm audit --omit=dev`，区分开发包传播计数与运行时实际可达性。

## `postinstall` 补丁脚本

各补丁均校验目标包的精确版本与预期原文，重复执行不会再次修改。升级目标依赖时须同步重审补丁与回归测试。

| 补丁脚本 | 固定目标 | 作用与回归测试 |
| --- | --- | --- |
| [patch-packaging-types.cjs](../../scripts/patches/patch-packaging-types.cjs) | `electron-builder` / `app-builder-lib 26.18.1` | 将私有 ASAR 类型引用改为公开 `statFile` 返回类型，不改运行代码。回归：[dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)、[dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) |
| [patch-universal-compat.cjs](../../scripts/patches/patch-universal-compat.cjs) | `@electron/universal 3.0.6` | 保留 `minimatch 11` 的 `matchBase` 语义、空目录存在性与非 ASAR 架构拆分决策。打包链的 `plist@^3` 统一覆盖为 [6.0.1](https://github.com/TooTallNate/plist.js/releases/tag/plist%406.0.1)，合包入口改用命名空间导入，直接比较去除完整性字段后的字典以保留大整数精度。两个文件分别校验，升级时复核导出和整数行为。回归见 [dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs) 和 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs)。 |
| [patch-temp-compat.cjs](../../scripts/patches/patch-temp-compat.cjs) | `temp 0.9.4`（`rimraf 6.1.3`） | 仅适配删除入口：异步桥接 `rimraf` 公开 native 后端并保留 6 次 × 100ms 线性重试，同步走 `rimrafSync`；按字面路径清理，缺失路径不展开通配符。回归：[dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)、[dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) |
| [patch-github-updates.cjs](../../scripts/patches/patch-github-updates.cjs) | `electron-updater 6.8.11` | 稳定版用户开启预发布更新时，从 GitHub Atom 订阅中选择首个符合 SemVer 的版本，跳过 Office 等组件标签。保留默认稳定版、Beta 和 Nightly 的渠道规则。回归见 [dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)。 |

Windows 本机依赖安装约束见 [CONTRIBUTING.md](../../CONTRIBUTING.md#验证)。若在隔离环境跳过了安装脚本，构建前须运行 `npm run postinstall` 应用补丁并检查 Electron SQLite 与开发图标，再准备 Native 依赖。
