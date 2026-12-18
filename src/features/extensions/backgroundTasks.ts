// SPDX-License-Identifier: MPL-2.0
import type { BackgroundCommand, BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'

export async function readBackgroundTasks(
  command: BackgroundCommand = { action: 'catalog' },
): Promise<BackgroundTaskInfo[]> {
  const host = window.workbench
  if (!host?.extensionsBackgroundTasks) {
    if (command.action === 'list' || command.action === 'catalog') return []
    throw new Error('background_unavailable')
  }
  const result = await host.extensionsBackgroundTasks(command)
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}
