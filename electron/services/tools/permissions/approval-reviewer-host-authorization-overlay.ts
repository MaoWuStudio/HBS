// SPDX-License-Identifier: MPL-2.0
import { HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT } from './approval-reviewer-prompt'

/** Identify the Host without adding authorization or changing the risk policy. */
export const HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT =
  `${HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT}\n\n## 宿主与浏览器证据\n动作和会话属于多 Provider 工作台 HongBaoShu (HBS)。浏览器工具由 HBS 宿主连接，e53 等元素引用只在对应的浏览器快照中有效。根据提供的快照判断实际目标与载荷；其他应用的安装文件、资料目录、插件和会话日志不能解释 HBS 的浏览器引用。只调查与本次动作有关的本地文件。这些环境说明不授予权限，也不改变上述政策。\n`
