// SPDX-License-Identifier: MPL-2.0
export type WorkbenchNotificationKind = 'completed' | 'incomplete' | 'approval' | 'question' | 'failed' | 'subagent_completed'
export interface WorkbenchNotificationPreferences {
  completed: 'always' | 'unfocused' | 'never'
  approval: boolean
  question: boolean
  failed: boolean
  subagentCompleted: boolean
  system: boolean
  sound: boolean
  quietHours: { enabled: boolean; start: string; end: string }
}
export type WorkbenchNotificationPreferencesPatch = Partial<Omit<WorkbenchNotificationPreferences, 'quietHours'>> & { quietHours?: Partial<WorkbenchNotificationPreferences['quietHours']> }
export interface WorkbenchNotificationSettings { preferences: WorkbenchNotificationPreferences; desktopSupported: boolean }
export interface WorkbenchNotificationPresentation { id: string; sessionId: string; kind: WorkbenchNotificationKind; title: string; body: string }
export const WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL = 'workbench-notifications:settings' as const
export const WORKBENCH_NOTIFICATION_UPDATE_CHANNEL = 'workbench-notifications:update' as const
export const WORKBENCH_NOTIFICATION_OPEN_CHANNEL = 'workbench-notifications:open-session' as const
export const DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES: WorkbenchNotificationPreferences = {
  completed: 'unfocused', approval: true, question: true, failed: true, subagentCompleted: false,
  system: true, sound: false, quietHours: { enabled: false, start: '22:00', end: '08:00' },
}
