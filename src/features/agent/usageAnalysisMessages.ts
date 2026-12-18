// SPDX-License-Identifier: MPL-2.0
export const usageAnalysisMessages: Record<string, string> = {
  '查看数据表': 'Show table', '查看图表': 'Show chart', '合计': 'Total', '分析指标': 'Analysis metric',
  '请求': 'Requests', '命中率': 'Hit rate', '重试': 'Retries', '更多指标': 'More metrics',
  '可配对请求': 'Paired requests', '配对输入': 'Paired input', '取消固定': 'Unpin', '未归属': 'Unattributed',
  '模型请求包含重试。同一操作可能发出多次请求。': 'Includes retries. An operation can make multiple model requests.',
  '仅统计用量完整的请求。输入扣除缓存读取后加上输出。': 'Input minus cache reads, plus output. Only complete measurements count.',
  '有完整输入、缓存读取和输出记录的请求数 / 总请求数。': 'Requests with full input, cache read and output counts / all requests.',
  '能配对缓存读取和对应输入的请求数 / 总请求数。': 'Requests with both cache reads and matching input / all requests.',
  '同批可配对请求的缓存读取总量除以输入总量。': 'Total cache reads divided by matching input across paired requests.',
  '已标记为重试的请求数。重试后仍可能成功。': 'Requests marked as retries. They may still succeed.',
  '主机记录的任务执行次数，包含未调用模型的操作。': 'Task runs recorded by the host, including those without a model request.',
  '模型在后台收到的请求数，含重试。': 'Background model requests including retries.',
  '按上报值统计，输入已包含缓存读取和写入。': 'Reported input includes cache reads and writes.',
  '按上报值统计，缺少记录时显示横线。': 'Reported values only. A dash means no data was reported.',
  '缓存读取只统计有对应输入的记录。': 'Only cache reads with matching input are counted.',
  '占比 {{value}}': 'Share {{value}}', '复制标识': 'Copy ID', '复制失败': 'Copy failed', '已复制': 'Copied',
}
