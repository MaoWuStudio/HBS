// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { AGENT_MANAGEMENT_CHANGED_CHANNEL } from '@shared/contracts/agentManagement'
import {
  auxiliaryChannels, parseAuxiliarySettings, parseAuxiliaryTarget,
} from '@shared/providers/auxiliaryRouting'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { auxiliarySnapshot, onAuxiliarySettingsSaved, saveAuxiliarySettings } from '../../services/config/auxiliary-routing-settings'
import { AuxiliaryError, runAuxiliaryInference } from '../../services/chat/selection-ai/auxiliary-inference'
import { getDb } from '../../services/persistence/database/app-database'
import { loadConfig } from '../../services/config/config-store'
import { modalitySnapshot } from '../../services/extensions/background-modality-routing'

function snapshot() {
  return { ...auxiliarySnapshot(), modalities: modalitySnapshot(loadConfig()) }
}

export function registerAuxiliaryRoutingHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const stop = onAuxiliarySettingsSaved(predictionChanged => {
    const win = getWindow()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'routing' })
    if (predictionChanged) void import('../../services/prediction/instruction-prediction-service')
      .then(module => module.publishPredictionChanges()).catch(() => console.warn('[Prediction] Failed to refresh settings'))
  })
  ipcMain.handle(auxiliaryChannels.read, event => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return snapshot()
  })
  ipcMain.handle(auxiliaryChannels.save, (event, raw: unknown, expected?: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (raw === undefined) throw new Error('invalid_auxiliary_settings')
    const settings = parseAuxiliarySettings(raw)
    saveAuxiliarySettings(settings, expected === undefined ? undefined : parseAuxiliarySettings(expected))
    return snapshot()
  })
  ipcMain.handle(auxiliaryChannels.test, async (event, raw: unknown, localOnly: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (typeof localOnly !== 'boolean') throw new Error('invalid_auxiliary_settings')
    const target = parseAuxiliaryTarget(raw)
    const runId = randomUUID()
    try {
      await runAuxiliaryInference({ task: 'test', plan: { targets: [target], localOnly }, systemPrompt: '',
        userPrompt: 'Reply with OK.', usage: { database: getDb(), rootRunId: runId, runId, trigger: 'manual',
          mode: 'foreground', executor: 'system', origin: 'system', workspacePath: null, operation: 'route_test' },
        consume(text) { if (!text.trim()) throw new AuxiliaryError('invalid_output') },
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof AuxiliaryError ? error.reason : 'unavailable' }
    }
  })
  return () => { stop(); for (const name of Object.values(auxiliaryChannels)) ipcMain.removeHandler(name) }
}
