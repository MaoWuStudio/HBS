# 终端插件

本包实现终端工作面的 React 界面、实例切换与 xterm 画布，通过公开 `terminalV1` 调用 Host 持有的用户 PTY（Windows 固定使用微软 ConPTY 分发版，见 `third_party/microsoft-conpty/SOURCE.md`；Linux 与 macOS 使用 POSIX PTY）、完整 VT 日志与系统保存对话框。构建命令：在本目录运行 `npm run build`（或仓库根运行 `npm run build --prefix plugins/terminal`，产物位于 `build/plugins/terminal`）；停用或卸载保留运行中的终端与输出。

## 程序状态（OSC 7501）

- 终端列表展示 Host 解析实时 PTY 输出得到的 [OSC 7501 rev 0.4](https://www.superlogical.com/rex/docs/build/program-status) 状态（等待指令、工作中、等待授权/回答/登录、已完成、程序失败；子记录按等待 > 失败 > 工作 > 完成 > 空闲排序，纯文本展示）。状态仅作显示提示，不参与命令结束、退出码或终端复用判定。
- 新提示符或进程退出清除活动状态，完成/失败保留至程序更新或用户按键；面板隐藏、重开与历史重放不触发状态更新或 OSC 回复。能力探测与 DA1 顺序标记由 Host 内部队列回复（仅 Windows ConPTY 的 OSC 回复经 Win32 输入编码，DA1 与 POSIX PTY 直接原样回复），画布抑制重复 DA1，焦点与光标报告不计为用户输入（单条状态消息限 4096 字节 / 256 条记录，完整 VT 日志照常保存）。

## 消息代码块运行与输出引用

- **代码块交互运行**：聊天消息点击 shell 代码块「运行」时动态加载控制器，由 Host 创建持久用户终端 PTY 会话（Windows 走 ConPTY，Linux/macOS 走 POSIX PTY；语法按代码块语言匹配本机 PowerShell/pwsh、cmd、bash、sh、zsh 或 fish，不静默混用其他解释器；cmd 多行通过 UTF-8 批处理在同一 shell 调用）。命令仅在初始随机提示符标记确认后提交，后续提示符固定本次命令输出边界（`outputStart`/`outputEnd`），普通完成与 Ctrl+C 不关闭 shell，恢复已有执行只订阅不重跑。
- **快照引用与分页回读**：`quoteOutput({ id, selection?, toAi? })` 将选区、最近一次可信提示符命令输出或完整终端输出生成不可变纯文本快照写入绑定会话草稿（「交给 AI」仅在草稿为空时填入默认提示，不自动发送）。模型可通过 `read` 按行分页读取 `hongbaoshu://terminal-output/<opaque-id>`（或显式读取当前会话已绑定终端的 `hongbaoshu://terminal-output/selected` 获取新快照地址）：每页最多 24K 字符，超长单行通过 `character_offset`（`startCharacterOffset`/`nextCharacterOffset`）无损续读且不截断 Unicode 字符。

## 回归测试

- 默认回归（在本目录运行）：`npm --prefix ../.. run test:app -- electron/services/terminal src/frontends/default/workbench/WorkbenchTerminalSurface.test.tsx`
- 外部 CLI 真机集成（隔离测试目录，不读现有账号）：可设置 `HBS_CLAUDE_CODE_TEST_EXE` 运行 `terminal-program-status-integration.test.ts`，或设置 `HBS_CODEX_SOURCE_EXE`（配合本地 Responses fixture，`HBS_KEEP_TEST_ARTIFACTS=1` 保留原始构件）运行 `terminal-codex-source-integration.test.ts`。
