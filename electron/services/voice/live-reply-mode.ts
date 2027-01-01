// SPDX-License-Identifier: MPL-2.0

// These are complete, user-facing mode commands, not a classifier for tasks.
// A question, quotation or a request to mark one item must not unmute playback.
const commands = new Map<string, boolean>([
  ['切换到标注回复', true], ['切换成标注回复', true], ['切换为标注回复', true], ['切到标注回复', true],
  ['改成标注回复', true], ['改为标注回复', true], ['换成标注回复', true],
  ['用标注回复', true], ['使用标注回复', true], ['开启标注回复', true], ['打开标注回复', true], ['标注回复模式', true],
  ['切换到语音回复', false], ['切换成语音回复', false], ['切换为语音回复', false], ['切换回语音回复', false],
  ['切到语音回复', false], ['切回语音回复', false],
  ['改成语音回复', false], ['改为语音回复', false], ['改回语音回复', false], ['换成语音回复', false], ['换回语音回复', false],
  ['用语音回复', false], ['使用语音回复', false], ['开启语音回复', false], ['打开语音回复', false], ['关闭标注回复', false], ['语音回复模式', false],
  ['改成標註回覆', true], ['改成語音回覆', false],
  ['switch to on-screen replies', true], ['switch to annotation replies', true], ['use on-screen replies', true],
  ['switch to voice replies', false], ['use voice replies', false],
])

export function spokenReplyMode(words: string) {
  const command = words.trim().toLowerCase().replace(/[.!。！？?]+$/u, '').replace(/^(?:请|麻烦|帮我|please\s+)/u, '')
  return commands.get(command)
}

export type ConfirmReplyMode = (text: string, source: { epoch: symbol } | null | undefined) => boolean
