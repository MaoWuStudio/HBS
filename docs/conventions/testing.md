# 测试工程与套件组织规范

本页规定测试归属、夹具边界和回归覆盖要求。运行入口与临时产物见[验证指南](../../CONTRIBUTING.md#验证)，模块职责见[架构与运行合同](../../ARCHITECTURE.md)。

## 选择套件

1. **先找行为归属。** 从公共入口覆盖输入、Provider 或工具交互和可见结果。修复缺陷时优先在已有领域套件追加回归，用 `describe` 区分场景。避免按源码文件或每次修复新建测试。
2. **优先隔离运行环境。** 需要不同的进程、资源生命周期或无法共用的文件级 Mock 时，单独建套件。真实 Electron 窗口与同领域的纯逻辑分开，确保后者能独立运行。
3. **再按子域拆分。** 新的独立能力没有对应套件、现有文件难以定位场景或单文件串行耗时过长时，可沿清晰的行为边界拆分。通常以 300–900 行为参考。小于 80 行时检查是否已有归属，达到 1,000 行时检查能否拆分。行数与文件总数仅用于提示。

| 场景 | 归属 |
| --- | --- |
| 领域逻辑 | `*.test.ts`，优先注入依赖，隔离外部服务 |
| React 与 DOM | `src/`、`plugins/` 下的 `*.test.tsx` 自动使用 jsdom。其他后缀需要 DOM 时显式声明环境 |
| 跨模块协作或真实进程 | `*.integration.test.ts`，保留被测模块之间的真实调用。需要启动真实 Electron 的场景必须归入集成层 |
| 多实现共享行为 | 在所属领域的 `test-support/*.contract.ts` 定义契约，由各实现的测试注册并补充协议特有断言 |

应用项目归属与调度由 [Vitest 配置](../../vitest.config.mjs) 维护。每个测试文件应有唯一运行入口，独立工作区包和扩展使用各自的测试入口。新增或合并文件时检查其归属以及 CI、平台冒烟和脚本引用的定向路径。提交前移除临时聚焦用例的 `.only`。

## 夹具与隔离

测试辅助代码优先放在最近的使用方所属目录。跨领域复用时只提升到同一架构边界的公共目录。

| 范围 | 位置与职责 |
| --- | --- |
| 进程中立数据 | `shared/test-support/` 提供纯数据构造器 |
| 主进程与预加载 | `electron/test-support/` 提供通用替身。服务和预加载专用夹具分别放在 `electron/services/<domain>/test-support/` 和 `electron/preload/test-support/` |
| 渲染进程 | 领域内的 `test-support/` 提供交互与渲染夹具，跨领域共用的放在 `src/test-support/` |
| 独立工作区包 | `packages/<pkg>/test/support/` 仅依赖包内允许的能力 |

- 生产代码禁止导入测试辅助模块，包括目录入口、`*.fixture.*` 和 `*.test-support.*`。新增夹具遵循上表的目录约定。检查实现见[仓库结构检查](../../scripts/checks/check-repository-structure.mjs)。
- 构造器提供类型安全的默认值与局部覆盖。测试现场应能看出关键输入、触发动作和预期结果。使用 [Electron 替身](../../electron/test-support/electron-mock.ts) 时显式设置与权限、凭据和生命周期有关的状态。
- 优先使用参数注入、内存替身或本地回环服务。可在套件内共享只读构建产物，每条用例独立持有可变状态。通过测试生命周期钩子在成功或失败时释放资源、恢复计时器、环境和 Mock。确保单独执行与打乱顺序执行的结果一致。

## 合并与回归覆盖

- 合并前核对原用例的行为和断言，特别是异常分类、取消、脱敏、资源清理和工具调用配对。只在行为已废弃或其他测试覆盖同一失败条件时移除用例。优先用公开行为验证替代对源码文本或私有拆分的检查。
- Anthropic、OpenAI Responses、OpenAI Compatible 和 Google GenerateContent 使用[完整模型契约](../../electron/services/providers/test-support/harness-model.contract.ts)的 `defineHarnessModelContractTests`。公共断言覆盖共同语义，适配器保留各自的协议字段、错误码和诊断信息要求。仅支持部分能力的其他实现可用 `definePartialHarnessModelContractTests`。
- 调整慢套件时分开测量准备、执行与清理成本。保留真实集成路径和失败信号，避免通过跳过、无条件重试或统一放宽超时隐藏问题。
