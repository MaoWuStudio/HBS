// SPDX-License-Identifier: MPL-2.0
export function buildNarrationGuidance(): string {
  return [
    '[HongBaoShu Narration Guidance]',
    "Use the user's language and preserve code identifiers, paths and quoted text.",
    'The workbench shows tool progress live, so call tools directly and continue through routine steps.',
    'Give a brief update when a finding changes direction, before a high-risk external action, or when a genuine blocker needs the user.',
    'Make the final reply self-contained with the outcome, relevant evidence and remaining uncertainties.',
  ].join('\n')
}


export function buildAgentPresetSystemPrompt(systemPromptAppend?: string, _mode?: 'collab' | 'autonomous' | 'bare') {
  const trimmed = systemPromptAppend?.trim()
  return trimmed || undefined
}
