// SPDX-License-Identifier: MPL-2.0
import { builtinPackages } from './localModelPackages'
import type { GenerationProtocol, LocalGenerationModel, LocalRuntimeSettings } from './localRuntime'

export const audioKinds = ['sfx', 'ambience', 'instrumental'] as const
export const MANAGED_AUDIO_MAX_SEED = 0x7fffffff
export type AudioKind = typeof audioKinds[number]
export interface AudioProfile {
  kinds: readonly AudioKind[]
  maxSeconds?: number
  minSeconds?: number
  durationDigits?: number
  defaultSeconds?: number
  steps?: readonly number[]
  defaultSteps?: number
  sampleRate?: number
  maxSeed?: number
  promptLanguage?: string
}

export interface PackageDescriptor {
  id: string
  model: string
  engineId: string
  engine: string
  kind: LocalGenerationModel['kind']
  protocol: GenerationProtocol
  hardware: string
  minimumCompute?: number
  license: string
  repository: string
  sizeGB: number
  audio?: AudioProfile
  plugin?: { packageId: string; version: string; engine: string; custom: boolean }
  basePackage?: string
  visual?: {
    sizes?: readonly string[]
    resolution?: string
    audio?: boolean
    negativePrompt?: boolean
    ratios?: readonly string[]
    durationSec?: number
    fps?: number
    maxFrames?: number
    modes?: readonly ('geometry' | 'textured')[]
    promptLanguage: string
    input: 'text'
  }
}

/** Only descriptive data crosses the UI boundary. Launchers, hashes and environment locks live in the host. */
export let localPackages: readonly PackageDescriptor[] = builtinPackages

export function publishEngineDescriptors(descriptors: readonly PackageDescriptor[]) {
  localPackages = [...builtinPackages, ...descriptors]
}

export const isEnginePackage = (id: unknown): id is string => typeof id === 'string' && /^ext-[a-f0-9]{40}$/u.test(id)

/** Both entry points register a normal channel. This loopback identity is never a network listener. */
export function managedRegistration(descriptor: PackageDescriptor, model: string, source: string | undefined, idleMinutes: number) {
  const baseUrl = 'http://127.0.0.1/hbs-managed/' + descriptor.id + (source ? '/' + encodeURIComponent(model) : '')
  const localRuntime: LocalRuntimeSettings = {
    engine: 'generation', startup: 'on-demand', generationProtocol: descriptor.protocol,
    managedPackage: descriptor.id, ...(source && { packageSource: source }), idleMinutes,
    generationModels: { [model]: { kind: descriptor.kind, enabled: true } },
  }
  return { baseUrl, localRuntime, displayName: model }
}

export const packageById = (id: unknown) => localPackages.find(item => item.id === id)
export const packageForModel = (id: string) => localPackages.find(item => item.model === id)

/** A repository is a source of weights, never a choice of code, Python modules, commands or arbitrary network origins. */
export function modelRepository(value: unknown) {
  if (typeof value !== 'string') return
  const match = /^(?:https:\/\/(huggingface\.co|modelscope\.cn)(?:\/models)?\/)?([\w-][\w.-]*\/[\w-][\w.-]*)\/?$/u.exec(value)
  if (match && !match[2].includes('..')) return { hub: match[1] ?? 'huggingface.co', repo: match[2] }
}

/** The worker contract follows a managed package, including custom weights.
 * A matching ID on an independent HTTP service or workflow proves nothing about its sampler. */
export function localAudioProfile(settings: LocalRuntimeSettings | undefined, model: string): AudioProfile {
  if (settings?.managedPackage) return {
    kinds: ['sfx', 'ambience'], ...packageById(settings.managedPackage)?.audio, maxSeed: MANAGED_AUDIO_MAX_SEED,
  }
  return { kinds: settings?.generationModels?.[model]?.audioKinds ?? ['sfx', 'ambience'] }
}
