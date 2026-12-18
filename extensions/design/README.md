# 鸿宝书 · 设计 (`hbs.design`)

`hbs.design` 是鸿宝书（HBS）的官方可独立安装市场扩展，提供界面原型、设计令牌、主体包管理与画板编号批注的视觉协作工作面。

## 核心能力

- **独立画布工作面与项目侧栏协作**：在左侧活动栏挂载 `design-hub` 入口并打开无边框工作台应用 `studio`（`ui/index.html`）；通过 `workspaceSlotsV1`（`design.studio`）关联本地项目目录并开启右侧宿主协作侧栏。
- **专属视觉协作会话画像**：绑定 `canvas-authoring` 会话画像（挂载 `design-authoring` 提示词模块与包内 `design` MCP 服务，上下文压缩采用 `design-compaction` 摘要指引以保留设计令牌、画板层级、主体资产与编号批注进度）。
- **视口快照与草稿联动**：通过 `viewportSnapshotV1` 采集隔离画板 PNG 快照，可选配合 `conversationDraftsV1` 将设计引用带入主会话或侧栏草稿（不自动发送）。
- **双语清单展示**：内置中英文界面名称、工作区槽位与提示词模块元数据，随宿主 `hbs:ui-environment` 同步主题令牌与界面语言。

## 内置 MCP 工具（`design`）

| 工具名 | 职责 |
| --- | --- |
| `design_workspace` | 管理设计项目（`list`、`openProject`、`createProject`、`toggleStar`、`deleteProject`）、画板（`upsertArtboard`、`deleteArtboard`）、意图式编号批注（`addIntentNote`、`clearIntentNotes`）与主体资产（`createSubject`、`deleteSubject`），并在变更后通过 `_hbsEvents` 推送 `design.changed` |

## 构建与验证

```powershell
npm run typecheck:design
npm run build:design
```

构建产物输出至 `build/extensions/design`（含 `THIRD-PARTY-LICENSES.txt`），可在「插件 → 添加 → 从本地文件夹安装」选择该产物目录安装。
