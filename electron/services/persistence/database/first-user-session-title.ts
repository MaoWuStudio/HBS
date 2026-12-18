// SPDX-License-Identifier: MPL-2.0
const BUILTIN_DRAFT_SESSION_TITLES = new Set(['', 'New Chat', '新对话'])

export function deriveFirstUserSessionTitle(input: Readonly<{
  currentTitle: string
  messageCount: number
  userContent: string
}>): string | null {
  if (
    input.messageCount !== 1
    || !BUILTIN_DRAFT_SESSION_TITLES.has(input.currentTitle.trim())
  ) return null

  const normalized = input.userContent.trim()
  if (!normalized) return null
  let prefix = ''
  let count = 0
  for (const codePoint of normalized) {
    if (count === 40) return `${prefix}...`
    prefix += codePoint
    count += 1
  }
  return prefix
}
