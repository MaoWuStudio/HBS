// SPDX-License-Identifier: MPL-2.0
export const SKILL_TOOL_NAMES = ['skills_list', 'skills_read'] as const

export const SKILL_TOOL_DESCRIPTIONS = {
  skills_list: 'Search or page enabled skills (returns id, scope, name, description; read bodies via skills_read).',
  skills_read: 'Read an enabled skill\'s instructions (or optional UTF-8 resource file inside a builtin or plugin skill) by id and scope from the skill catalog.',
} as const

export function skillToolParameters(name: typeof SKILL_TOOL_NAMES[number]): Record<string, unknown> {
  const scope = { type: 'string', enum: ['system', 'profile', 'workspace'] }
  return name === 'skills_list' ? {
    type: 'object', properties: {
      query: { type: 'string', description: 'Words describing the task, skill name or file format. Omit to browse.' },
      cursor: { type: 'string', description: 'Continuation returned by the previous matching list call.' },
      scope,
    }, additionalProperties: false,
  } : {
    type: 'object', properties: {
      id: { type: 'string', description: 'Exact skill id from the skill catalog or skills_list (including any "extension:..." prefix, not only the display name).' },
      scope: { ...scope, description: 'Exact scope from the skill catalog or skills_list.' },
      resource: { type: 'string', description: 'Optional relative UTF-8 resource path inside a builtin or installed plugin skill (e.g. "references/mockups.md"). Omit to read its instructions.' },
    }, required: ['id', 'scope'], additionalProperties: false,
  }
}
