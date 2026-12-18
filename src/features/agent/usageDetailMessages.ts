// SPDX-License-Identifier: MPL-2.0
export const usageDetailMessages: Record<string, string> = {
  '候选表现': 'Suggestions', '模型用量': 'Model usage', '操作次数': 'Operations',
  '展示率': 'Shown', '采纳率': 'Accepted', '发送率': 'Sent',
  '展示 / 生成': 'Shown / generated', '发送 / 采纳': 'Sent / accepted',
  '采纳 / 展示，部分采纳也计入，每次操作只计一次。': 'Accepted / shown. Includes partial acceptances. Each operation counts once.',
  '交互记录': 'Interactions', '未完成原因': 'Incomplete operations',
  '按生成次数对照，交互可能重叠。未操作不计为拒绝。': 'Compared with generated results. Interactions may overlap. Inaction does not count as rejection.',
  '按已结束且未生成结果的操作次数对照。': 'Share of settled operations without a result.',
  '全部已计量 Token 除以采纳次数。用量缺测或无采纳时不计算。': 'All measured tokens divided by acceptances. Unavailable for incomplete usage or no acceptances.',
  '当前范围仅有模型请求记录。': 'Only model requests were recorded in this scope.',
  '当前范围没有模型请求。': 'No model requests in this scope.',
  '使用记录': 'Records', '筛选记录': 'Filter records', '时段口径': 'Time range',
  '更多用量指标': 'More usage metrics', '上一组': 'Previous page', '下一组': 'Next page', '页码': 'Page',
  '已预估请求': 'Requests with estimates', '选中记录': 'Selected record',
  '任务步骤': 'Task step', '适配器': 'Adapter', '能力': 'Capability',
  '复制{{name}}': 'Copy {{name}}', '未提供完整 Token 用量': 'Incomplete token usage',
}
