# 依赖安全与安装补丁

本页记录 `package.json` 的定向版本覆盖（`overrides`）与 `postinstall` 补丁脚本。仅在升级依赖、调整打包工具链或排查 `npm audit` 时查阅。

## 版本锁定与 `overrides`

- **Electron 延迟加载**：根依赖用 `file:scripts/compat/lazy` 把 `lazy-val` 映射到 HBS 自有的 [Promise 缓存实现](../../scripts/compat/lazy/index.cjs)，`overrides` 统一更新器和打包工具的解析结果。保留这个导入名称供上游调用，升级 Electron 工具链时用 [dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs) 验证首次访问、并发复用、失败缓存和显式赋值。发行包内的 `node_modules/lazy-val/package.json` 应标记为 `@hongbaoshu/lazy`。
- **KaTeX（`0.18.10`）**：公式渲染的 JS、CSS 与字体须同版本，根依赖与 `rehype-katex`、`micromark-extension-math` 的 `$katex` 覆盖同步维护（避开上游误发弃用的 `0.18.11`，参考 [GHSA-238p-pmpm-9mq7](https://github.com/KaTeX/KaTeX/security/advisories/GHSA-238p-pmpm-9mq7)）。回归见 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 与 [MarkdownRendering.test.tsx](../../src/components/content/MarkdownRendering.test.tsx)。
- **`minimatch`** 由根清单固定为 `11.0.10`。`eslint`、`@eslint/config-array`、`@typescript-eslint/typescript-estree`、`app-builder-lib`、`@electron/asar`（`4.3.1`）及 `temp` 链通过 `$minimatch` 引用该版本，相关 `glob` 链固定为 `14.0.7`。**不可对旧 `glob 7` 单独覆盖 `minimatch 11`**（旧 `glob` 依赖已移除的私有 RegExp 字段）。升级时运行 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 与 `npm run lint`。相关公告见[共享匹配缓存](https://github.com/isaacs/minimatch/security/advisories/GHSA-3924-r96c-gp9w)、[字面量转义](https://github.com/isaacs/minimatch/security/advisories/GHSA-c859-jr93-m5j4)、[模式展开](https://github.com/advisories/GHSA-g3hv-75wg-m249)、[长通配模式编译](https://github.com/isaacs/minimatch/security/advisories/GHSA-cf2h-pxjq-68xw)、[缓存内存占用](https://github.com/isaacs/minimatch/security/advisories/GHSA-hqmv-qgp3-jx75)及[遍历取消](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)。
- **`app-builder-lib` 的 `ejs`（`5.0.2`）与 `@electron/get`（`5.1.0`）**：覆盖 `ejs@^3` 移除 `jake`/`filelist` 链，由 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 验证 MSI / `msiWrapped` 模板与 XML 转义；同步锁定 `@electron/get 5.1.0`。
- **`semver`** 在 `electron-updater` 和 `app-builder-lib` 下从 `~7.7.3` 定向升级至 `7.8.6`。`tiny-async-pool` 由锁文件保留兼容的 `5.7.3`。两个主版本均包含[版本范围解析修复](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)。
- **`tar` 与原生模块编译** 在 `app-builder-lib` 下使用 `tar 8.1.9`，在 `@electron/rebuild` 下使用支持 `tar 8` 的 `node-gyp 13.2.0`。[`tar 8` 移除了旧的 Node 流接口](https://github.com/isaacs/node-tar/releases/tag/v8.0.0)，不应给 `node-gyp 12` 单独覆盖 `tar`。回归见 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 的归档创建、文件解包与流式头文件提取测试。调整编译链时另用 Electron 实测原生模块编译和加载。
- **`monaco-editor`（`dompurify`）、`mammoth`（`argparse 2.0.1`）与 `@playwright/mcp`**：`monaco-editor` 覆盖 `$dompurify` 并通过 Vite 别名将内嵌 sanitizer 重定向至当前安装的 `dompurify`；`mammoth` 锁定 `argparse 2.0.1` 移除 `sprintf-js` 传递链（均由 [dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) 验证）；`@playwright/mcp` 将 `playwright` 与 `playwright-core` 对齐根依赖版本。
- **安全审计命令**：全量与生产依赖分别运行 `npm audit` 与 `npm audit --omit=dev`，区分开发包传播计数与运行时实际可达性。

## `postinstall` 补丁脚本

各补丁均校验目标包的精确版本与预期原文，重复执行不会再次修改。升级目标依赖时须同步重审补丁与回归测试。

| 补丁脚本 | 固定目标 | 作用与回归测试 |
| --- | --- | --- |
| [patch-packaging-types.cjs](../../scripts/patches/patch-packaging-types.cjs) | `electron-builder` / `app-builder-lib 26.18.0` | 将私有 ASAR 类型引用改为公开 `statFile` 返回类型，不改运行代码。回归：[dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)、[dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) |
| [patch-universal-compat.cjs](../../scripts/patches/patch-universal-compat.cjs) | `@electron/universal 3.0.6` | 保留 `minimatch 11` 的 `matchBase` 语义，目录比较保留空目录存在性与非 ASAR 架构拆分决策，移除 `dir-compare` 依赖链。回归：[dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)、[dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) |
| [patch-temp-compat.cjs](../../scripts/patches/patch-temp-compat.cjs) | `temp 0.9.4`（`rimraf 6.1.3`） | 仅适配删除入口：异步桥接 `rimraf` 公开 native 后端并保留 6 次 × 100ms 线性重试，同步走 `rimrafSync`；按字面路径清理，缺失路径不展开通配符。回归：[dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)、[dependency-security.test.mjs](../../scripts/patches/dependency-security.test.mjs) |
| [patch-github-updates.cjs](../../scripts/patches/patch-github-updates.cjs) | `electron-updater 6.8.11` | 稳定版用户开启预发布更新时，从 GitHub Atom 订阅中选择首个符合 SemVer 的版本，跳过 Office 等组件标签。保留默认稳定版、Beta 和 Nightly 的渠道规则。回归见 [dependency-patches.test.mjs](../../scripts/patches/dependency-patches.test.mjs)。 |

Windows 本机依赖安装约束见 [CONTRIBUTING.md](../../CONTRIBUTING.md#验证)。若在隔离环境跳过了安装脚本，构建前须运行 `npm run postinstall` 应用补丁并检查 Electron SQLite 与开发图标，再准备 Native 依赖。
