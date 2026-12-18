// SPDX-License-Identifier: MPL-2.0
const GENERIC_MARKDOWN_SCOPE_PREFIXES = [
  'meta.',
  'text.html.markdown',
  'source.gfm',
] as const

function isGenericMarkdownScope(scope: string) {
  return GENERIC_MARKDOWN_SCOPE_PREFIXES.some((prefix) => scope === prefix || scope.startsWith(prefix))
}

export function pickPreferredTextMateScope(scopes: string[]) {
  const meaningfulScopes = scopes.filter((scope) => scope && !isGenericMarkdownScope(scope))
  if (meaningfulScopes.length > 0) {
    return meaningfulScopes[meaningfulScopes.length - 1]
  }

  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const scope = scopes[index]
    if (!scope) {
      continue
    }
    return scope
  }

  return ''
}
