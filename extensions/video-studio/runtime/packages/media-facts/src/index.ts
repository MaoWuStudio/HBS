// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { parseMediaAssetRecord, parseMediaFactIndex } from '../../contracts-store/src/contracts/facts.ts'
import { probeMedia } from './ingest/ffprobeParser.ts'
import { localPath, record, textField, toolsFrom } from './toolchain/process.ts'
import { detectAudioPeaks } from './signals/audioPeakDetector.ts'
import { detectBeatGrid } from './signals/beatGridDetector.ts'
import { SubtitleEvidence } from './signals/burnedSubtitleDetector.ts'
import { buildDualTranscript } from './signals/dualTranscriptBuilder.ts'
import { pcmFromFile } from './signals/pcm.ts'
import { decodeGrayFrames, measureMotion } from './signals/roiMotionDetector.ts'
import type { GrayFrame, MotionSample } from './signals/roiMotionDetector.ts'
import { splitShots } from './signals/shotBoundarySplitter.ts'
import { writeWaveformPyramid } from './signals/waveformPeaks.ts'

export { resolveMediaToolchain, checkLgplToolchain } from './toolchain/resolver.ts'
export type { MediaToolchain } from './toolchain/process.ts'
export { listedVideoEncoders, probeVideoEncoders } from './toolchain/hwEncoderProbe.ts'
export { probeMedia, parseProbeMetadata } from './ingest/ffprobeParser.ts'
export { readVfrPtsMap } from './ingest/vfrPtsMap.ts'
export { generateProxy } from './ingest/proxyGenerator.ts'
export { extractBoundaryFrame } from './ingest/boundaryFrameExtractor.ts'
export { computeWaveformPeaksFromStream } from './signals/waveformPeaks.ts'
export { detectAudioPeaks, detectBeatGrid, SubtitleEvidence, buildDualTranscript, decodeGrayFrames, measureMotion, splitShots }
export { alignTtsSentences } from './signals/dualTranscriptBuilder.ts'

/** Publish the complete fact sidecars as one generation. Failed/cancelled ingests leave no partial index. */
export async function analyzeMedia(input: unknown, signal?: AbortSignal) {
  const options = record(input)
  const toolchain = toolsFrom(options.toolchain)
  const sourcePath = localPath(options.sourcePath), outputDir = localPath(options.outputDir)
  const assetId = textField(options.assetId, '素材标识')
  const metadata = await probeMedia(toolchain, sourcePath, signal)
  const baseAsset = parseMediaAssetRecord({
    assetId, role: options.role, sourcePath, durationUs: metadata.durationUs, width: metadata.width,
    height: metadata.height, fpsRate: metadata.fpsRate, isVfr: metadata.isVfr, rotationDeg: metadata.rotationDeg,
    sampleRate: metadata.sampleRate, channels: metadata.channels
  })
  const { transcript, acousticEvents, unmappedAcousticEvents } = buildDualTranscript(options.asrResult ?? {}, assetId)
  await mkdir(outputDir, { recursive: true })
  const staging = await mkdtemp(join(outputDir, '.analysis-'))
  const final = join(outputDir, 'analysis-' + randomUUID())
  try {
    const motion: MotionSample[] = []
    const subtitle = new SubtitleEvidence()
    let vfrPtsMapPath: string | undefined
    if (metadata.videoIndex !== null) {
      await writeFile(join(staging, 'pts.json'), JSON.stringify({ ptsUs: metadata.ptsUs, keyframesUs: metadata.keyframesUs }), { signal })
      vfrPtsMapPath = join(final, 'pts.json')
      const video = { ...metadata, videoIndex: metadata.videoIndex }
      let previous: GrayFrame | undefined
      for await (const frame of decodeGrayFrames(toolchain, sourcePath, video, options.roi, signal)) {
        motion.push(measureMotion(frame, previous)); previous = frame
      }
      const stride = Math.max(1, Math.ceil(Math.sqrt(video.ptsUs.length)))
      let index = 0
      for await (const frame of decodeGrayFrames(toolchain, sourcePath, video, undefined, signal, false)) {
        if (index % stride === 0 || index === video.ptsUs.length - 1) subtitle.add(frame)
        index++
      }
    }
    let waveformPeaksPath: string | undefined
    let channels: number[][] = [], beatGridUs: number[] = []
    let speechSpansUs: { startUs: number; endUs: number }[] = [], silenceSpansUs: typeof speechSpansUs = []
    if (metadata.audioIndex !== null) {
      const index = metadata.audioIndex
      const stream = () => pcmFromFile(toolchain, sourcePath, index, metadata.channels, 24_000, signal)
      const wave = await writeWaveformPyramid(staging, stream(), metadata.channels)
      waveformPeaksPath = join(final, basename(wave))
      const activity = await detectAudioPeaks(stream(), metadata.channels, 24_000, metadata.fpsRate)
      channels = activity.channelPeaks
      speechSpansUs = activity.speechSpansUs
      silenceSpansUs = activity.silenceSpansUs
      beatGridUs = await detectBeatGrid(stream(), metadata.channels, 24_000)
    }
    const sub = subtitle.result()
    const shots = splitShots(assetId, motion, metadata.durationUs)
    const asset = parseMediaAssetRecord({
      ...baseAsset, shots, hasBurnedInSubtitles: sub.hasBurnedInSubtitles,
      burnedSubtitleCropRatio: sub.recommendedBottomCropRatio
    })
    const facts = parseMediaFactIndex({
      assetId, streams: metadata.streams, keyframesUs: metadata.keyframesUs,
      ...(vfrPtsMapPath ? { vfrPtsMapPath } : {}), ...(waveformPeaksPath ? { waveformPeaksPath } : {}),
      signals: { channelPeaks: channels, roiMotion: motion.map(f => f.motionScore), beatGridUs, speechSpansUs, silenceSpansUs },
      visualCatalog: { assetId, shots }, transcript, acousticEvents, unmappedAcousticEvents
    })
    signal?.throwIfAborted()
    await rename(staging, final)
    return { asset, facts, speechSpansUs, silenceSpansUs, unmappedAcousticEvents, channelLayout: metadata.channelLayout }
  } finally { await rm(staging, { recursive: true, force: true }) }
}
