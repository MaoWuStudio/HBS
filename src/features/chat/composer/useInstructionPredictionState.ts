// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  type InstructionPredictionSettingsPatch,
  type InstructionPredictionStateSnapshot,
  type InstructionPredictionSummarizeRequest,
  type InstructionPredictionSummarizeResult,
} from '@shared/agents/instructionPrediction'

import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'

const predictionRead = createConfigurationReadCache<InstructionPredictionStateSnapshot>((host, invalidate) => {
  host.onInstructionPredictionChanged?.(snapshot => { if (!snapshot?.scope || snapshot.scope === 'global') invalidate() })
})

const DEFAULT_SNAPSHOT: InstructionPredictionStateSnapshot = Object.freeze({
  settings: DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  profile: Object.freeze({
    content: '',
    updatedAt: null,
    pendingSignalCount: 0,
    totalSignalCount: 0,
  }),
})

export function useInstructionPredictionState(active = true) {
  const [state, setState] = useState(() => typeof window !== 'undefined' && active ? predictionRead.peek('snapshot') ?? DEFAULT_SNAPSHOT : DEFAULT_SNAPSHOT)
  const [loaded, setLoaded] = useState(() => typeof window !== 'undefined' && active && Boolean(predictionRead.peek('snapshot')))
  const revisionRef = useRef(0)

  const refresh = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.getInstructionPredictionState !== 'function') {
      setLoaded(true)
      return DEFAULT_SNAPSHOT
    }
    const requestRevision = ++revisionRef.current
    const next = await predictionRead.read('snapshot', () => window.workbench.getInstructionPredictionState(), true)
    if (requestRevision === revisionRef.current && next) {
      setState(next)
      setLoaded(true)
    }
    return next
  }, [])

  useEffect(() => {
    if (!active) return
    let mounted = true
    if (typeof window === 'undefined' || typeof window.workbench?.getInstructionPredictionState !== 'function') {
      setLoaded(true)
      return
    }
    const initialRevision = ++revisionRef.current
    void predictionRead.read('snapshot', () => window.workbench.getInstructionPredictionState(), !window.workbench.onInstructionPredictionChanged).then((snapshot) => {
      if (mounted && initialRevision === revisionRef.current && snapshot) {
        setState(snapshot)
        setLoaded(true)
      }
    }).catch(() => {
      if (mounted) setLoaded(true)
    })

    const unsubscribe = window.workbench.onInstructionPredictionChanged?.((snapshot) => {
      if (mounted && snapshot && (!snapshot.scope || snapshot.scope === 'global')) {
        revisionRef.current += 1
        predictionRead.write('snapshot', snapshot)
        setState(snapshot)
        setLoaded(true)
      }
    })
    return () => {
      mounted = false
      unsubscribe?.()
    }
  }, [active])

  const updateSettings = useCallback(async (patch: InstructionPredictionSettingsPatch) => {
    if (typeof window === 'undefined' || typeof window.workbench?.updateInstructionPredictionSettings !== 'function') {
      return state
    }
    const requestRevision = ++revisionRef.current
    const saved = await window.workbench.updateInstructionPredictionSettings(patch)
    if (requestRevision === revisionRef.current && saved) {
      predictionRead.write('snapshot', saved)
      setState(saved)
    }
    return saved
  }, [state])

  const saveProfile = useCallback(async (content: string) => {
    if (typeof window === 'undefined' || typeof window.workbench?.saveInstructionPredictionProfile !== 'function') {
      return state
    }
    const requestRevision = ++revisionRef.current
    const saved = await window.workbench.saveInstructionPredictionProfile(content)
    if (requestRevision === revisionRef.current && saved) {
      predictionRead.write('snapshot', saved)
      setState(saved)
    }
    return saved
  }, [state])

  const summarizeProfile = useCallback(async (
    request?: InstructionPredictionSummarizeRequest,
  ): Promise<InstructionPredictionSummarizeResult> => {
    if (typeof window === 'undefined' || typeof window.workbench?.summarizeInstructionPredictionProfile !== 'function') {
      return { ok: false, code: 'unavailable', message: '当前环境不支持提炼预测画像。' }
    }
    const result = await window.workbench.summarizeInstructionPredictionProfile(request)
    if (result.ok && !request?.sessionId && !request?.workspacePath) {
      revisionRef.current += 1
      predictionRead.invalidate('snapshot')
      setState((current) => ({ ...current, profile: result.profile }))
    }
    return result
  }, [])

  return {
    state,
    loaded,
    refresh,
    updateSettings,
    saveProfile,
    summarizeProfile,
  }
}
