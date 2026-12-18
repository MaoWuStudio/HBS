// SPDX-License-Identifier: MPL-2.0
import { createWriteStream } from 'node:fs'
import { copyFile, rm, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { join, extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseEditIntent } from '../../../../contracts-store/src/index.ts'
import { writeIntent } from '../../../../contracts-store/src/store/projectRepo.ts'
import {
  alignTtsSentences,
  analyzeMedia,
  probeMedia,
  generateProxy,
  extractBoundaryFrame,
  buildDualTranscript,
} from '../../../../media-facts/src/index.ts'
import { access, field, id, storedPath, slotFile } from '../engine.ts'
import type { Engine, Params, ProjectAccess, ToolContext } from '../engine.ts'
import { below, component, openLease } from '../leaseAndSlotResolver.ts'
import { currentIntent } from './videoTimelineTool.ts'

export const mediaActions = [
  'ingest_leased_file',
  'ingest_plugin_media',
  'get_facts',
  'probe_asset',
  'start_proxy_job',
  'build_waveform',
  'analyze_signals',
  'split_broll_shots',
  'detect_burned_subtitles',
  'build_dual_transcript',
  'extract_boundary_frame',
] as const

function launchProxyJob(engine: Engine, project: ProjectAccess, assetId: string) {
  return engine.launch(project, 'start_proxy_job', { assetId }, async (work) => {
    const tools = await engine.encoding(work.signal)
    const asset = engine.projects.getAsset(project.id, assetId)
    if (!asset) throw Error('素材不存在')
    const source = await storedPath(engine, project, asset.sourcePath)
    return engine.withOutput(project, 'proxy', async (dir) => {
      const path = join(dir, 'preview.mp4')
      await generateProxy(
        tools,
        source,
        path,
        tools.encoder,
        (us) => work.progress(Math.min(99, (us / Math.max(1, asset.durationUs)) * 100), '生成代理'),
        work.signal,
      )
      work.signal.throwIfAborted()
      const latest = engine.projects.getAsset(project.id, assetId)
      if (!latest) throw Error('素材不存在')
      return engine.projects.saveAsset(project.id, { ...latest, proxyPath: path })
    })
  })
}

function claimBootstrapOnce(engine: Engine, projectId: string, scopeKey: string): boolean {
  const res = engine.db
    .prepare('INSERT OR IGNORE INTO studio_bootstraps(projectId,scopeKey,createdAt) VALUES (?,?,?)')
    .run(projectId, scopeKey, Date.now())
  return Number(res.changes) === 1
}

function bootstrapPrimaryClipTx(
  engine: Engine,
  projectId: string,
  asset: { assetId: string; durationUs: number; width: number; height: number; role: string },
): boolean {
  if (asset.role !== 'spine' || asset.durationUs <= 0) return false
  const intent = currentIntent(engine, projectId)
  if (intent.clips.length > 0) return false
  if (!claimBootstrapOnce(engine, projectId, 'primary_clip')) return false
  const clipId = 'clip-' + asset.assetId.slice(0, 8)
  const nextSpine =
    intent.spineSource.kind === 'chunked_tts' && intent.spineSource.sentences.length === 0
      ? { kind: 'video_audio' as const, assetId: asset.assetId, hasCameraTrack: asset.width > 0 && asset.height > 0 }
      : intent.spineSource
  const nextIntent = parseEditIntent({
    ...intent,
    spineSource: nextSpine,
    clips: [
      {
        clipId,
        assetId: asset.assetId,
        sourceStartUs: 0,
        sourceEndUs: Math.max(1, Math.round(asset.durationUs)),
        speed: 1,
        volumeDb: 0,
        muted: false,
        voiceDenoise: false,
        lutId: null,
        lutIntensity: 0,
        exposure: 0,
        contrast: 0,
        temperature: 0,
        cameraPreset: 'none',
        zoomScale: 1,
        ...(intent.aspect === '9:16_dual' ? { dualScreenSplitRatio: 0.35 } : {}),
        status: 'ready',
      },
    ],
  })
  writeIntent(engine.db, nextIntent)
  engine.changed(projectId, { action: 'bootstrap_primary_clip', assetId: asset.assetId, clipId })
  return true
}

export async function mediaFacts(context: ToolContext, args: Params) {
  const engine = context.engine,
    project = access(context, args)
  if (args.action === 'ingest_leased_file') {
    const assetId = args.assetId === undefined ? randomUUID() : id.parse(args.assetId)
    const role = z
      .enum(['spine', 'broll', 'bgm', 'sfx', 'still', 'ai_video', 'motion_card'])
      .parse(args.role ?? 'spine')
    const autoBootstrap = z.boolean().optional().parse(args.autoBootstrap) ?? false
    const lease = await openLease(context.grants, field(args, 'leaseId'))
    try {
      return engine.launch(
        project,
        'ingest_leased_file',
        { assetId, leaseId: lease.entry.leaseId, sourceName: lease.entry.name, role, autoBootstrap },
        async (work) => {
          let dir: string | undefined,
            published = false
          try {
            work.signal.throwIfAborted()
            dir = await engine.output(project, 'media')
            const suffix = extname(lease.entry.name)
            const path = join(dir, 'source' + (/^[.][a-z0-9]+$/i.test(suffix) ? suffix : ''))
            await pipeline(
              lease.handle.createReadStream({ autoClose: false }),
              createWriteStream(path, { flags: 'wx' }),
              { signal: work.signal },
            )
            await lease.verify()
            work.progress(20, '分析已导入的素材')
            const result = await analyzeMedia(
              {
                toolchain: await engine.tools(),
                assetId,
                role,
                sourcePath: path,
                outputDir: dir,
                asrResult: args.asrResult,
              },
              work.signal,
            )
            work.signal.throwIfAborted()
            // Keep the complete fact index addressable without copying a long video's per-frame arrays through every job poll.
            const factsPath = join(dir, 'facts.json')
            await writeFile(factsPath, JSON.stringify(result.facts), { flag: 'wx', signal: work.signal })
            work.signal.throwIfAborted()
            let bootstrappedClip = false
            engine.db.exec('BEGIN IMMEDIATE')
            try {
              if (engine.projects.getAsset(project.id, assetId)) throw Error('素材 ID 已存在')
              engine.projects.saveAsset(project.id, result.asset)
              engine.projects.saveFactIndex(project.id, result.facts)
              if (autoBootstrap) {
                bootstrappedClip = bootstrapPrimaryClipTx(engine, project.id, result.asset)
              }
              engine.db.exec('COMMIT')
              published = true
            } catch (err) {
              engine.db.exec('ROLLBACK')
              throw err
            }
            let proxyJobId: string | null = null
            if (
              autoBootstrap &&
              result.asset.width > 0 &&
              result.asset.height > 0 &&
              result.asset.role !== 'still' &&
              !result.asset.proxyPath &&
              claimBootstrapOnce(engine, project.id, 'proxy:' + assetId)
            ) {
              const proxyJob = launchProxyJob(engine, project, assetId)
              proxyJobId = proxyJob.jobId
            }
            return {
              assetId,
              durationUs: result.asset.durationUs,
              sourcePath: path,
              sourceFile: slotFile(project, path),
              factsPath,
              factsFile: slotFile(project, factsPath),
              bootstrappedClip,
              proxyJobId,
            }
          } finally {
            await lease.handle.close()
            if (dir && !published) await rm(dir, { recursive: true, force: true })
          }
        },
      )
    } catch (err) {
      await lease.handle.close()
      throw err
    }
  }
  if (args.action === 'ingest_plugin_media') {
    const fileName = component(field(args, 'fileName'))
    const assetId = args.assetId === undefined ? randomUUID() : id.parse(args.assetId)
    const role = z
      .enum(['spine', 'broll', 'bgm', 'sfx', 'still', 'ai_video', 'motion_card'])
      .parse(args.role ?? 'still')
    const pluginMediaPath = await below(engine.root, ['media', fileName])
    const suffix = extname(fileName)
    const dir = await engine.output(project, 'media')
    let published = false
    try {
      const destPath = join(dir, 'source' + (/^[.][a-z0-9]+$/i.test(suffix) ? suffix : ''))
      await copyFile(pluginMediaPath, destPath)
      const result = await analyzeMedia({
        toolchain: await engine.tools(),
        assetId,
        role,
        sourcePath: destPath,
        outputDir: dir,
      })
      const facts =
        args.ttsSentences !== undefined
          ? { ...result.facts, transcript: alignTtsSentences(args.ttsSentences, assetId) }
          : result.facts
      const factsPath = join(dir, 'facts.json')
      await writeFile(factsPath, JSON.stringify(facts), { flag: 'wx' })
      engine.db.exec('BEGIN IMMEDIATE')
      try {
        if (engine.projects.getAsset(project.id, assetId)) throw Error('素材 ID 已存在')
        engine.projects.saveAsset(project.id, result.asset)
        engine.projects.saveFactIndex(project.id, facts)
        engine.db
          .prepare('INSERT OR REPLACE INTO studio_asset_media(projectId,assetId,pluginMediaFileName) VALUES (?,?,?)')
          .run(project.id, assetId, fileName)
        engine.changed(project.id, { action: 'ingest_plugin_media', assetId, role })
        engine.db.exec('COMMIT')
        published = true
      } catch (err) {
        engine.db.exec('ROLLBACK')
        throw err
      }
      return {
        asset: result.asset,
        facts,
        sourceFile: slotFile(project, destPath),
        pluginMediaUrl: '/__plugin-data/media/' + fileName,
      }
    } finally {
      if (!published) await rm(dir, { recursive: true, force: true })
    }
  }
  const assetId = field(args, 'assetId')
  function currentAsset() {
    const asset = engine.projects.getAsset(project.id, assetId)
    if (!asset) throw Error('素材不存在')
    return asset
  }
  const sourceFile = () => storedPath(engine, project, currentAsset().sourcePath)
  switch (args.action) {
    case 'get_facts': {
      currentAsset()
      return engine.projects.getFactIndex(project.id, assetId)
    }
    case 'build_dual_transcript': {
      const facts = engine.projects.getFactIndex(project.id, assetId)
      if (!facts) throw Error('素材尚未分析')
      if ((args.asrResult === undefined) === (args.ttsSentences === undefined))
        throw Error('请选择 ASR 结果或分句 TTS 时标')
      const result =
        args.ttsSentences === undefined
          ? buildDualTranscript(args.asrResult, assetId)
          : { transcript: alignTtsSentences(args.ttsSentences, assetId) }
      const updated = engine.projects.saveFactIndex(project.id, { ...facts, ...result })
      engine.changed(project.id)
      return updated
    }
    case 'probe_asset':
      return engine.launch(project, 'probe_asset', { assetId }, async (work) =>
        engine.withOutput(project, 'probe', async (dir) => {
          const result = await probeMedia(await engine.tools(), await sourceFile(), work.signal)
          const path = join(dir, 'probe.json')
          await writeFile(path, JSON.stringify(result), { flag: 'wx', signal: work.signal })
          return {
            assetId,
            path,
            slotFile: slotFile(project, path),
            isVfr: result.isVfr,
            durationUs: result.durationUs,
            streams: result.streams,
            frameCount: result.ptsUs.length,
            keyframeCount: result.keyframesUs.length,
          }
        }),
      )
    case 'start_proxy_job': {
      currentAsset()
      return launchProxyJob(engine, project, assetId)
    }
    case 'extract_boundary_frame': {
      const ptsUs = z.int().nonnegative().parse(args.ptsUs)
      return engine.launch(project, 'extract_boundary_frame', { assetId, ptsUs }, async (work) => {
        return engine.withOutput(project, 'frame', async (dir) => {
          const path = join(dir, 'boundary.png')
          await extractBoundaryFrame(await engine.tools(), await sourceFile(), path, ptsUs, work.signal)
          return { path, ptsUs }
        })
      })
    }
    case 'build_waveform':
    case 'analyze_signals':
    case 'split_broll_shots':
    case 'detect_burned_subtitles': {
      const asset = currentAsset()
      const facts = args.roi === undefined ? engine.projects.getFactIndex(project.id, assetId) : null
      // Ingest materializes all four products once. Reuse those immutable facts unless an ROI changes the analysis.
      if (facts && args.roi === undefined) {
        if (args.action === 'build_waveform') return { waveformPeaksPath: facts.waveformPeaksPath ?? null }
        if (args.action === 'analyze_signals') return facts.signals
        if (args.action === 'split_broll_shots') return { shots: asset.shots ?? [] }
        return {
          hasBurnedInSubtitles: asset.hasBurnedInSubtitles ?? false,
          recommendedBottomCropRatio: asset.burnedSubtitleCropRatio ?? 0,
        }
      }
      return engine.launch(project, String(args.action), { assetId }, async (work) => {
        const source = await sourceFile()
        const result = await analyzeMedia(
          {
            sourcePath: source,
            toolchain: await engine.tools(),
            assetId,
            role: asset.role,
            outputDir: await engine.folder(project),
            roi: args.roi,
          },
          work.signal,
        )
        const latest = engine.projects.getFactIndex(project.id, assetId)
        const updated = {
          ...result.facts,
          ...(latest
            ? {
                transcript: latest.transcript,
                acousticEvents: latest.acousticEvents,
                unmappedAcousticEvents: latest.unmappedAcousticEvents ?? [],
              }
            : {}),
        }
        engine.db.exec('BEGIN IMMEDIATE')
        try {
          engine.projects.saveAsset(project.id, { ...currentAsset(), ...result.asset })
          engine.projects.saveFactIndex(project.id, updated)
          engine.db.exec('COMMIT')
        } catch (err) {
          engine.db.exec('ROLLBACK')
          throw err
        }
        return updated
      })
    }
    default:
      throw Error('未知媒体操作')
  }
}
