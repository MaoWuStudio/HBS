// SPDX-License-Identifier: MPL-2.0
import type { PromptSegmentPlacement, SegmentSpec } from './types'

export interface PromptSegmentRegistry<TContext = unknown> {
  register: (spec: SegmentSpec<TContext>) => void
  registerMany: (specs: Array<SegmentSpec<TContext>>) => void
  get: (id: string) => SegmentSpec<TContext> | undefined
  list: (filter?: PromptSegmentRegistryFilter) => Array<SegmentSpec<TContext>>
  has: (id: string) => boolean
}

export interface PromptSegmentRegistryFilter {
  placement?: PromptSegmentPlacement
  source?: string
}

export function createPromptSegmentRegistry<TContext = unknown>(
  initialSpecs: Array<SegmentSpec<TContext>> = [],
): PromptSegmentRegistry<TContext> {
  const specs = new Map<string, SegmentSpec<TContext>>()

  const registry: PromptSegmentRegistry<TContext> = {
    register(spec) {
      if (specs.has(spec.id)) {
        throw new Error(`Duplicate PromptEnvelope registry segment id: ${spec.id}`)
      }
      specs.set(spec.id, spec)
    },
    registerMany(nextSpecs) {
      for (const spec of nextSpecs) {
        registry.register(spec)
      }
    },
    get(id) {
      return specs.get(id)
    },
    list(filter) {
      return [...specs.values()].filter((spec) => {
        if (filter?.placement && spec.placement !== filter.placement) {
          return false
        }
        if (filter?.source && spec.source !== filter.source) {
          return false
        }
        return true
      })
    },
    has(id) {
      return specs.has(id)
    },
  }

  registry.registerMany(initialSpecs)
  return registry
}
