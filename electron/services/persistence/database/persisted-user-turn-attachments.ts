// SPDX-License-Identifier: MPL-2.0
export function hasValidPersistedUserTurnAttachments(raw: string | null): boolean {
  if (!raw) return false
  try {
    const attachments = JSON.parse(raw) as unknown
    return Array.isArray(attachments)
      && attachments.length > 0
      && attachments.every((attachment) => (
        attachment
        && typeof attachment === 'object'
        && !Array.isArray(attachment)
        && (
          (attachment as { type?: unknown }).type === 'image'
          || (attachment as { type?: unknown }).type === 'file'
        )
        && typeof (attachment as { name?: unknown }).name === 'string'
        && Boolean((attachment as { name: string }).name.trim())
        && typeof (attachment as { content?: unknown }).content === 'string'
      ))
  } catch {
    return false
  }
}
