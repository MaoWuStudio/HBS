// SPDX-License-Identifier: MPL-2.0
import { BUILTIN_SETTINGS, type BuiltinSettingDefinition } from './settingsRegistry'

const nullable = <const T extends object>(schema: T) => ({ anyOf: [schema, { type: 'null' as const }] as const })

export function createSettingsToolParameters() {
  return { type: 'object', additionalProperties: false, properties: {
    read: nullable({ type: 'array', items: { type: 'string' }, description: 'Setting keys to read.' }),
    changes: nullable({ type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: {
      key: { type: 'string' }, value: {
        anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' },
          { type: 'object', properties: {} },
          { type: 'object', properties: { extensionId: { type: 'string' }, themeId: { type: 'string' } }, required: ['extensionId', 'themeId'], additionalProperties: false },
          { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, required: ['key', 'value'], additionalProperties: false } },
          { type: 'array', items: { type: 'object', properties: { providerId: { type: 'string' }, status: { type: 'string', enum: ['enabled', 'disabled'] }, maxResults: { type: 'integer', minimum: 1 }, region: { type: 'string' } }, required: ['providerId'], additionalProperties: false } },
        ],
        description: 'New value matching the setting type and allowed options below.',
      },
    } }, description: 'One change per key; validated before committing.' }),
  } } as const
}

export function settingsToolDescription(): string {
  const definitions = Object.entries(BUILTIN_SETTINGS).map(([key, raw]) => {
    const entry: BuiltinSettingDefinition = raw
    return `${key}: ${entry.label}; ${entry.agentAccess}; ${entry.type}${entry.type === 'choice' ? `=${entry.options.map((option) => option.value).join('|')}` : ''}${entry.nullable ? '|null' : ''}${entry.min === undefined ? '' : ` min=${entry.min}`}${entry.max === undefined ? '' : ` max=${entry.max}`}${entry.type === 'entries' || entry.type === 'theme' || entry.type === 'color' ? `; ${entry.description}` : ''}`
  })
  return [
    'Read or update HongBaoShu application settings via read and/or changes (use this tool for HongBaoShu UI/theme color changes rather than editing workspace source).',
    'Read appearance.extensionTheme to list installed theme choices. Appearance color settings (appearance.colors.*) accept #RRGGBB, a per-theme map ({common?, light?, dark?, paper?, eink?} with #RRGGBB or null), or null to reset; use appearance.colors.composerSendFill when only the send button fill should change. File-editor entries take a full [{key,value}] array (read first to preserve untouched entries; keys include ext:.md, mime:text/plain, detected:text, or absolute paths; open kinds: text, markdown, html, json, yaml, xml, csv, svg, image, pdf, audio, video, binary, unknown, custom, office).',
    'null means no explicit override. Search settings accept public provider patches (providerId, status, maxResults, region); use configure_service for credentials, connection tests, and remote MCP setup.',
    'userProfile.* fields require explicit user request and human confirmation. Settings marked never return manual settings links instead of writing.',
    ...definitions,
  ].join('\n')
}
