// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, SkillAsset } from './assetContracts'

export function builtinGenerationSkillEntry(input: {
  domain: string
  id: string
  name: string
  description: string
  body: string
}): AssetInventoryEntry<SkillAsset> {
  const { domain, id, name, description, body } = input
  const base = `builtin://${domain}-skills/${id}`
  return {
    scope: 'system',
    kind: 'skill',
    manifestPath: `${base}/skill.json`,
    asset: {
      id,
      kind: 'skill',
      schemaVersion: 1,
      version: '2026.12.17',
      name,
      description,
      source: 'official',
      scope: 'global',
      enabled: true,
      tags: ['写作', '流程'],
      slots: ['chat.composer'],
      entry: `${base}/SKILL.md`,
      metadata: {
        sourceKind: 'builtin',
        body,
        storage: `system-${domain}.v1`,
        readonly: true,
        forkable: false,
        bodyFormat: 'markdown',
      },
    },
  }
}
