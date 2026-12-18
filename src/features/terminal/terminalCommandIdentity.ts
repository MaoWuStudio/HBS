// SPDX-License-Identifier: MPL-2.0
export const TERMINAL_COMMAND_LANGUAGE = /^(?:shell|console|terminal|bash|sh|zsh|fish|powershell|pwsh|ps1|cmd|bat|batch)$/iu

export function terminalCommandSourceKey(root: HTMLDivElement | null, text: string, sessionId?: string): string {
  const owner = root?.closest<HTMLElement>('[data-hbs-reply-member], [data-message-id]')
  if (!owner || !root) return ''
  const messageId = owner.dataset.hbsReplyMember ?? owner.dataset.messageId
  const conversation = sessionId ?? owner.closest<HTMLElement>('[data-session-id]')?.dataset.sessionId
  const index = [...owner.querySelectorAll('[data-hbs-terminal-command]')].indexOf(root)
  return JSON.stringify([conversation, messageId, index, text])
}
