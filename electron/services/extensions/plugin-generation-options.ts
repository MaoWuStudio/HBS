// SPDX-License-Identifier: MPL-2.0
import { isGenerationParameter } from '@shared/contracts/generationParameters'

/** Forward operation settings only. The host binds the destination and handles input files separately. */
export function pluginGenerationOptions(kind: 'image' | 'video', input: Readonly<Record<string, unknown>>) {
  // The single-file plugin contract cannot execute or recover chat image steps.
  // Never discard their intent and charge for an ordinary redraw.
  if (kind === 'image' && ['operation', 'layerCount', 'recoverStep'].some(key => input[key] !== undefined)) {
    throw new Error('unsupported_input')
  }
  const args: Record<string, unknown> = {}
  const keys = kind === 'video'
    ? ['aspectRatio', 'durationSec', 'resolution', 'generateAudio', 'fps', 'negativePrompt', 'seed', 'numFrames', 'steps', 'guidanceScale']
    : ['aspectRatio', 'size', 'imageSize', 'quality', 'background', 'outputFormat', 'seed', 'steps', 'guidanceScale', 'negativePrompt', 'n']
  for (const key of keys) {
    const value = input[key]
    if (value === undefined || !Object.hasOwn(input, key)) continue
    // Video and legacy image options retain their protocol-specific validation in the runtime.
    if (kind === 'image') {
      if (key === 'n' || key === 'steps' || key === 'guidanceScale') {
        if (typeof value !== 'number' || !Number.isFinite(value) || (key === 'n' && value !== 1)
          || (key === 'steps' && (!Number.isSafeInteger(value) || value < 1))) throw new Error('unsupported_input')
      } else if (key === 'seed' || key === 'background' || key === 'outputFormat') {
        if (!isGenerationParameter(key, value) || key === 'outputFormat' && value !== 'png' && value !== 'jpeg' && value !== 'webp') {
          throw new Error('unsupported_input')
        }
      } else if (typeof value !== 'string') throw new Error('unsupported_input')
    }
    args[key] = value
  }
  if (kind === 'image' && typeof args.size === 'string' && args.size.endsWith('K')) {
    if (args.imageSize !== undefined && args.imageSize !== args.size) throw new Error('unsupported_input')
    args.imageSize = args.size
    delete args.size
  }
  return args
}
