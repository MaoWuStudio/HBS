// SPDX-License-Identifier: MPL-2.0
import { BUILTIN_TOOL_DESCRIPTIONS, type BuiltinToolModelName } from './builtinToolDescriptions'

/** Preserve desktop model text while mobile consumes the portable definitions. */
export const DESKTOP_BUILTIN_TOOL_DESCRIPTIONS: Readonly<Record<BuiltinToolModelName, string>> = {
  ask_user_question: 'Ask the user 1–4 structured or free-text questions when missing preferences or decisions block progress.',
  file_read: 'Read local files, PDFs (pdf_text), notebooks (notebook), or read-only hongbaoshu:// resources. Local text uses 1-based offset/limit (or ranges[] / column_offset+column_limit); follow nextRead for more. Session attachments use format/start/cursor/length. Guide: hongbaoshu://help/tool-guides/reading.md.',
  glob_files: 'Find paths matching a glob (*, **, ?, braces, character classes; [[]/[]] for literal brackets). Newest-modified first by default; use preview="by_directory" for broad layout discovery, and pass fullList/nextGlob to cursor to page.',
  search_files: 'Search file contents or hongbaoshu:// resources with a ripgrep regex. Supports content, files_with_matches, or count; oversized output pages losslessly via nextGrep.',
  file_write: 'Create or replace a text file with complete content, or pass source_attachment to save an exact working copy of a session attachment without Base64 transcription.',
  file_edit: 'Edit an existing file via edits[] (sequential old_string -> new_string replacements committed atomically).',
  file_move: 'Move or rename exact paths in items[] as a pre-validated batch. Creates missing destination parent directories inside the workspace and never overwrites an existing path.',
  file_delete: 'Send exact files in paths[] to the system recycle bin (pre-validated batch; no directories or globs).',
  web_fetch: 'Fetch public HTTP(S) content as structured Markdown or raw text/JSON. Follow nextFetch across windows (concatenate all same-sourceVersion JSON windows before JSON.parse) or sourceFetch for raw HTML; use browser when client-rendered state is needed. Guide: hongbaoshu://help/tool-guides/web.md.',
  web_search: 'Search public web sources and return a bounded candidate batch of snippets (an empty list does not prove no matching pages exist).',
  view_image: 'Load a local image or current-session hongbaoshu://attachment/<id> image into a vision-capable model context.',
}
