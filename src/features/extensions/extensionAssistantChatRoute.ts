// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef } from 'react'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import {
  getSessionExtensionAssistantApp,
  matchesExtensionAssistantApp,
} from '@shared/extensions/extensionAssistantApp'
import type { ExtensionAppContribution, InstalledExtension } from '@shared/extensions/extensionContracts'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { isSessionArchived } from '@/features/sessions/sessionArchive'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { useWorkbenchStore } from '@/store'
import { extensionAppPath } from './ExtensionRegistry'

export interface HostChatAssistantTarget {
  readonly extensionId: string
  readonly packageId: string
  readonly appId: string
  readonly workspaceSlotId?: string
}

export interface ActiveHostChatAssistant {
  readonly extension: InstalledExtension
  readonly app: ExtensionAppContribution
  readonly path: string
  readonly target: HostChatAssistantTarget
}

export interface SidebarAssistantScope {
  readonly activeAssistant?: HostChatAssistantTarget | null
  readonly isolatedAssistants?: readonly HostChatAssistantTarget[]
}

export function isHostChatAssistantApp(app: ExtensionAppContribution | null | undefined): boolean {
  return Boolean(app && app.placement === 'workspace' && app.hostSurface === 'chat')
}

export function listEnabledHostChatAssistants(
  extensions: readonly InstalledExtension[],
  safeMode?: boolean,
): HostChatAssistantTarget[] {
  if (safeMode) return []
  const targets: HostChatAssistantTarget[] = []
  for (const extension of extensions) {
    if (!extension.enabled) continue
    for (const app of extension.contributes.apps) {
      if (!isHostChatAssistantApp(app)) continue
      targets.push({
        extensionId: extension.id,
        packageId: extension.packageId,
        appId: app.id,
        ...(app.workspaceSlot ? { workspaceSlotId: app.workspaceSlot } : {}),
      })
    }
  }
  return targets
}

export function resolveActiveHostChatAssistant(
  pathname: string,
  extensions: readonly InstalledExtension[],
  safeMode?: boolean,
): ActiveHostChatAssistant | null {
  if (safeMode || !pathname.startsWith('/apps/')) return null
  for (const extension of extensions) {
    if (!extension.enabled) continue
    for (const app of extension.contributes.apps) {
      if (!isHostChatAssistantApp(app)) continue
      const path = extensionAppPath(extension.id, app.id)
      if (path === pathname) {
        return {
          extension,
          app,
          path,
          target: {
            extensionId: extension.id,
            packageId: extension.packageId,
            appId: app.id,
            ...(app.workspaceSlot ? { workspaceSlotId: app.workspaceSlot } : {}),
          },
        }
      }
    }
  }
  return null
}

export function resolveSidebarAssistantScope(
  pathname: string,
  extensions: readonly InstalledExtension[],
  safeMode?: boolean,
): SidebarAssistantScope {
  const active = resolveActiveHostChatAssistant(pathname, extensions, safeMode)
  const isolatedAssistants = listEnabledHostChatAssistants(extensions, safeMode)
  return {
    activeAssistant: active?.target ?? null,
    isolatedAssistants,
  }
}

export function resolveSessionChatRoute(
  session: SessionInfo | null | undefined,
  extensions: readonly InstalledExtension[],
  safeMode?: boolean,
): string {
  const selection = getSessionExtensionAssistantApp(session)
  if (!selection || safeMode) return '/'
  const match = listEnabledHostChatAssistants(extensions, safeMode).find((target) =>
    matchesExtensionAssistantApp(selection, target),
  )
  return match ? extensionAppPath(match.extensionId, match.appId) : '/'
}

function assistantScopeKey(target: HostChatAssistantTarget): string {
  return `assistant:${target.extensionId}:${target.appId}`
}

function sessionTimestampMs(session: SessionInfo): number {
  const raw = session.updatedAt ?? session.createdAt
  const parsed = typeof raw === 'string' ? Date.parse(raw) : typeof raw === 'number' ? raw : NaN
  return Number.isFinite(parsed) ? parsed : 0
}

