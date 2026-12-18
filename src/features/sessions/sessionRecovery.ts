// SPDX-License-Identifier: MPL-2.0
import { createTranslator, type AppLocale } from '@shared/i18n/core'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import type { SessionFocusState } from '@/store'
import type { ActiveView } from '@shared/chat/workbenchMessageProtocol'
import {
  derivePreferredWorkbenchViewFromSnapshot,
  deriveSessionFocusFromSnapshot,
  parseSessionObjectStateSnapshot,
  SESSION_OBJECT_STATE_KEY,
} from '@/features/sessions/sessionObjectState'

export interface SessionRecoveryDiagnostics {
  activeView: ActiveView
  activeViewSource: 'preferredActiveView' | 'objectSnapshot' | 'default'
  sessionFocus: Omit<SessionFocusState, 'updatedAt'>
  sessionFocusSource: 'preferredSessionFocus' | 'objectSnapshot' | 'default'
}

function pickLocaleText(locale: AppLocale, zhCN: string, enUS: string) {
  return translateDeferredSourceText(locale, zhCN, enUS, createTranslator(locale))
}

export function describeRecoveryViewSource(
  source: SessionRecoveryDiagnostics['activeViewSource'],
  locale: AppLocale = 'zh-CN',
) {
  if (source === 'preferredActiveView') {
    return pickLocaleText(locale, '手动工作面', 'Manual surface')
  }
  if (source === 'objectSnapshot') {
    return pickLocaleText(locale, '对象快照回退', 'Object snapshot fallback')
  }
  return pickLocaleText(locale, '默认回退', 'Default fallback')
}

export function describeRecoveryFocusSource(
  source: SessionRecoveryDiagnostics['sessionFocusSource'],
  locale: AppLocale = 'zh-CN',
) {
  if (source === 'preferredSessionFocus') {
    return pickLocaleText(locale, '手动焦点', 'Manual focus')
  }
  if (source === 'objectSnapshot') {
    return pickLocaleText(locale, '对象快照回退', 'Object snapshot fallback')
  }
  return pickLocaleText(locale, '默认回退', 'Default fallback')
}

function normalizePreferredFocus(raw: unknown): Omit<SessionFocusState, 'updatedAt'> | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const candidate = raw as Record<string, unknown>
  const hasPath = typeof candidate.path === 'string'
  const hasTxnRef = typeof candidate.txnRef === 'string'
  const source = candidate.source === 'chat'
    || candidate.source === 'files'
    || candidate.source === 'diff'
    || candidate.source === 'runtime'
    ? candidate.source
    : undefined

  if (!hasPath && !hasTxnRef && candidate.path !== null) {
    return null
  }

  return {
    path: hasPath ? candidate.path as string : null,
    ...(typeof candidate.startLine === 'number' ? { startLine: candidate.startLine } : {}),
    ...(typeof candidate.endLine === 'number' ? { endLine: candidate.endLine } : {}),
    ...(hasTxnRef ? { txnRef: candidate.txnRef as string } : {}),
    ...(source ? { source } : {}),
  }
}

export function deriveSessionRecoveryDiagnostics(metadata: unknown): SessionRecoveryDiagnostics {
  const record = metadata && typeof metadata === 'object'
    ? metadata as Record<string, unknown>
    : null
  const snapshot = parseSessionObjectStateSnapshot(record?.[SESSION_OBJECT_STATE_KEY] ?? null)
  const preferredFocus = normalizePreferredFocus(record?.preferredSessionFocus ?? null)
  const snapshotFocus = deriveSessionFocusFromSnapshot(snapshot)
  const preferredActiveView = record?.preferredActiveView

  const activeView = typeof preferredActiveView === 'string'
    && (preferredActiveView === 'chat'
      || preferredActiveView === 'plan'
      || preferredActiveView === 'diff'
      || preferredActiveView === 'files'
      || preferredActiveView === 'runtime'
      || preferredActiveView === 'agent'
      || preferredActiveView === 'settings')
    ? preferredActiveView
    : snapshot
      ? derivePreferredWorkbenchViewFromSnapshot(snapshot)
      : 'chat'

  const sessionFocus = preferredFocus
    ?? (snapshotFocus
      ? {
          path: snapshotFocus.path,
          ...(snapshotFocus.txnRef ? { txnRef: snapshotFocus.txnRef } : {}),
          ...(typeof snapshotFocus.startLine === 'number' ? { startLine: snapshotFocus.startLine } : {}),
          ...(typeof snapshotFocus.endLine === 'number' ? { endLine: snapshotFocus.endLine } : {}),
          source: 'chat' as const,
        }
      : {
          path: null,
        })

  return {
    activeView,
    activeViewSource: typeof preferredActiveView === 'string'
      ? 'preferredActiveView'
      : snapshot
        ? 'objectSnapshot'
        : 'default',
    sessionFocus,
    sessionFocusSource: preferredFocus
      ? 'preferredSessionFocus'
      : snapshotFocus
        ? 'objectSnapshot'
        : 'default',
  }
}

export function formatSessionRecoveryDiagnostics(
  diagnostics: SessionRecoveryDiagnostics,
  locale: AppLocale = 'zh-CN',
): string {
  const focusParts = [
    diagnostics.sessionFocus.path ?? null,
    typeof diagnostics.sessionFocus.startLine === 'number'
      ? `L${diagnostics.sessionFocus.startLine}${typeof diagnostics.sessionFocus.endLine === 'number' && diagnostics.sessionFocus.endLine !== diagnostics.sessionFocus.startLine ? `-L${diagnostics.sessionFocus.endLine}` : ''}`
      : null,
    diagnostics.sessionFocus.txnRef ?? null,
  ].filter((part): part is string => Boolean(part))

  return [
    `view=${diagnostics.activeView}(${diagnostics.activeViewSource})`,
    `focus=${focusParts.join(' · ') || pickLocaleText(locale, 'none', 'none')}(${diagnostics.sessionFocusSource})`,
  ].join(' ')
}
