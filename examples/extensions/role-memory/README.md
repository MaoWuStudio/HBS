# 山门见闻

在插件管理页选择本目录安装，从活动栏打开「山门见闻」。示例使用原生 HTML 和 `agentRuntimeV1`，所有操作在本机完成，不调用模型。

1. 选择「初版」并建立存档。在守卫视角点击「记录亲历」。切换到掌门后，掌门还不知道有人从东门离开。
2. 在掌门视角保存进度，再点击「收到公共告示」。切换到守卫可以看到，他尚未收到告示。插件在收到事件时才把它写入对应角色的私有记忆。
3. 读回最近进度。守卫仍记得东门，掌门不再持有后来收到的告示。展开装配预览可查看入选版本与预算。
4. 在「修订版」建立另一个存档。守卫改为巡山。重新打开初版时仍使用值夜的角色卡和初版的记忆。

[页面源码](ui/page.js)演示建立实例、选择主体、保存、读档和预览。插件拥有世界状态，宿主管理已交给它的角色卡和记忆。清除插件数据会删除这些存档。

下例复用页面中的 `request` 和 `scope` 函数，展示如何接入应用自己的整理步骤。只向获准的推理服务提交当前角色的材料。读档后丢弃旧的整理结果。

```js
async function consolidate(subjectId, evidence, infer) {
  const original = scope(subjectId)
  const pending = await request('memory', { action: 'dream_prepare', scope: original, evidence })
  if (!pending.pending) return
  const result = await infer(pending.prompt)
  return request('memory', {
    action: 'dream_commit', scope: original, snapshot: pending.snapshot, result,
  })
}
```

同一事件修订保持相同的 `id`、`revision` 和正文。每条结果的 `refs` 指向整理提示中的素材序号。详见[多角色与存档](../../../plugins/README.md#多角色与存档)和[受管记忆集合](../../../plugins/README.md#受管记忆集合)。
