// SPDX-License-Identifier: MPL-2.0
import { builtinGenerationSkillEntry } from './builtinGenerationSkill'

export function getBuiltinAudioGenerationSkillAssetEntries() {
  return [builtinGenerationSkillEntry({
    domain: 'audio-generation',
    id: 'hbs-audio-generation',
    name: 'HBS 音频生成',
    description: '用 generate_audio 生成独立音效、环境声与纯配乐，按需试听与交付 WAV。',
    body: `
# HBS 音频生成

## 选择模型

优先遵循当前音频路由。需要核实型号时，用 access_tool_catalog 的 @models 查询 audio。使用 modelRef 时省略 channelId 和 model。固定本地或禁止外发时，不得转到云端。

按模型目录中的用途、提示语言、时长范围和精度准备请求。采样步数和种子仅在模型支持时使用，通常沿用引擎默认值。时长由提示控制时只作为目标。只提交任务所需的文字。

## 制作与交付

独立事件用 sfx，连续背景用 ambience，纯器乐用 instrumental。说明声源、距离、变化和时间点。朗读使用语音合成。已有素材只改音量和时间点时优先本地剪辑。多轨分别生成会分别计费。

默认生成一次并直接交付可播放 WAV。写入项目时填写工作区相对 saveToPath。只作中间素材时设 delivery 为 file_only，处理完成后用 deliver_artifact 交付一次。获准时用 media_read 检查实际内容、事件数量与循环接缝。没有听过的内容不要声称已试听。

提交结果未知、下载中断或已暂存时先核对原任务，避免重复计费。
`,
  })]
}
