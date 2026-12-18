# Documents 候选编辑器包

本包用于验证 HBS 文档公共接口（`documentsV1`），需要单独安装。编辑器通过公开的 `@hongbaoshu/frontend-api` 与身份绑定页面桥访问 Markdown 目录、多标签编辑、BlockNote / 原文模式切换、批注、附件和引用。AI 提案按 `revision` 写回与撤销。多视图冲突、更新失败和恢复编辑见[文档编辑与关闭握手](../README.md#documents-消费者需要的规则)。

构建与安装：在本目录先通过 `npm --prefix ../.. run build:frontend-api` 构建 `packages/frontend-api`，再运行 `npm run build`，并在扩展管理中选择产出的 `build/plugins/documents` 目录安装。
