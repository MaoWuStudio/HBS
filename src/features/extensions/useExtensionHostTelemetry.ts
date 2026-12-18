// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import type { ExtensionWidgetContribution, ExtensionWidgetTone } from '@shared/extensions/extensionContracts'
import { useWorkbenchStore } from '@/store'
import { matchingSessionRateSample, useSessionRateLimits } from '@/features/chat/context/useSessionRateLimits'
import { useComposerObservation, useGitObservation, type ExtensionHostTelemetryContext } from './extensionTelemetryObservations'

export type { ExtensionHostTelemetryContext } from './extensionTelemetryObservations'

interface WidgetTelemetry {
  value: string
  /** Safe for the isolated plugin frame. Git branch names are local display text only. */
  publicValue: string
  progress?: number
  tone: ExtensionWidgetTone
}
const unknown: WidgetTelemetry = { value: '—', publicValue: '—', tone: 'neutral' }

function percentage(ratio: number, tone: ExtensionWidgetTone): WidgetTelemetry {
  const progress = Math.min(1, Math.max(0, ratio))
  const value = Math.round(progress * 100) + '%'
  return { value, publicValue: value, progress, tone }
}

function useConnectedMcpCount(sessionId: string | null, workspacePath?: string | null) {
  const [observation, setObservation] = useState<{ sessionId: string; workspacePath?: string | null; count: number }>()
  useEffect(() => {
    const host = window.workbench
    if (!sessionId || !host?.readConnectedMcpServerCount) return
    let sequence = 0
    const refresh = async () => {
      const request = ++sequence
      try {
        const count = await host.readConnectedMcpServerCount({ sessionId, workspacePath })
        if (sequence === request) setObservation({ sessionId, workspacePath, count })
      } catch {
        if (sequence === request) setObservation(undefined)
      }
    }
    const stop = [
      host.onConnectedMcpServersChanged?.(id => { if (!id || id === sessionId) void refresh() }),
      host.onServiceConnectionsChanged?.(refresh),
      host.onExtensionsChanged?.(refresh),
    ]
    void refresh()
    return () => { ++sequence; stop.forEach(release => release?.()) }
  }, [sessionId, workspacePath])
  return observation && observation.sessionId === sessionId && observation.workspacePath === workspacePath ? observation.count : undefined
}

export function useExtensionHostTelemetry(binding: ExtensionWidgetContribution['hostBinding'], context?: ExtensionHostTelemetryContext): WidgetTelemetry {
  const sessionId = useWorkbenchStore(state => context?.sessionId === undefined ? state.currentSessionId : context.sessionId)
  const composer = useComposerObservation(binding && sessionId ? sessionId : null, context?.draftScope)
  const workspacePath = useWorkbenchStore(state => {
    if (context?.workspacePath !== undefined) return context.workspacePath
    if (composer) return composer.workspacePath
    return sessionId && sessionId === state.currentSessionId ? state.currentWorkspace?.path : null
  })
  const repo = useGitObservation(binding === 'workspace.git-status' && sessionId ? workspacePath : null)
  const rates = useSessionRateLimits(binding === 'session.rate-limit' && composer?.provider ? sessionId : null)
  const connections = useConnectedMcpCount(binding === 'mcp.connected-count' ? sessionId : null, workspacePath)
  if (!sessionId) return unknown
  switch (binding) {
    case 'session.context-usage':
      return composer?.contextRatio !== undefined && Number.isFinite(composer.contextRatio)
        ? percentage(composer.contextRatio, composer.contextRatio >= 1 ? 'warning' : 'accent') : unknown
    case 'session.rate-limit': {
      const sample = matchingSessionRateSample(rates?.chat, composer)
      if (!sample) return unknown
      const ratios = sample.buckets.flatMap(({ remaining, limit }) =>
        remaining !== undefined && Number.isFinite(remaining) && limit !== undefined && Number.isFinite(limit) && limit > 0 ? [remaining / limit] : [])
      if (ratios.length) {
        const tightest = ratios.reduce((min, ratio) => Math.min(min, ratio))
        return percentage(tightest, tightest <= 0 || sample.httpStatus === 429 ? 'warning' : 'accent')
      }
      if (sample.httpStatus === 429) return { value: '429', publicValue: '429', tone: 'warning' }
      const known = sample.buckets.find(bucket => bucket.remaining !== undefined && Number.isFinite(bucket.remaining))
      if (!known) return unknown
      const value = String(known.remaining)
      return { value: value + ' ' + known.metric, publicValue: value, tone: known.remaining === 0 ? 'warning' : 'neutral' }
    }
    case 'workspace.git-status': {
      if (!repo) return unknown
      const count = String(repo.changes)
      return { value: repo.branch ? repo.branch + ' · ' + count : count, publicValue: count, tone: repo.changes ? 'accent' : 'neutral' }
    }
    case 'mcp.connected-count': {
      if (connections === undefined) return unknown
      const value = String(connections)
      return { value, publicValue: value, tone: connections ? 'success' : 'neutral' }
    }
    default: return unknown
  }
}