export function useHostChatAssistantSessionSync({
  activeAssistant,
  mainChatRoute,
  enabledAssistants,
}: {
  activeAssistant: ActiveHostChatAssistant | null
  mainChatRoute: boolean
  enabledAssistants: readonly HostChatAssistantTarget[]
}): void {
  const actions = useHbsSessionActions()
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const rememberedByScopeRef = useRef(new Map<string, string | null>())
  const prevScopeRef = useRef<string | null>(null)
  const requestEpochRef = useRef(0)

  const scopeKey = useMemo(() => {
    if (activeAssistant) return assistantScopeKey(activeAssistant.target)
    if (mainChatRoute) return 'main'
    return null
  }, [activeAssistant, mainChatRoute])

  // Continuously track the active session inside its owning scope.
  useEffect(() => {
    if (!scopeKey) return
    const sessions = useWorkbenchStore.getState().sessions
    const current = currentSessionId ? sessions.find((entry) => entry.id === currentSessionId) ?? null : null
    if (activeAssistant) {
      if (current && matchesExtensionAssistantApp(getSessionExtensionAssistantApp(current), activeAssistant.target)) {
        rememberedByScopeRef.current.set(scopeKey, current.id)
      }
      return
    }
    if (scopeKey === 'main') {
      const ownedByActiveAssistant = Boolean(
        current
        && enabledAssistants.some((target) =>
          matchesExtensionAssistantApp(getSessionExtensionAssistantApp(current), target),
        ),
      )
      if (!ownedByActiveAssistant) {
        rememberedByScopeRef.current.set('main', currentSessionId)
      }
    }
  }, [activeAssistant, currentSessionId, enabledAssistants, scopeKey])

  // Switch active conversation cleanly when moving between Main Chat and a host-chat assistant.
  useEffect(() => {
    if (!scopeKey) return
    const prevScope = prevScopeRef.current
    prevScopeRef.current = scopeKey
    if (prevScope === scopeKey) return

    const state = useWorkbenchStore.getState()
    const current = state.currentSessionId
      ? state.sessions.find((entry) => entry.id === state.currentSessionId) ?? null
      : null

    const belongsToScope = (session: SessionInfo): boolean => {
      const selection = getSessionExtensionAssistantApp(session)
      if (activeAssistant) {
        return matchesExtensionAssistantApp(selection, activeAssistant.target)
      }
      return !enabledAssistants.some((target) => matchesExtensionAssistantApp(selection, target))
    }

    if (activeAssistant) {
      if (current && belongsToScope(current)) {
        rememberedByScopeRef.current.set(scopeKey, current.id)
        return
      }
    } else if (!current || belongsToScope(current)) {
      return
    }

    const rememberedDefined = rememberedByScopeRef.current.has(scopeKey)
    const rememberedId = rememberedByScopeRef.current.get(scopeKey)
    const validRemembered = typeof rememberedId === 'string'
      ? state.sessions.find((entry) => (
          entry.id === rememberedId
          && isUserFacingSession(entry)
          && !isSessionArchived(entry)
          && belongsToScope(entry)
        )) ?? null
      : null

    const fallbackCandidate = !rememberedDefined || (rememberedId !== null && !validRemembered)
      ? [...state.sessions]
          .filter((entry) => (
            isUserFacingSession(entry)
            && !isUnfinalizedProvisionalDraftSession(entry)
            && !isSessionArchived(entry)
            && belongsToScope(entry)
          ))
          .sort((left, right) => sessionTimestampMs(right) - sessionTimestampMs(left))[0] ?? null
      : null

    const nextSessionId = validRemembered?.id ?? (rememberedId === null ? null : fallbackCandidate?.id ?? null)
    if (nextSessionId === state.currentSessionId) return

    const epoch = ++requestEpochRef.current
    const switchPromise = nextSessionId === null
      ? actionsRef.current.beginDraft()
      : actionsRef.current.activate({ sessionId: nextSessionId })
    void switchPromise.then((result) => {
      if (epoch !== requestEpochRef.current) return
      if (!result.ok && result.error.code !== 'cancelled') {
        useWorkbenchStore.getState().addToast({ type: 'error', message: result.error.message })
      }
    }).catch(() => {})
  }, [activeAssistant, enabledAssistants, scopeKey])
}
