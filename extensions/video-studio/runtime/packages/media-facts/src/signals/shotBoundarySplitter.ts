// SPDX-License-Identifier: MPL-2.0
import { parseShotSegment } from '../../../contracts-store/src/contracts/facts.ts'
import type { ShotSegment } from '../../../contracts-store/src/contracts/facts.ts'
import type { MotionSample } from './roiMotionDetector.ts'

export function splitShots(assetId: string, samples: readonly MotionSample[], durationUs: number): ShotSegment[] {
  if (!Number.isSafeInteger(durationUs) || durationUs < 0) throw new RangeError('镜头时长无效')
  if (!samples.length) return []
  const shots: ShotSegment[] = []
  let first = 0
  function finish(end: number, endUs: number) {
    const startUs = samples[first]!.ptsUs
    if (endUs - startUs < 400_000) return
    let total = 0, count = 0
    for (let i = first + 1; i < end; i++) { total += samples[i]!.motionScore; count++ }
    const middle = (startUs + endUs) / 2
    let best = first
    for (let i = first + 1; i < end; i++) {
      if (!samples[i]!.isBlack && (samples[best]!.isBlack || Math.abs(samples[i]!.ptsUs - middle) < Math.abs(samples[best]!.ptsUs - middle))) best = i
    }
    shots.push(parseShotSegment({
      shotId: assetId + '-shot-' + startUs, startUs, endUs, avgMotion: count ? total / count : 0,
      representativePtsUs: samples[best]!.ptsUs, semanticTags: [], defaultAudioMode: 'mute'
    }))
  }
  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.motionScore >= 0.60) { finish(i, samples[i]!.ptsUs); first = i }
  }
  finish(samples.length, durationUs)
  return shots
}
