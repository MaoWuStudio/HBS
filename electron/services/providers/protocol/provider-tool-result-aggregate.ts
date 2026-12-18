// SPDX-License-Identifier: MPL-2.0
import {
  runtimePromptImageBase64ByteLength,
  type RuntimePromptImage,
} from '@shared/runtime/context/runtimePromptImage'

export interface ProviderToolResultAggregate {
  readonly contentBytes: number
  readonly imageCount: number
  readonly imageBytes: number
}

const resultAggregates = new WeakMap<object, ProviderToolResultAggregate>()
const listAggregates = new WeakMap<object, ProviderToolResultAggregate>()

const EMPTY_AGGREGATE: ProviderToolResultAggregate = Object.freeze({
  contentBytes: 0,
  imageCount: 0,
  imageBytes: 0,
})

function addAggregate(
  left: ProviderToolResultAggregate,
  right: ProviderToolResultAggregate,
): ProviderToolResultAggregate {
  return Object.freeze({
    contentBytes: left.contentBytes + right.contentBytes,
    imageCount: left.imageCount + right.imageCount,
    imageBytes: left.imageBytes + right.imageBytes,
  })
}

export function createProviderToolResultAggregate(
  contentBytes: number,
  images?: readonly RuntimePromptImage[],
): ProviderToolResultAggregate {
  let imageBytes = 0
  for (const image of images ?? []) {
    imageBytes += runtimePromptImageBase64ByteLength(image.data) ?? 0
  }
  return Object.freeze({
    contentBytes,
    imageCount: images?.length ?? 0,
    imageBytes,
  })
}

export function rememberProviderToolResultAggregate<T extends object>(
  result: T,
  aggregate: ProviderToolResultAggregate,
): T {
  if (Object.isFrozen(result)) resultAggregates.set(result, aggregate)
  return result
}

export function measureProviderToolResultListAggregate<T extends object>(
  results: readonly T[],
  measure: (result: T) => ProviderToolResultAggregate,
): ProviderToolResultAggregate {
  const cached = Object.isFrozen(results) ? listAggregates.get(results) : undefined
  if (cached) return cached
  let aggregate = EMPTY_AGGREGATE
  for (const result of results) {
    aggregate = addAggregate(aggregate, resultAggregates.get(result) ?? measure(result))
  }
  if (Object.isFrozen(results)) listAggregates.set(results, aggregate)
  return aggregate
}

export function appendProviderToolResultListAggregate<T extends object>(
  previous: readonly T[],
  next: readonly T[],
  result: T,
  measure: (result: T) => ProviderToolResultAggregate,
): ProviderToolResultAggregate {
  const aggregate = addAggregate(
    measureProviderToolResultListAggregate(previous, measure),
    resultAggregates.get(result) ?? measure(result),
  )
  if (Object.isFrozen(next)) listAggregates.set(next, aggregate)
  return aggregate
}
