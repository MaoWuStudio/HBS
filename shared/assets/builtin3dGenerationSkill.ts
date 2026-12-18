// SPDX-License-Identifier: MPL-2.0
import { builtinGenerationSkillEntry } from './builtinGenerationSkill'

const builtin3dGenerationSkillBody = [
  '',
  '# HBS 3D 模型生成指南',
  '',
  '## 选择一种输入',
  '',
  '一次调用只传 `prompt`、`sourceImage`、`viewUrls` 中的一种，默认使用当前会话的 3D 生成设置，用户指定目标时按其要求选择。',
  '',
  '- **文字**　用 `prompt` 描述主体轮廓、部件比例、结构关系和材质。例如「一把矮圆陶壶，短嘴微微上翘，对侧是弧形壶把，壶盖与壶身有一道细缝，表面为青釉」。',
  '- **单图**　用 `sourceImage` 传可读取的工作区或自管生成图片（PNG、JPEG、WebP），省略 `prompt`。未看过的本地图片先用 `view_image` 核对遮挡与裁切。固定外观时优先复用合适素材。确需制作基准图时可用 `generate_image`，让主体完整入画、轮廓清楚，选择便于看清结构的角度、简洁背景与柔和光线。仅作中间素材时设 `delivery: "file_only"`，把返回的 `path` 交给 `sourceImage`。',
  '- **多视图**　混元 3D 的 `viewUrls` 仅使用用户为此提供的公开 HTTPS 图片地址，包含 `front` 和至少一个其他视角。核对同一主体的比例与方向。链接不能含凭据、查询参数或片段。不要填入本地路径或附件地址，也不要擅自上传素材。',
  '',
  '## 网格、材质与迭代',
  '',
  '只看造型可用 `mode: "geometry"`，此时省略纹理分辨率和 PBR 选项。需要贴图时用 `mode: "textured"`，按模型支持和材质需求选用 `pbr`、`textureResolution`。有明确面数预算时再指定 `faceCount`。',
  '',
  '日常生成省略 `outputPath`，写入指定项目目录时使用 `.glb` 后缀。默认会话交付支持交互预览，无需重复调用 `deliver_artifact`。仅供后续加工的模型设 `delivery: "file_only"`，再交付最终文件。',
  '',
  '收到视图批注时，先定位部位和修改目标，区分造型、贴图与观察角度。需保留原拓扑时优先用可用的网格编辑工具。需要重建时可先修改基准图，再用新图生成独立版本。保留原件，说明哪些变化需要用户在预览中复核。',
  '',
].join('\n')

export function getBuiltin3dGenerationSkillAssetEntries() {
  return [builtinGenerationSkillEntry({
    domain: 'model3d-generation',
    id: 'hbs-3d-generation',
    name: 'HBS 3D 模型生成',
    description: '用 generate_3d 从文字、单图或公开多视图生成 GLB，按造型、材质和预览批注选择输入与迭代方式。',
    body: builtin3dGenerationSkillBody,
  })]
}
