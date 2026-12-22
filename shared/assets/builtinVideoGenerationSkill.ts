// SPDX-License-Identifier: MPL-2.0
import { builtinGenerationSkillEntry } from './builtinGenerationSkill'

const builtinVideoGenerationSkillBody = [
  '',
  '# HBS 视频生成指南',
  '',
  '## 选择素材',
  '',
  '- 单个空镜或动作清楚的片段可直接文生视频。固定角色、商品外观或转场时，先看已有素材能否满足要求，未看过的本地图片用 `view_image` 核对主体、构图、光向和比例。',
  '- 起始构图用 `firstFramePath`，限定结尾时再搭配 `lastFramePath`。仅需借用形象或风格时用 `referenceImagePaths`，在提示词中逐张说明用途。按渠道支持的组合选用，部分渠道会拒绝首帧与参考图混用。',
  '- 使用可读取的工作区或自管生成图片（PNG、JPEG、WebP）。确需制作关键帧时，可用 `generate_image`，仅作中间素材时设 `delivery: "file_only"`，将返回的 `path` 用作帧或参考图路径。不要把附件地址当作本地路径。',
  '',
  '使用 Muse Video 2 时，按顺序在 `referenceVideoPaths` 和 `referenceAudioPaths` 中列出文件，在提示词中用 `@Video1`、`@Audio1` 标明各自用途。续拍时把原片路径单独放入 `previousVideoPath`，用 “the previous video” 指代原片。返回的是新增片段。输入视频也会计费。每段 MP4 或 MOV 至少 4 秒、24 fps，尺寸匹配输出画幅，所有输入视频合计最多 30 秒。参考音频和参考视频各最多 5 段。',
  '',
  '## 组织镜头和声音',
  '',
  '把用户要求的景别、运动顺序、时长和收尾写进同一段 `prompt`。例如「单一连续镜头。中景跟随骑手驶过拱桥，雨滴溅上车轮。镜头逐渐放慢，骑手从画面右侧离开，留下桥面倒影。只有雨声和车轮声，无对白。」',
  '',
  '多镜头可分段说明节奏，也可在需要独立剪辑时分别生成。复用角色和道具参考，核对前后镜头的视线、运动方向与光线。区分无对白、保留环境音和完全静音。仅在模型允许时用 `generateAudio: false` 关闭音轨。若用户要求静音且模型不支持，可用已获授权的媒体工具后处理并核验。',
  '',
  '## 检查与交付',
  '',
  '默认使用当前会话的视频生成设置，用户指定目标时按其要求选择。日常生成省略 `saveToPath`，用户指定项目路径时再填写。任务已提交且结果尚未取回时，先核对原任务状态，避免重复提交。',
  '',
  '有条件时用 `media_read` 核对转场、主体和声音，只报告实际检查过的内容。默认生成结果会交付到会话。仅供剪辑的片段设 `delivery: "file_only"`，后续用 `deliver_artifact` 交付最终成片，避免重复展示。',
  '',
].join('\n')

export function getBuiltinVideoGenerationSkillAssetEntries() {
  return [builtinGenerationSkillEntry({
    domain: 'video-generation',
    id: 'hbs-video-generation',
    name: 'HBS 视频生成',
    description: '用 generate_video 规划镜头运动、首尾帧过渡、跨镜头主体一致性和音轨，按需检查与交付成片。',
    body: builtinVideoGenerationSkillBody,
  })]
}
