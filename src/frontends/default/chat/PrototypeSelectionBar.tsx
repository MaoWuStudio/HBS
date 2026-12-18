// SPDX-License-Identifier: MPL-2.0
import { ChatSelectionTemplate, type ChatSelectionTemplateValues } from '../templates/ChatSelectionTemplate'
import { SideSelectionTemplate, type SideSelectionTemplateValues } from '../templates/SideSelectionTemplate'

/**
 * 正文选区浮条的两张菜单（主会话 / 侧边会话）合成一个按需加载的块：划词才出现的东西不进 Chat 默认闭包
 * 仅在实际使用时加载，减少 Chat 启动依赖。
 */
export function PrototypeSelectionBar(props: { side: SideSelectionTemplateValues } | { main: ChatSelectionTemplateValues }) {
  return 'side' in props ? <SideSelectionTemplate values={props.side} /> : <ChatSelectionTemplate values={props.main} />
}
