// SPDX-License-Identifier: MPL-2.0

export const EXTRACT_KEYFRAMES_TOOL_NAME = 'extract_keyframes' as const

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
      mode: {
        type: 'string',
        enum: ['scene', 'interval'],
        description: 'scene (default) detects visual transitions with fallback sampling; interval samples fixed steps.',
      },
      interval_sec: {
        type: 'number',
        minimum: 0.2,
        maximum: 600,
        description: 'Seconds between frames when mode="interval" (default 2).',
      },
      max_frames: {
        type: 'integer',
        minimum: 1,
        maximum: 12,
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
