// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, type JsonValue } from '@hongbaoshu/harness-core'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { parseCommand, runtimeActions, readRuntimeFrame, type RuntimeToolName } from '@shared/gen-ui/runtimePreview'
import { requestRuntime } from '../../gen-ui/runtime-requests'
import { createProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import type { HbsHarnessToolHostOutcome, HbsHarnessToolRegistration } from './hbs-harness-tool-resolver'

const observations = new Set(['inspect','frame','pick'])
const commands = runtimeActions.filter(name => !observations.has(name) && name !== 'cancel')
export function previewRegistration(name: RuntimeToolName): HbsHarnessToolRegistration {
  const entry = getCanonicalToolRegistryEntry(name)!
  const inspect = name === 'inspect_runtime'
  const inputSchema = {
    type: 'object', additionalProperties: false,
    properties: {
      target: { type: 'string', description: 'Live target returned by inspect_runtime. Omit to list views.' },
      action: { type: 'string', enum: inspect ? [...observations] : commands,
        description: inspect ? 'Defaults to inspect for a target. frame returns an image.' : 'Use one of the advertised controls for this target.' },
      args: { type: 'object', additionalProperties: false, properties: inspect ? {
        x: { type: 'number', description: 'Normalized horizontal coordinate for pick (0–1).' },
        y: { type: 'number', description: 'Normalized vertical coordinate for pick (0–1).' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Optional state fields for inspect.' },
      } : {
        frames: { type: 'integer', minimum: 1, description: 'Number of steps.' },
        seconds: { type: 'number', minimum: 0, description: 'Seek position in seconds.' },
        rate: { type: 'number', description: 'Positive playback rate.' },
        name: { type: 'string', description: 'Scene or checkpoint name.' },
        inputJson: { type: 'string', description: 'For input only. JSON object following the input format reported by the view.' },
      } },
    },
    required: inspect ? [] : ['target','action'],
  }
  assertObjectJsonSchema(inputSchema)
  return { capabilityId: entry.capabilityId, concurrency: 'serial',
    definition: { name: entry.wireName, description: entry.description!, inputSchema } }
}

export async function runPreviewRequest(sessionId: string, name: string, args: Record<string,unknown>, signal: AbortSignal, assertCurrent: () => void): Promise<HbsHarnessToolHostOutcome> {
  const read = name === 'inspect_runtime'
  let sent = false
  try {
    const target = args.target
    if (!read && name !== 'control_runtime' || target !== undefined && (typeof target !== 'string' || !target.trim())
      || !target && (!read || args.action !== undefined || args.args !== undefined)) throw new Error('runtime_target_invalid')
    const action = args.action ?? (read ? 'inspect' : undefined)
    let params = args.args
    if (action === 'input') {
      if (!params || typeof params !== 'object' || typeof Reflect.get(params, 'inputJson') !== 'string') throw new Error('runtime_input_invalid')
      params = JSON.parse(Reflect.get(params, 'inputJson'))
    }
    const command = target ? parseCommand(action, params) : undefined
    if (command && (observations.has(command.action) !== read || command.action === 'cancel')) throw new Error('runtime_action_denied')
    assertCurrent()
    sent = true
    const result = await requestRuntime({ sessionId, target, command }, signal)
    assertCurrent()
    if (command?.action === 'frame') {
      const { image: url, ...facts } = readRuntimeFrame(result)
      const image = createProviderImageSidecar(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'))
      try {
        const data = image.takeBase64()
        if (!data) throw new Error('runtime_frame_invalid')
        return { status: 'completed', content: [
          { type: 'text', text: JSON.stringify({ target, ...facts }) },
          { type: 'image', width: image.width, height: image.height, source: { type: 'base64', mediaType: image.mediaType, data } },
        ] }
      } finally { image.dispose() }
    }
    const text = JSON.stringify(result)
    return { status: 'completed', content: [{ type: 'text', text }], programData: JSON.parse(text) as JsonValue }
  } catch (error) {
    return { status: signal.aborted ? 'cancelled' : 'failed', retryable: read && !signal.aborted,
      reasonCode: 'runtime_request_failed', ...(!sent ? { executed: false, targetStarted: false } : {}),
      content: [{ type: 'text', text: String(error) }] }
  }
}
