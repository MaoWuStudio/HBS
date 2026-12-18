// SPDX-License-Identifier: MPL-2.0
/** Portable tool descriptions are shared by the catalog and parameter definitions. */
export const BUILTIN_TOOL_DESCRIPTIONS = {
  ask_user_question: 'Ask the user for information or a choice needed to complete the task.',
  file_read: 'Read a known file or retained session attachment. Files use a 1-based line offset and bounded line limit; attachments use format, start or cursor, and length.',
  glob_files: 'Find paths matching a glob pattern under the active filesystem read scope.',
  search_files: 'Search file contents with a regular expression. Supports file globs, case-insensitive matching, and bounded context lines.',
  file_write: 'Create a new text file or replace an existing file\'s complete text content. Pass the full content; use file_edit for targeted replacements.',
  file_edit: 'Replace exact text in an existing file. Group known replacements for the same file into one edits array, applied in order. The file is written once after every edit succeeds; a failed replacement leaves the file unchanged.',
  file_move: 'Move or rename exact paths in items[] as a pre-validated batch. Creates missing destination parent directories inside the workspace and never overwrites an existing path.',
  file_delete: 'Delete exact files in paths[]. The whole batch is validated before execution; partial results list completed and pending items.',
  web_fetch: 'Fetch content from a public web page.',
  web_search: 'Search public web sources.',
  view_image: 'Load a supported image for a vision-capable model. Supports full-image inspection, detail="original" for fine text or pixel verification, and optional crop to zoom into a rectangular region at 1:1 fidelity.',
} as const

export type BuiltinToolModelName = keyof typeof BUILTIN_TOOL_DESCRIPTIONS
