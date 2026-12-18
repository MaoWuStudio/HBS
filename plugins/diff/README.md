# HBS Diff

随应用提供的 Git 审阅工作面插件（随根包 `build:workbench-plugins` 打包并在首次启动时自动安装）。文件组、块采纳/丢弃、内联/并排、上下文展开、来源跳转及菜单由本包实现。

只通过 `gitReviewV1` 调用已绑定工作区的 Git owner；变更使用 Host revision，丢弃沿用 Files 恢复快照。`workbenchV1` 承担打开 Files、来源跳转、共享代码换行和提交弹层等语义动作。包不读取 Host Store、Node、IPC 或任意路径。

独立构建：在本目录运行 `npm run build`（或仓库根运行 `node plugins/diff/build.mjs`，产物位于 `build/plugins/diff`）。停用或卸载保留 Git 工作区和文件恢复数据。
