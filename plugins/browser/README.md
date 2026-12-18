# 浏览器插件

本包实现浏览器工作面的 React 界面、工具栏、检查、批注、下载/历史浮层与浏览器扩展管理，通过公开 `browserV1` 能力操作当前绑定会话/工作区（或 `workbench` 共享范围）的标签页；网页与扩展侧栏原生视图仍由 HBS Host 持有并按 iframe 几何裁剪定位。构建命令：`npm run build --prefix plugins/browser`（产物位于 `build/plugins/browser`）。

## 工具栏、下载与浏览历史

- **网页操作、外开与外部登录同步**：支持悬停、点击与键盘切换浏览、检查、批注、引用与框选（等待弹层关闭且原生视图恢复后启动）；网页引用由 Host 按 capture/annotation 身份重读后送入草稿。地址栏右侧通过 `browserV1.openExternal` 调用系统默认浏览器打开当前 HTTP(S) 网址（不迁移 Cookie 或登录态）。遇 Google / Apple 登录拒绝内嵌浏览器时，`browserV1.externalAuthHandoff` 支持调起外部 Chrome/Edge 完成登录并同步会话 Cookie；`browserV1.companion` 与 `browserV1.inspectImportSources` 分别提供主力浏览器伴侣管理与浏览器数据导入探测（详见 [插件作者指南](../README.md#主力浏览器伴侣)）。
- **下载与历史（`browserV1.library`）**：工具栏直接打开可搜索浮层。下载默认存系统下载目录（v2 元数据保存真实目标路径并兼容读取 v1 旧文件；移除/清空记录保留磁盘文件，活动下载先取消再移除）。浏览历史独立存于 Host 用户数据目录（私密填写页不记入历史，清除网站数据仅清 Cookie/存储/缓存，不影响历史、下载文件与保存账号）。

## 本地预览

可以直接让 AI 启动项目的开发服务器，再打开实际的本地地址。项目需要手动启动入口时，在工作区根目录的 `package.json` 中设置 `hongbaoshu.previewServers`，将每个菜单名称映射到 `scripts` 中对应的脚本。例如：

```json
{
  "scripts": { "dev": "vite" },
  "hongbaoshu": { "previewServers": { "前端预览": "dev" } }
}
```

「更多 → 启动开发服务器」在有有效配置时显示。选择服务会在项目终端执行对应脚本，并在终端输出本地网址后打开浏览器预览。

## 浏览器扩展（`browserV1.extensions`）

- 仅 `workbench` 范围可用，支持从 ZIP、签名 CRX、文件夹及本机 Edge/Chrome 扩展包安装（不导入外部浏览器账户、配置或用户脚本），运行在浏览器分区且不获得 HBS 插件 Host 接口。
- 「插件 → 浏览器扩展」与浏览器工具栏共用安装记录，分别保留导入选择。精选目录使用独立的 `browser-extensions.v1.json`，可通过 `HBS_BROWSER_EXTENSION_CATALOG_URL` 指定 HTTPS 地址。精选包取自作者 GitHub Releases 最新正式版，浏览器运行时定期检查更新。本机导入项跟随原浏览器配置目录的更新，手动安装的本地文件不关联远端。新增权限需要确认。
- Host（`electron/services/browser/browser-extensions.ts`、`browser-extension-compatibility.ts`、`browser-extension-events.ts`）校验路径、清单与权限（带公钥包沿用 Chromium ID，本地包使用 Host 生成并持久化的安装公钥），并由 HBS 自研扩展桥接管扩展 API、MV3 worker 冷启动/唤醒期间的按序事件队列（重载后淘汰旧版 worker）、工具栏 `popup` 窗口、`action` 角标/标题/动态图标、`commands` 快捷键、右键菜单、tabs/windows/navigation/cookies/notifications、`storage.sync` 本机持久化及隔离 world 用户脚本。
- 扩展 frame 与 MV3 worker 共用 HBS 统一 IPC 鉴权（每次调用校验 session、`chrome-extension://<id>/` 源/作用域与启用状态），标签信息与事件按权限脱敏，保留主窗口关闭保护并禁用原生通信；网页切换菜单/弹层前先解码截图作同尺寸背景防闪白，右键菜单经 `activateContextMenuItem` 触发当前标签有效项，扩展 `sidePanel` 与网页并排显示并按标签保留草稿，关闭工作面同步隐藏两块原生视图。
