// SPDX-License-Identifier: MPL-2.0
import { BUILTIN_TOOL_DESCRIPTIONS, type BuiltinToolModelName } from './builtinToolDescriptions'
import { createClarificationToolParameters } from './clarification'
import { createChatAttachmentReadProperties } from '../contracts/chatAttachmentRead'

/** Portable model guidance and schemas; desktop wording is composed separately. */
export interface BuiltinToolModelDefinition {
  readonly description: string
  readonly createParameters: () => Record<string, unknown>
}

export const BUILTIN_TOOL_MODEL_DEFINITIONS = {
  ask_user_question: {
    description: BUILTIN_TOOL_DESCRIPTIONS.ask_user_question,
    createParameters: () => createClarificationToolParameters(),
  },
  file_read: {
    description: BUILTIN_TOOL_DESCRIPTIONS.file_read,
    createParameters: () => ({
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Concrete file path. Use a known path from the user or a previous tool result.',
        },
        offset: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based starting line for a bounded read window.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum line count. Defaults to 400 for a bounded window. Use nextOffset to continue.',
        },
        ...createChatAttachmentReadProperties(),
      },
      required: ['path'],
      additionalProperties: false,
    }),
  },
  glob_files: {
    description: BUILTIN_TOOL_DESCRIPTIONS.glob_files,
    createParameters: () => ({
      type: 'object',
      properties: {
        timeout_ms: { type: 'integer', minimum: 1, description: 'Optional scan time budget in milliseconds. Omit to scan until complete or cancelled. An incomplete scan is reported explicitly.' },
        cursor: { type: 'string', description: 'nextCursor from the previous page. Omit on the first page.' },
        include_other_workspaces: { type: 'boolean', description: 'Include other workspaces when access is approved.' },
        pattern: {
          type: 'string',
          description: 'Glob pattern relative to the selected search root, for example "src/**/*.ts". Use "*" or "dir/*" for directory browsing.',
        },
        path: {
          type: 'string',
          description: 'Optional directory to search; defaults to ".".',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description: 'Maximum matching paths to return. Defaults to 200 and is clamped to 1000.',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    }),
  },
  search_files: {
    description: BUILTIN_TOOL_DESCRIPTIONS.search_files,
    createParameters: () => ({
      type: 'object',
      properties: {
        timeout_ms: { type: 'integer', minimum: 1, description: 'Optional scan time budget in milliseconds. Omit to scan until complete or cancelled. An incomplete scan is reported explicitly.' },
        cursor: { type: 'string', description: 'nextCursor from the previous page. A page without matches is not a whole-history negative result.' },
        include_other_workspaces: { type: 'boolean', description: 'Request approved access to other workspaces.' },
        pattern: {
          type: 'string',
          description: 'Regular expression or keyword to search for. Wait for results before dependent reads.',
        },
        path: {
          type: 'string',
          description: 'Path to search; use "." for the workspace root.',
        },
        glob: {
          type: 'string',
          description: 'Optional file glob, for example "src/**/*.ts". A basename pattern such as "*.ts" matches at every depth.',
        },
        case_insensitive: {
          type: 'boolean',
          description: 'Match without case sensitivity.',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum number of result records to return. Defaults to 100.',
        },
        context_lines: {
          type: 'integer',
          minimum: 0,
          description: 'Number of context lines before and after each match.',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    }),
  },
  file_write: {
    description: BUILTIN_TOOL_DESCRIPTIONS.file_write,
    createParameters: () => ({
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Output path for a user-visible file.',
        },
        content: {
          type: 'string',
          description: 'Complete UTF-8 text content to create or replace.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    }),
  },
  file_edit: {
    description: BUILTIN_TOOL_DESCRIPTIONS.file_edit,
    createParameters: () => ({
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path to edit.',
        },
        edits: {
          type: 'array',
          minItems: 1,
          description: 'One or more same-file replacements. Use one item for a single edit. Items are applied sequentially in memory, so later old_string can match text produced by earlier edits. The file is written once after every edit succeeds; if any item fails, the original file is left unchanged.',
          items: {
            type: 'object',
            properties: {
              old_string: {
                type: 'string',
                minLength: 1,
                description: 'Exact text to replace, copied from observed content or the expected result of an earlier edit. Must be non-empty. Do not include line-number prefixes or metadata coordinates.',
              },
              new_string: {
                type: 'string',
                description: 'Replacement text. May be empty to remove the matched text.',
              },
              replace_all: {
                type: 'boolean',
                description: 'Replace every matching occurrence. Otherwise old_string must match exactly once.',
              },
            },
            required: ['old_string', 'new_string'],
            additionalProperties: false,
          },
        },
      },
      required: ['path', 'edits'],
      additionalProperties: false,
    }),
  },
  file_move: {
    description: BUILTIN_TOOL_DESCRIPTIONS.file_move,
    createParameters: () => ({
      type: 'object', additionalProperties: false, required: ['items'], properties: {
        items: { type: 'array', minItems: 1, description: 'Exact moves, including renames within one directory. Validate the entire batch first; stop on failure and report completed items.', items: {
          type: 'object', additionalProperties: false, required: ['path', 'destination_path'], properties: {
            path: { type: 'string', description: 'Exact source path.' },
            destination_path: { type: 'string', description: 'Exact new path, including the filename.' },
          },
        } },
      },
    }),
  },
  file_delete: {
    description: BUILTIN_TOOL_DESCRIPTIONS.file_delete,
    createParameters: () => ({
      type: 'object', additionalProperties: false, required: ['paths'], properties: {
        paths: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Exact files to delete. No directories or globs.' },
      },
    }),
  },
  web_fetch: {
    description: BUILTIN_TOOL_DESCRIPTIONS.web_fetch,
    createParameters: () => ({
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public http/https URL to observe. Do not use localhost, private IPs, metadata services, file/custom schemes, credential-bearing URLs, or authenticated/session URLs.',
        },
        purpose: {
          type: 'string',
          description: 'Optional short reason for this observation. Do not include secrets, tokens, private workspace content, or large code blocks.',
        },
        maxChars: {
          type: 'number',
          description: 'Optional maximum excerpt characters to return. Runtime clamps this to a bounded safe maximum.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    }),
  },
  web_search: {
    description: BUILTIN_TOOL_DESCRIPTIONS.web_search,
    createParameters: () => ({
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query sent to the configured search provider. The provider determines supported query syntax and length.',
        },
        maxResults: {
          type: 'number',
          description: 'Optional maximum number of normalized search results. Runtime clamps this to a bounded safe maximum.',
        },
        allowedDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional public domain allowlist, for example ["example.com"]. Use domains only, not URLs, paths, credentials, or wildcards.',
        },
        blockedDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional public domain blocklist. Use domains only, not URLs, paths, credentials, or wildcards.',
        },
        recency: {
          type: 'number',
          description: 'Optional maximum result age in days, from 1 to 365. Runtime applies this only to results with a publishedAt timestamp.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    }),
  },
  view_image: {
    description: BUILTIN_TOOL_DESCRIPTIONS.view_image,
    createParameters: () => ({
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Image file path for a vision-capable model.',
        },
        detail: {
          type: 'string',
          enum: ['auto', 'low', 'high', 'original'],
          description: 'Optional visual fidelity hint. Use "original" or "high" when inspecting small text, subtle facial/anatomical details, or dense UI.',
        },
        crop: {
          type: 'object',
          description: 'Optional rectangular region to zoom into before sending to the model (avoids full-image downscaling loss). Use unit="normalized" for 0..1000 coordinates (0,0 = top-left, 1000,1000 = bottom-right) or unit="px" for pixel coordinates.',
          properties: {
            x: { type: 'number', description: 'Left edge coordinate (>= 0).' },
            y: { type: 'number', description: 'Top edge coordinate (>= 0).' },
            width: { type: 'number', description: 'Region width (> 0).' },
            height: { type: 'number', description: 'Region height (> 0).' },
            unit: {
              type: 'string',
              enum: ['normalized', 'px'],
              description: 'Coordinate space: "normalized" (0..1000) or "px" (source image pixels).',
            },
          },
          required: ['x', 'y', 'width', 'height', 'unit'],
          additionalProperties: false,
        },
      },
      required: ['path'],
      additionalProperties: false,
    }),
  },
} as const satisfies Readonly<Record<BuiltinToolModelName, BuiltinToolModelDefinition>>

export type { BuiltinToolModelName } from './builtinToolDescriptions'
