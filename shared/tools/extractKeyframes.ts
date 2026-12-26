// SPDX-License-Identifier: MPL-2.0

export const EXTRACT_KEYFRAMES_TOOL_NAME = 'extract_keyframes' as const

export const MAX_KEYFRAMES = 12

export const EXTRACT_KEYFRAMES_DESCRIPTION =
  'Extract representative timestamped keyframes from a workspace video or current-session hongbaoshu://attachment/<id> video into the vision context.'

export function createExtractKeyframesParameters(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        minLength: 1,
        description: 'Workspace video path or current-session hongbaoshu://attachment/<id>.',
      },
      source_version: { type: 'string', description: 'Pin sourceVersion or the recording sha256.' },
      mode: {
        type: 'string',
        enum: ['scene', 'interval'],
        description: 'scene pairs frames immediately before/after strong changes (interval fallback). interval samples fixed steps.',
      },
      times_only: { type: 'boolean', description: 'Locate candidates by source timestamp without returning images.' },
      interval_sec: {
        type: 'number',
        minimum: 0,
        maximum: 600,
        description: 'Positive seconds between frames when mode="interval" (default 2).',
      },
      max_frames: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_KEYFRAMES,
        description: 'Maximum keyframes to return (default 6).',
      },
      start_sec: {
        type: 'number',
        minimum: 0,
        description: 'Inclusive start offset in source seconds. Defaults to 0.',
      },
      end_sec: {
        type: 'number',
        minimum: 0,
        description: 'Exclusive end offset in source seconds. Defaults to the end.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  }
}
