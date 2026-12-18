// SPDX-License-Identifier: MPL-2.0
import {
  explainBody,
  formatBody,
  improveWritingBody,
  proofreadBody,
} from './builtinWritingSkillBodies'
import type { AssetInventoryEntry, SkillAsset } from './assetContracts'

export type WritingSkillOutputKind = 'replacement' | 'answer'

export interface BuiltinWritingSkill {
  id: string
  name: string
  description: string
  scene: string
  input: string
  output: string
  outputKind: WritingSkillOutputKind
  body: string
  asset: SkillAsset
}

// Keep persisted asset identities stable while separating writing from page adapters.
const WRITING_SKILL_VERSION = '2026.05.19'
const WRITING_SKILL_STORAGE = 'system-selection-ai.v1'

type WritingSkillSeed = Omit<BuiltinWritingSkill, 'asset'>

const WRITING_SKILL_SEEDS: WritingSkillSeed[] = [
  {
    id: 'improve-writing',
    name: '改进写作',
    description: '提升选中文本的清晰度、简洁度和整体表达质量。',
    scene: '文本改写',
    input: '选中文本、当前页面上下文和用户补充要求',
    output: '可直接替换选区的改进文本',
    outputKind: 'replacement',
    body: improveWritingBody,
  },
  {
    id: 'proofread',
    name: '校对',
    description: '修正选中文本中的拼写、语法、标点和轻微格式错误。',
    scene: '文本校对',
    input: '选中文本、当前页面上下文和用户补充要求',
    output: '可直接替换选区的校对文本',
    outputKind: 'replacement',
    body: proofreadBody,
  },
  {
    id: 'explain',
    name: '解释',
    description: '用简洁语言解释选中的词语、短语或概念。',
    scene: '文本解释',
    input: '选中文本、当前页面上下文和用户补充要求',
    output: '面向用户的简短解释，不替换文档正文',
    outputKind: 'answer',
    body: explainBody,
  },
  {
    id: 'format',
    name: '重排格式',
    description: '只调整选中文本的 Markdown 或排版结构，不改写事实与措辞。',
    scene: '文本格式整理',
    input: '选中文本、当前页面上下文和用户补充要求',
    output: '可直接替换选区的格式化文本',
    outputKind: 'replacement',
    body: formatBody,
  },
]

function createWritingSkillAsset(seed: WritingSkillSeed): SkillAsset {
  return {
    id: seed.id,
    kind: 'skill',
    schemaVersion: 1,
    version: WRITING_SKILL_VERSION,
    name: seed.name,
    description: seed.description,
    source: 'official',
    scope: 'global',
    enabled: true,
    tags: ['写作'],
    slots: ['chat.composer'],
    entry: `builtin://selection-ai-skills/${seed.id}/SKILL.md`,
    inputContract: seed.input,
    outputContract: seed.output,
    metadata: {
      sourceKind: 'builtin',
      body: seed.body,
      skillOwner: { id: 'builtin.writing', name: '写作 · 内置' },
      storage: WRITING_SKILL_STORAGE,
      readonly: true,
      forkable: true,
      bodyFormat: 'markdown',
      output: {
        kind: seed.outputKind,
      },
    },
  }
}

const WRITING_SKILLS: BuiltinWritingSkill[] = WRITING_SKILL_SEEDS.map((seed) => ({
  ...seed,
  asset: createWritingSkillAsset(seed),
}))

export function getBuiltinWritingSkills(): readonly BuiltinWritingSkill[] {
  return WRITING_SKILLS
}

export function getBuiltinWritingSkillAssetEntries(): Array<AssetInventoryEntry<SkillAsset>> {
  return WRITING_SKILLS.map((skill) => ({
    scope: 'system',
    kind: 'skill',
    manifestPath: `builtin://selection-ai-skills/${skill.id}/skill.json`,
    asset: skill.asset,
  }))
}
