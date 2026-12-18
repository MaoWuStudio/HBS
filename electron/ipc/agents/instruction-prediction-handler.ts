// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { ENVIRONMENT_CHANNEL } from '@shared/agents/predictionFacts'
import { PREDICTION_HISTORY_CHANNEL } from '@shared/agents/predictionHistory'
import { chatPredictionHistory } from '../../services/prediction/chat-prediction-history'
import { readConversationRequests } from '../../services/persistence/agent-usage-ledger'
import { getDb, getSessionById } from '../../services/persistence/database/app-database'
import { predictionLocation } from '../../services/prediction/prediction-location'
import { isDeepStrictEqual } from 'node:util'
import { LAYOUT_CHANNEL, parseCommandLayout } from '@shared/commands/commandLayout'
import { loadConfig, updateConfig, onPredictionPolicyChanged } from '../../services/config/config-store'
import {
  INSTRUCTION_PREDICTION_CHANNELS,
  type InstructionPredictionRequest,
  parseInstructionPredictionRequest,
  parseInstructionPredictionSignalInput,
  parseInstructionPredictionSummarizeRequest,
} from '@shared/agents/instructionPrediction'
import {
  invalidatePredictionRuns,
  inspectPredictionEnvironment,
  cancelInstructionPrediction,
  getInstructionPredictionState,
  onInstructionPredictionStateChanged,
  predictNextInstructions,
  previewInstructionPrediction,
  recordInstructionPredictionSignal,
  reviewPredictionLearning,
  summarizeInstructionPredictionProfile,
  updateInstructionPredictionProfileContent,
  updateInstructionPredictionSettingsState,
} from '../../services/prediction/instruction-prediction-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerInstructionPredictionHandlers(
  getWindow: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
): () => void {
  ipcMain.handle(LAYOUT_CHANNEL,(event,change:unknown)=>{
    assertHostPinnedMainFrame(event,getWindow,location)
    if(change===undefined)return parseCommandLayout(loadConfig(['commandLayout']).commandLayout??[])
    if(!change || typeof change!=='object' || !('before' in change) || !('after' in change))throw new Error('Invalid layout update')
    const after=parseCommandLayout(change.after),before=parseCommandLayout(change.before)
    updateConfig(current=>{
      if (!isDeepStrictEqual(parseCommandLayout(current.commandLayout??[]),before)) throw new Error('布局已更改，请重新打开。')
      return {commandLayout:after}
    })
    return after
  })
  const predicting = new Set<InstructionPredictionRequest>()
  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.ledger, (event, id: unknown, request: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (typeof id !== 'string' || !id || request !== undefined && typeof request !== 'string') throw new TypeError('Invalid ledger query')
    const row = getSessionById(id)
    if (!row || !predictionLocation(row).allowed) return []
    return readConversationRequests(getDb(), id, request)
  })
  ipcMain.handle(PREDICTION_HISTORY_CHANNEL, (event, request: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return chatPredictionHistory(request, sessionId => {
      for (const current of predicting) if (current.sessionId === sessionId) cancelInstructionPrediction(current.requestId)
    })
  })
  const stopPolicy = onPredictionPolicyChanged(invalidatePredictionRuns)
  ipcMain.handle(ENVIRONMENT_CHANNEL, (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return inspectPredictionEnvironment(raw)
  })
  const unsubscribe = onInstructionPredictionStateChanged(snapshot => {
    const window = getWindow()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(INSTRUCTION_PREDICTION_CHANNELS.changed, snapshot)
    }
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.preview, (event, request: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return previewInstructionPrediction(request)
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.getState, (event) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return getInstructionPredictionState()
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.updateSettings, (event, patch: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return updateInstructionPredictionSettingsState(patch)
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.saveProfile, (event, content: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return updateInstructionPredictionProfileContent(content)
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.summarizeProfile, async (event, rawRequest: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return await summarizeInstructionPredictionProfile(parseInstructionPredictionSummarizeRequest(rawRequest))
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.predict, async (event, rawRequest: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const request = parseInstructionPredictionRequest(rawRequest)
    predicting.add(request)
    try { return await predictNextInstructions(request) }
    finally { predicting.delete(request) }
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.cancel, (event, requestId: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return cancelInstructionPrediction(requestId)
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.recordSignal, (event, rawSignal: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return recordInstructionPredictionSignal(parseInstructionPredictionSignalInput(rawSignal))
  })

  ipcMain.handle(INSTRUCTION_PREDICTION_CHANNELS.review, (event, request: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return reviewPredictionLearning(request)
  })

  return () => {
    stopPolicy()
    invalidatePredictionRuns()
    unsubscribe()
    ipcMain.removeHandler(ENVIRONMENT_CHANNEL)
    ipcMain.removeHandler(LAYOUT_CHANNEL)
    ipcMain.removeHandler(PREDICTION_HISTORY_CHANNEL)
    for (const channel of [
      INSTRUCTION_PREDICTION_CHANNELS.ledger,
      INSTRUCTION_PREDICTION_CHANNELS.preview,
      INSTRUCTION_PREDICTION_CHANNELS.getState,
      INSTRUCTION_PREDICTION_CHANNELS.updateSettings,
      INSTRUCTION_PREDICTION_CHANNELS.saveProfile,
      INSTRUCTION_PREDICTION_CHANNELS.summarizeProfile,
      INSTRUCTION_PREDICTION_CHANNELS.predict,
      INSTRUCTION_PREDICTION_CHANNELS.cancel,
      INSTRUCTION_PREDICTION_CHANNELS.recordSignal,
      INSTRUCTION_PREDICTION_CHANNELS.review,
    ]) {
      ipcMain.removeHandler(channel)
    }
  }
}
