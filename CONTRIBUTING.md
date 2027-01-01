# 开发环境与贡献指南

本页介绍桌面端开发环境、启动方式、定向检查、发布流程与开源许可。进程边界与运行合同见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 分支约定

`main` 是唯一的常驻开发分支。日常开发和功能分支合并都以 `main` 为准。临时分支合并后及时清理。

## 环境与启动

- 推荐使用 [.node-version](.node-version) 指定的 Node.js 和随附的 npm，与 CI 保持一致。根清单的兼容范围为 Node.js `^22.22.2 || ^24.15.0 || >=26.15.1`、npm `>=10`。在对应操作系统的独立目录运行 `npm ci`，各系统分别安装 Electron 和原生依赖。
- Windows 还需要 Rust stable（含 `rustfmt`）、VS Build Tools、CMake（`>= 3.20`）与 Ninja。
- Linux 桌面预览以 x64、glibc 和 GTK 3 为目标。开发需要 Git、Python 3、C/C++ 编译器、Linux 开发头文件、Make、tar、xz、Electron 所需系统库和 Bubblewrap。可在 WSL2 的 Linux 文件系统开发，使用 WSLg 显示窗口或 Xvfb 做隔离测试。X11、Wayland 的可选依赖和授权方式见[桌面控制](docs/manual/zh-CN/使用帮助/插件与连接.md#linux-桌面控制)。密钥环不可用时，首次配置及渠道凭据页会显示提醒。
- macOS 使用对应 CPU 架构的 Node.js 和 Xcode Command Line Tools。构建配置面向本机内部验证，未完成真实 Mac 验收。受限命令与桌面控制暂不可用。
- 首次安装前准备好 Python 3 和平台 C/C++ 构建工具。在仓库根目录执行 `npm ci` 时，`postinstall` 应用[依赖补丁](docs/conventions/dependency-patches.md)，检查 Electron 实际加载的 SQLite 及开发图标。若引擎版本过旧，会用仓内 SQLite 源码重建。用 `npm run ensure:electron-native` 查看实际版本，需要强制重建时用 `npm run rebuild:native`。
- 日常开发可双击[启动工作台.bat](启动工作台.bat)或执行 `npm run dev`。启动器使用随包 PowerShell 7 运行开发命令，提供环境与依赖预检，支持 `--check`、`--ci`（或 `--install`）、`--mirror`、`--minimal`、`--electron-dev`、`--no-pause` 与 `--help`。直接运行 npm 时，最小前端使用 `npm run dev:frontend:minimal`。
- `npm run dev` 会先执行 `predev`，检查原生依赖与图标，准备对应平台的命令与文档运行时、随包 Bergamot 模型，再构建随包插件。Vite 在 Main、三个 preload 与 worker 产物就绪后启动 Electron。
- **构建配置与监听**：Vite 配置及构建辅助脚本使用 `.mts`（ESM，保留完整本地扩展名），根包与 Electron Main 产物保持 CommonJS。`scripts/build/development-watch.mts` 排除 Rust `target`、构建产物、临时目录与嵌套工作树。`npm run electron:dev` 会清空 `dist` 和 `dist-electron`，按开发模式构建后启动本地 Electron。制作安装包另见[发布准备](#ci-与发布准备)。

## 验证

按改动实际影响面分三档执行，覆盖改动即止，不跨档陪跑无关全量检查：

### 1. 日常定向检查（默认只跑这一档）

| 改动内容 | 定向命令 |
| --- | --- |
| 仅 `.md` 文档 | `npm run check:repo-docs`、`git diff --check`。改 SDK 包的 README 或更新记录时按下表验证安装包。 |
| 业务源码（`src/`、`electron/`、`shared/`、`scripts/`） | `npm run test:app -- <关联测试文件>`、`npm run lint:files -- <改动文件>`、`npm run typecheck:app` |
| `packages/harness-core/` 源码 | `npm run test:harness-core -- <过滤>`、`npm run lint:harness-core`、`npm run typecheck:harness-core` |
| [AI 协议包](packages/ai/README.zh-CN.md) 源码 | `npm run test:ai`、`npm run lint:ai`、`npm run typecheck:ai` |

### 2. 跨边界专检（仅触及对应目录或契约时加跑）

| 触及边界 | 按需加跑 |
| --- | --- |
| 目录增删、测试套件重排或跨层依赖方向 | `npm run check:structure`、`npm run check:test-discovery` |
| `shared/` 进程中立性或手机端同步契约（含 [AI 纯协议入口](packages/ai/src/protocol.ts) 及其依赖） | `npm run typecheck:shared`、`npm run lint:shared`、`npm run check:mobile-sync` |
| `packages/ai/` 导出、清单、构建、README 或更新记录 | `npm run smoke:ai-package`，验证本地打包、离线安装、类型声明和双语快速开始 |
| `packages/frontend-api/` 源码或公开导出 | `npm run typecheck:frontend-api`、`npm run lint:frontend-api`（改公开导出或包清单加跑 `npm run smoke:frontend-api-package`；改最小前端边界加跑 `npm run check:frontend:minimal`） |
| `packages/harness-core/` 公开导出、包清单、README、更新记录或 `examples/agent/` | `npm run smoke:harness-core-package` 先验证 Core 独立安装、双语快速开始及工具调度，再离线安装 AI 包，检查[组合示例](packages/ai/README.zh-CN.md#工具和会话)的类型和运行结果 |
| `native/` 原生代码（`runtime-command-broker`、`computer-use-sidecar`、`bergamot-sidecar`、`linux-command-sandbox`、`linux-desktop`） | Rust crate 跑 `npm run check:native:fmt`、`npm run test:native`（改 broker 接线加跑 `npm run smoke:runtime-command-broker`）；改翻译 sidecar 或模型跑 `npm run build:bergamot-sidecar`、`npm run prepare:bergamot`；Linux 沙箱守卫与桌面助手在 Linux 环境分别通过 `ensure-native-runtime.cjs`、`linux-command-sandbox.test.ts`、`linux-desktop*.test.ts` 与 `bash scripts/smoke/smoke-linux-wayland.sh` 验证 |
| 内置手册的参考页 | 修改[生成源](scripts/manual/generate-reference.ts)或上游定义后用 `npm run manual:generate` 同步中英文，再用 `npm run manual:check` 检查。手写章节直接改对应的 Markdown。 |
| 随包插件与写作技能 | `npm run check:writing-skills` 核对写作技能源。`npm run typecheck:workbench-plugins` 覆盖 Browser、Terminal、Diff。浏览器控制另有 `npm run typecheck:browser-plugin`。变更控制插件的随包内容后按需运行 `npm run build:browser-plugin` 或 `npm run build:computer-use-plugin`，`npm run test:app` 会先执行 `npm run check:control-plugins`。 |
| 浏览器运行时分包 | Main 构建完成后执行 `npm run check:browser-runtime-build`。 |

### 3. 收口总检与 CI 专用（日常单次修改不运行）

- **聚合全检与构建预检**：`npm run verify:fast`（各工程类型检查、全仓 lint、仓库与手册检查）、`npm run test`（全量测试）、`npm run verify`（端到端总检）及 `npm run preflight` 仅用于大型重构收口、合并主干前或用户明确要求时。**注意 `preflight` 与 `verify` 会执行 `clean:dist` 删空 `dist`/`dist-electron`**，本机运行着 `npm run dev` 时勿执行。
- **容器与宿主限制**。运行桌面端时请用完整的 `npm ci`。在 Windows 桌面开发目录中执行 `npm ci --ignore-scripts` 会清除已有依赖并跳过安装补丁和 Electron SQLite 构建。无原生环境的 Linux CI 容器可配合 `npm run verify:portable-core` 使用。仅需要 SDK 时可在独立的干净目录按[SDK 验证与本地打包](#sdk-验证与本地打包)安装。真实 Windows Sandbox 矩阵会持久修改宿主账户、ACL 和防火墙，前提与运行命令见 [Native Command Broker 说明](native/runtime-command-broker/README.md)。

### 应用测试与临时产物

- 按[套件归属](docs/conventions/testing.md)选择运行入口。快速验证使用 `npm run test:app:fast`，集成验证使用 `npm run test:app:e2e`。两者均可追加 `-- <测试文件>` 或 `-- <测试文件> -t "<用例名>"` 缩小范围。大型调整需要检查两个阶段的衔接时运行 `npm run test:app`。真实文件搜索用例需要能在 `PATH` 中找到 ripgrep（`rg`）。干净工作区首次运行随包插件相关测试前，先执行 `npm run build:workbench-plugins`。
- [测试发现检查](scripts/checks/check-test-discovery.mjs)随 `verify:fast` 执行。Windows PR 作业在应用测试后运行 `npm run check:test-hygiene -- --base <基线提交>`，报告新增碎片和大文件增长。省略 `-- --base <基线提交>` 可只看全仓统计。
- 临时材料放入 `.tmp/test-artifacts/<run-id>/` 并及时清理。永久回归留在对应模块。

### 会话数据库维护

在已安装依赖的仓库根目录运行[离线维护工具](scripts/workbench-storage.mjs)。先退出使用该资料目录的桌面端和 Headless，避免数据库与外部资源在复制期间发生变化。`<资料目录>` 指包含 `.config/workbench.db` 的目录。备份与恢复使用独立的新目录，父目录应已存在，目标不能位于源目录内。

| 操作 | 命令 |
| --- | --- |
| 检查 SQLite 完整性、外键和当前会话历史 | `npm run storage -- check "<资料目录>"` |
| 创建带 SHA-256 校验信息的备份 | `npm run storage -- backup "<资料目录>" "<新备份目录>"` |
| 在新资料目录恢复并升级 | `npm run storage -- restore "<备份目录>" "<新资料目录>"` |
| 从升级前的独立数据库快照恢复 | `npm run storage -- restore-snapshot "<快照目录>/workbench.db" "<新资料目录>"` |
| 在恢复副本中从不可变历史重建指定会话的已完成消息 | `npm run storage -- repair "<备份目录>" "<新资料目录>" "<会话ID>"` |

退出码 0 表示检查通过，1 表示操作失败，2 表示操作完成但发现数据问题。查看报告中的 `issues`、`violations` 和会话 ID。备份和恢复遇到已损坏的附件或回执时，会保留原文件并用 `unavailableAttachments` 报告数量。修复保留源库和原备份，无法从历史重建指定会话时不发布副本。核对副本后再决定如何使用，工具不会切换当前资料目录或合并更新后的消息。

备份包含会话数据库、托管附件原件、批注附件草稿、GenUI 资源与状态、会话界面草稿、通话与听写录音目录。独立的设置和凭据文件、项目文件、插件私有目录及外部路径不在范围内。升级前自动快照只含数据库。备份可能含私密内容，需妥善保管。校验和用于发现复制错误，仅恢复可信来源的备份。

### 性能检查

在 Windows 仓库根目录使用 [性能检查入口](scripts/benchmarks/perf.mjs)。每次运行使用独立的 Electron 资料目录、合成会话和本地模型替身，无需启动开发服务器或配置渠道。报告和原始样本保存在 `.tmp/test-artifacts/perf-*/`。正常完成后清理本次临时构建、用户目录与数据库，失败时保留现场。

| 目的 | 命令 |
| --- | --- |
| 快速检查交互、历史读写和重复工作 | `npm run perf -- --quick` |
| 在同一台空闲机器上建立正式基线 | `npm run perf` |
| 针对单项复测 | `npm run perf -- --only=workbench`，也可选择 `chat`、`send` 或 `turn` |
| 单独检查地爬与桌面控制的 Host 处理 | `npm run perf -- --only=live`，可加 `--quick`。默认性能检查不包含这一项。 |
| 与改动前的正式报告比较 | `npm run perf -- --baseline="<上次运行输出的 report.json 路径>"`，单项复测带上同一个 `--only` |

- `live` 使用[合成窗口帧和 64、2048 个控件](electron/services/voice/test-support/live-desktop-performance.fixture.ts)，分别计时帧绑定、观察报告、委派与操作回执、观察文本处理和撤销。校验单次凭证、迟到结果、部分执行与引用失效。仅测本机内存中的处理与断言，不采集真实桌面或声音，不执行键鼠输入，也不测网络、编解码或模型耗时。对照时使用同一版本测量代码生成的 `--only=live` 正式报告。
- `chat` 用 32、512 轮合成历史测量输入、菜单及流式更新，核对历史组件执行次数、滚轮阅读位置、跳转、前插、展开代码、缩放和选择。`workbench` 在后台输出时检查前台输入、会话切换、隐藏栏投影、任务视口与扩展资源释放。两者使用 Vite 生产模式构建实际组件，在 Electron 离屏窗口驱动，Host 端口使用本地替身。`dispatchMs` 表示处理开销，流式批次只累加注入与刷新函数耗时。`twoFramesMs` 包含等待调度的时间，流式批次等目标消息完整后再等两帧。这些指标不能代表物理显示时间或中文输入法延迟。
- `send` 经过 Electron IPC、草稿与队列、Core 和 SQLite。`userMessageMs` 和 `completedMs` 是从按下 Enter 到逐帧观察到用户消息和终态的时间。首个冷样本与主动挂起接纳的草稿验证独立保存。`turn` 通过实际存储运行固定的本地工具回合，分别记录回合读取、模型开始、同步保存、行变更和总耗时。每轮重新绑定存储和 HBS 的 Token 估算器，使用 `gpt-6-luna` 作为估算用的模型标识，不访问模型服务。此场景禁用模型压缩，按相同顺序连续追加，轮数指初始历史长度。`loadForTurnMs` 累计启动前检查和 Core 读取，`firstModelMs` 从回合开始计到 Core 发出首次 `model_started`。
- 快速检查只验证行为和工作量，正式运行每组预热后采集 30 次，报告中保留 P50、P95 和最大值。`maxSaveSyncMs` 记录每个回合最慢一次同步保存的耗时，排查偶发卡顿时也看 `max` 和 `deltaMax`。先看 `outcomes`。`check-failed` 表示断言失败，`invalid-run` 表示构建、探针、环境或采样异常。两种情况都需要查看失败现场，不能作为基线。仅在机器、运行时、窗口、场景和测量代码一致时比较。`shiftedHigher` 表示本次第 25 百分位超过基线第 75 百分位，结合原始样本、绝对差值和同机复测判断成因。时间波动不会阻止合并。使用未提交的工作区时报告会标记 `dirty`。
- Windows PR 应用测试与完整验证工作流附带非阻塞的快速检查。完整开发环境下的桌面启动、面板、资源循环和崩溃恢复仍可按需通过 [专项脚本目录](scripts/benchmarks/) 中的 `benchmark-desktop-*.mjs` 单独诊断。这些实验依赖本地开发服务器和应用构件，不纳入隔离基线。

## CI 与发布准备

版本与组件发版遵循分层独立规则：

- 桌面主程序以根 [package.json](package.json) 的 `version` 为准，采用 `MAJOR.MINOR.PATCH`，正式版从 `1.0.0` 起。发版时以目标仓库最新正式版为基准。明确指定版本号或升级幅度时按指定值执行，否则默认发小版本。
  - **小版本（+0.0.1）**　只将末位 `PATCH` 加一，例如 `1.4.2 → 1.4.3`。修复、文案与排版优化、已有功能改进、模型适配、依赖更新和重构都按小版本发布。多项改进合并发布仍按此规则。
  - **大功能版本（+0.1）**　只有交付面向用户的重大新功能时，才将中间位 `MINOR` 加一并将末位归零，例如 `1.4.2 → 1.5.0`。提交数量、改动规模或 `feat` 标记不能单独作为依据。
  - **产品换代**　将首位 `MAJOR` 加一，其余两位归零，例如 `1.5.0 → 2.0.0`。
- 预发布可附 `-beta.N` 或 `-nightly.YYYYMMDD`。数字段不加前导零，构建日期与 Git 哈希另行展示。
- 构建时通过 [scripts/build/build-metadata.mts](scripts/build/build-metadata.mts) 自动注入构建日期与 Git 短哈希（可用 `HBS_BUILD_DATE`、`HBS_BUILD_COMMIT` 覆盖）。安装版在「设置 → 关于与更新 → 版本」和主进程启动横幅中显示 `vX.Y.Z (YYYY-MM-DD · <commit>)`。从源码启动时，设置页显示「开发版」，启动横幅显示 `dev`，两处都保留构建日期与短哈希。
- **子包与原生组件独立 SemVer**。[AI](packages/ai/package.json)、[Frontend API](packages/frontend-api/package.json)、[Harness Core](packages/harness-core/package.json)、随包工作面插件及 `native/` Rust crate 与桌面主程序版本解耦（根清单以 `"*"` 引用内部 workspace 包），仅在自身公开契约或产物演进时独立升版，不执行全仓同号同步。

### SDK 验证与本地打包

[HBS SDK](README.md#hbs-sdk) 与桌面端共用本仓库。Fork 后可从根目录运行以下命令，无需启动桌面端或配置模型密钥。仅在全新检出且只使用 SDK 时用 `npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core` 安装开发依赖。已有完整开发环境可直接运行。

| 命令 | 产物 |
| --- | --- |
| `npm run verify:sdk` | 检查两个包的类型、代码规范和单测，打包并从同一对归档离线安装，验证后清理临时目录。Core 的检查由其 `prepack` 触发。 |
| `npm run pack:sdk` | 执行相同检查，成功后在 `.tmp/test-artifacts/sdk-*/` 留下两个已验证的 `.tgz`，打印绝对路径。 |

在其他项目中用 `npm install` 加一个或两个归档的路径安装。归档包含 ESM 和类型声明。用 [AI](packages/ai/README.zh-CN.md#快速开始) 或 [Core](packages/harness-core/README.zh-CN.md#快速开始) 快速开始验证安装。中英文 README 的第一个 TypeScript 代码块应相同，消费者检查会从已安装的文档中提取、比对、运行并核对输出。

正式版可在消费项目中用 `npm install @hongbaoshu/ai @hongbaoshu/harness-core` 安装，也可以只选其中一个。根项目和 `@hongbaoshu/frontend-api` 保留 `private: true`。

以上验证与打包命令不会发布到 npm。发版时，从本仓库的目标提交核对版本、署名、许可证、`repository.directory` 和对应的 [AI 更新记录](packages/ai/CHANGELOG.md)、[Core 更新记录](packages/harness-core/CHANGELOG.md)。确认 npm 组织权限后，发布 `npm run pack:sdk` 验证过的归档。预览版用 `next`，正式版用 `latest`。桌面安装包工作流不会发布 SDK。

### CI 触发条件

[.github/workflows/verify.yml](.github/workflows/verify.yml) 在本仓库执行验证。草稿 PR 转为可审阅时开始检查，同一 PR 有新提交时自动取消旧验证。

| 触发方式 | 验证范围 |
| --- | --- |
| 推送到 `main` 或非草稿 PR，仅改动已识别的文档和社区模板 | Linux 运行仓库文档与手册检查。涉及两个 SDK 包的 README 或更新记录时，追加独立安装与示例检查。运行时 Prompt 和技能文件按代码处理。 |
| 仅调整桌面版本 | 核对根清单和锁文件的三个版本字段，在 Windows 运行版本、更新与发行专项测试。依赖、构建配置或脚本同时发生变化时走完整验证。 |
| 仅修改独立的 CodeQL 工作流 | 由 actionlint 检查工作流。修改验证或发布流程本身仍走完整验证。 |
| 推送到 `main`，包含其他改动或找不到可靠的基线 | 运行完整 Windows 验证，覆盖应用测试、静态检查、工作区包、原生组件和构建预检。 |
| 非草稿 PR 包含代码 | Linux 运行静态检查、平台测试、AI 协议包与 Harness Core 单测和三个工作区包的独立消费者验证。Windows 运行应用测试，按改动范围追加 Native 检查。 |
| 从 Actions → verify → Run workflow 手动选择分支 | 始终运行完整 Windows 验证。 |

`main` 保留正在运行的验证和最新一份排队请求。[检查范围选择脚本](scripts/checks/verify-scope.mjs) 从上次验证成功的 `main` 推送计算累计差异，覆盖中间失败或被替换的提交。文档、版本和独立工作流改动可以组合，分别执行对应检查。

勾选 `publish_to_github` 时，[发布工作流](.github/workflows/release.yml) 与打包并行核对标签对应的提交。仅复用同一提交在 `main` 推送时成功的验证结果。正在验证时等待结果，没有可用记录时对标签提交补跑完整验证。源码验证和各平台打包检查都通过后才发布。

[CodeQL](.github/workflows/codeql.yml) 在首次推送 `vX.Y.0` 正式版标签时自动扫描一次，例如 `v1.3.0` 和 `v2.0.0`。补丁版、预发布版、普通分支推送和 PR 不触发扫描，也不设定时任务。需要单独检查时，在 Actions → CodeQL → Run workflow 手动运行。常规验证和安装包发布各自独立运行。

Windows 完整验证将原生组件编译与静态检查、工作区包验证、原生测试及构建预检并行执行。应用测试使用 6 台独立的 Windows 运行器并行执行，Vitest 将 `integration` 分为 3 组、`node` 分为 2 组，`jsdom` 保持 1 组。各组复用本次验证的原生组件，在自己的运行器上重新校验组件并构建随包插件。集成测试在每组内逐文件执行，避免真实桌面进程争用资源。非 PR 验证只在集成测试第 1 组运行命令代理冒烟测试。

复现指定分片时，按 CI 作业名传入项目和分片编号。例如，运行 `npm run test:app -- --project integration --shard=2/3 --no-file-parallelism` 可复现第 2 组集成测试。省略 `--shard` 可运行整个项目。

Windows 验证与发行通过[同一构建步骤](.github/actions/windows-native-runtime/action.yml)分别复用命令代理、桌面控制和 Bergamot 的产物。只有推送至 `main` 的验证任务写入缓存。缓存按运行器镜像、平台、架构和各组件源码指纹区分，单独修改桌面版本不会使缓存失效。命中后仍执行 `npm run ensure:native-runtime`，检查指纹、文件摘要和运行契约，缺失或失效的组件单独重建。

验证与发布统一使用 [.node-version](.node-version) 指定的 Node 和随附 npm 11。复现干净安装时使用同一工具链，避免 npm 10 将已覆盖的 `temp → rimraf` 解析为旧依赖链。Windows 编译任务使用 `windows-2022`，以匹配 Bergamot 构建依赖的 Clang 和 MSVC 标准库。

**Linux 和 macOS 桌面预览**

在独立的目标系统目录里依次运行 `npm ci`、`npm run build`、`npm run check:desktop-release`。构建会重建该目录的 `dist` 和 `dist-electron`。Linux 产物为 `release/linux/` 下的 AppImage 和 deb，macOS 产物为 `release/mac/` 下的 DMG 和 ZIP。校验会写入 `SHA256SUMS`。这些内部包不带发布源，macOS 使用临时签名，未公证。

- 推荐用 Linux Docker 作为 x64 分发构建环境。在 Linux 或 WSL2 仓库根目录执行 `bash scripts/build/linux-container.sh`。脚本只打包当前 Git 提交，在 Debian 12 容器内安装并编译依赖，不挂载源码目录。终端会显示 `release/linux-<提交>-<随机后缀>/` 输出路径。未提交代码的联调请用本机的 `npm run build`。
- 安装 deb 时使用 `sudo apt install ./<文件名>.deb` 解析依赖。AppImage 需赋予执行权限，在普通桌面用户会话启动。若系统不允许 Chromium 或 Bubblewrap 创建所需隔离环境，保留系统安全设置，先排查发行版的用户命名空间和应用配置。
- 运行 `npm run smoke:desktop -- <应用可执行文件路径>`，无图形环境的 Linux 主机可用 `xvfb-run -a dbus-run-session -- npm run smoke:desktop -- <路径>`。测试使用独立资料、合成工作区和回环模型服务，覆盖头像校验、聊天、Linux 受限工具、终端与重启读回。安装 LibreOffice 的主机可追加 `--office` 检查三种版式预览。
- `npm run test:platform` 使用 Node 和模拟环境验证各平台的装配、桌面控制生命周期与表单交互。PR 的 Linux 检查运行这组用例。Windows 先构建随包插件并运行应用测试，再进行非阻塞的原生表单验证。`npm run smoke:desktop-forms` 在独立 Electron 资料目录中检查原生下拉、动态标签、强制色和筛选面板，Linux 可用 `xvfb-run -a dbus-run-session -- npm run smoke:desktop-forms`。
- [Desktop preview](.github/workflows/desktop-preview.yml) 由维护者手动选择平台触发。Linux 作业另在 Xvfb 与独立 D-Bus 会话中运行 GTK 测试和 [Headless 能力检查](scripts/smoke/smoke-headless-platform.mjs)。Ubuntu 24.04 按该作业安装依赖后，可用 `XDG_SESSION_TYPE=x11 HBS_TEST_ISOLATED_X11=1 xvfb-run -a dbus-run-session -- npm run test:app -- electron/services/computer-use/linux-desktop.integration.test.ts` 验证 X11。运行 `bash scripts/smoke/smoke-linux-wayland.sh` 会创建独立的 Mutter 虚拟显示器、D-Bus 和 PipeWire 会话，模拟测试用户取消、只读共享、允许输入和停止。macOS 作业验证本机应用包和启动流程。两者仅上传测试产物，不发布版本。

**Windows x64 构建与分发**

[打包配置](scripts/build/windows-release.mjs)按 `HBS_RELEASE_MODE` 选择产物目录 `release/<模式>/`。有更新源的包都需要可匿名读取的 GitHub Releases 仓库。保持分发地址、应用 ID 和更新密钥稳定，后续版本递增根版本号。

Windows 安装目录的 `鸿宝书.exe` 是固定启动器。`current.json` 指向 `versions/<安装标识>/` 中的程序，并记录上一版。旧版首次升级时由新安装包接管入口，保留旧版文件。之后由 [Main](electron/services/config/windows-version-update.ts) 在后台启动安装包解压，安装包校验随包文件清单。通过发布源复查并结束会话写入后，[更新器](installer/windows/VersionLauncher.cs) 等待旧进程退出，再原子替换指针。启动确认后才清理更早版本的受管文件。启动与下载日志见资料目录的 `logs/main.log`，安装与切换日志见 `%LOCALAPPDATA%\hongbaoshu-workbench-updater\install.log`。

运行 `npm run smoke:windows-update` 用独立目录和小型 Windows 测试程序验证旧版迁移、损坏拦截、版本切换、启动参数、安装包缓存与资料保护。发布工作流也会执行此检查。

| 模式 | 本地设置 | Actions 手动构建选项 | 更新校验 |
| --- | --- | --- | --- |
| `internal` | 不设模式和仓库 | 默认 | 无更新源，已有内部包需手动安装一次公开版 |
| `public` | `public` 和目标仓库 | `public_build` | Ed25519 更新清单和安装包 SHA-512，无需 Windows 证书 |
| `dual` | `dual` 和目标仓库 | 同时选 `public_build`、`signed` | 保留同一 Ed25519 密钥，并要求 Windows Authenticode |
| `signed` | 仅设独立分发仓库 | 仅选 `signed` | 沿用仅 Authenticode 的发布流程，无法向 `public` 客户端推送 |

**无 Windows 证书首发**

1. 首次在发布机执行一次 `npm run init:windows-update-key`，在用户目录生成 `.hbs-release/windows-update-key.pem`，已有文件不会被覆盖。安全备份私钥，不提交到 Git，不随包发布。丢失密钥后无法给信任该公钥的客户端签发新更新。Ed25519 保护安装后的更新，首次安装仍可能显示 Windows 未知发布者提示。
2. 在独立构建目录准备依赖，将 [Collabora Office 锁文件](plugins/office/runtime/collabora-lock.json) 指定的 x64 压缩包放入 `build/document-components/`。PowerShell 中将 `owner/repo` 换成最终公开的仓库名，按顺序执行下列命令。构建会重建 `dist` 和 `dist-electron`，本地不会上传产物。

   ```powershell
   $env:HBS_RELEASE_MODE = 'public'
   $env:HBS_RELEASE_GITHUB_REPO = 'owner/repo'
   npm run build
   npm run check:windows-release
   ```

3. 校验命令检查原生组件、Office、差分文件、更新源及安装包摘要，再签署并回验最终清单。只发布校验成功的同一批四个文件，即 `release/public/` 下的安装程序、`.exe.blockmap`、`.exe.sha256` 和 `latest.yml`。使用与版本匹配的 `v<版本>` 标签，正式版设为最新发布。Beta 和 Nightly 版本分别上传 `beta.yml`、`nightly.yml`，并标记为预发布。签名后改动安装包需重新生成差分文件、摘要和清单。

保留仍有用户使用的旧标签和原始 `.exe.blockmap`，包括可更新到正式版的预发布标签。客户端会优先复用缓存的安装包和差分表，缺少旧表时按原标签下载。删除旧表或替换同版本的安装包可能导致完整下载。

**使用 GitHub Actions 发布**

- 将 [release.yml](.github/workflows/release.yml) 合入默认分支。把上述 PEM 全文保存为 Actions Secret `HBS_UPDATE_PRIVATE_KEY`。按 [Windows 文档组件说明](plugins/office/collabora/README.md) 核对来源与可分发性。快照仅供测试。将可分发的 Collabora Office 组件包放在源码仓库的预发布版，使用 `office-runtime-<组件版本>` 标签并设置仓库变量 `HBS_OFFICE_RUNTIME_TAG` 指向它。组件发布不可标为 Latest。开启预发布更新的稳定版客户端会跳过非版本标签。
- 本仓库通过 GitHub Releases 分发 `public` 和 `dual` 更新。`HBS_RELEASE_GITHUB_REPO` 默认指向当前仓库，客户端无需令牌。
- 推送版本标签不会触发打包。在 Actions → release → Run workflow 手动选中匹配的标签和构建选项。需要内部包时保留默认选项，只有勾选 `publish_to_github` 才会发布。正式发布会构建 Windows 和 Linux x64，并在同一个 Release 中提供 Windows 安装包及更新文件、Linux AppImage、DEB 和 `SHA256SUMS`。Linux 桌面控制会通过独立的 X11 与 Wayland 测试，Linux 更新仍需手动安装。切换到 Windows 证书时使用 `dual`，继续签署更新清单。现有 Authenticode 构建使用 `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`，并核对主程序、自有原生组件和安装包的签名。托管签名服务需接入构建流程。
- 两端构建通过后，发布任务从同一次运行下载附件并逐项核对 SHA-256。Windows 四个附件和 Linux 三个附件都匹配才会发布。

## 项目治理与许可

HBS 官方仓库由核心维护团队维护，按项目目标、技术质量与维护能力决定合入与发布安排。主程序、`packages/ai/` 与 `packages/harness-core/` 采用 **MPL-2.0**（新增原创源文件宜标注 `SPDX-License-Identifier: MPL-2.0`），`packages/frontend-api/` 采用 **Apache-2.0**，普通贡献按对应目录许可证授权（无需签署 CLA/DCO）。完整许可边界与第三方来源声明见 [LICENSING.md](LICENSING.md) 与 [THIRD-PARTY-NOTICES.md](third_party/THIRD-PARTY-NOTICES.md)。

对于事先未讨论并达成共识的大型功能或重构、仅为增加提交次数而做的拼写或格式微调，以及提交者未亲自理解或未在本地完成定向验证的 AI 批量生成改动，维护者可直接关闭相关外部 PR，无需逐行审查。
