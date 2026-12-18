// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { stat, writeFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { DatabaseSync } from 'node:sqlite'
import { parseCompiledTimeline, parseMediaAssetRecord, ProjectRepo } from '../../../../contracts-store/src/index.ts'
import type { CompiledTimeline } from '../../../../contracts-store/src/index.ts'
import { buildSeamAudition, compileTimeline, exportMp4 } from '../../../../timeline-compiler/src/index.ts'
import { exportJianyingDraft } from '../../../../jianying-exporter/src/index.ts'
import { configuredCard } from '../../motion/cardStore.ts'
import { browserRasterizer } from '../../motion/browserRasterizer.ts'
import { rasterizeCard } from '../../motion/offlineRgbaPipe.ts'
import { access, storedPath, slotFile } from '../engine.ts'
import type { Engine, Params, ProjectAccess, ToolContext, Work } from '../engine.ts'
import { currentIntent } from './videoTimelineTool.ts'

export const deliverActions = [
  'build_seam_audition_plan',
  'start_mp4_export_job',
  'export_jianying_draft',
  'build_creator_draft_proposal',
] as const
async function delivery(
  project: ProjectAccess,
  path: string,
  kind: 'video' | 'audio' | 'file',
  name: string,
  signal: AbortSignal,
  durationSec?: number,
  markers?: { timeSec: number; label: string }[],
) {
  const file = await stat(path, { bigint: true })
  let revision: string | undefined
  if (kind !== 'file') {
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
    const after = await stat(path, { bigint: true })
    if (after.dev !== file.dev || after.ino !== file.ino || after.size !== file.size || after.mtimeNs !== file.mtimeNs) {
      throw Error('导出文件在校验时已更改。')
    }
    revision = 'sha256:' + digest.digest('hex')
  }
  return {
    type: 'hbs.artifact_delivery',
    schemaVersion: 1,
    slotFile: slotFile(project, path),
    artifact: {
      id: randomUUID(),
      kind,
      path,
      name,
      byteLength: Number(file.size),
      ...(revision ? { revision } : {}),
      ...(project.mount ? { workspacePath: project.mount } : {}),
      ...(durationSec === undefined ? {} : { durationSec }),
      ...(markers ? { markers } : {}),
    },
  }
}
async function prepare(
  engine: Engine,
  project: ProjectAccess,
  compiled: CompiledTimeline,
  bound: readonly string[],
  dir: string,
  work: Work,
) {
  const used = new Set([...compiled.videoSegments, ...compiled.audioSegments].map((s) => s.assetId))
  for (const overlay of compiled.overlays) if (overlay.assetId) used.add(overlay.assetId)
  const assets = [...used].map((id) => {
    const asset = engine.projects.getAsset(project.id, id)
    if (!asset) throw Error('素材不存在：' + id)
    return asset
  })
  for (const a of assets) await storedPath(engine, project, a.sourcePath)
  const layers = [...compiled.videoSegments]
  for (const [i, overlay] of compiled.overlays.entries()) {
    if (!overlay.motionCardId || overlay.assetId) continue
    const durationUs = overlay.outputEndUs - overlay.outputStartUs
    const assetId = randomUUID(),
      sourcePath = join(dir, 'card-' + i + '.mov')
    const spec = { width: compiled.width, height: compiled.height, fpsRate: compiled.fpsRate, durationUs }
    const html = await configuredCard(engine, project, overlay.motionCardId, bound, {
      width: compiled.width,
      height: compiled.height,
      fps: compiled.fpsRate.num / compiled.fpsRate.den,
      durationSec: durationUs / 1e6,
    })
    const tools = await engine.tools()
    await rasterizeCard(
      await browserRasterizer(html, compiled.width, compiled.height, work.signal),
      spec,
      tools.ffmpegPath,
      sourcePath,
      work.signal,
    )
    assets.push(
      parseMediaAssetRecord({
        assetId,
        sourcePath,
        role: 'motion_card',
        durationUs,
        width: compiled.width,
        height: compiled.height,
        fpsRate: compiled.fpsRate,
        sampleRate: 0,
        channels: 0,
        isVfr: false,
        rotationDeg: 0,
      }),
    )
    layers.push({
      assetId,
      clipId: overlay.overlayId,
      segmentId: 'card-' + i,
      sourceStartUs: 0,
      sourceEndUs: durationUs,
      outputStartUs: overlay.outputStartUs,
      outputEndUs: overlay.outputEndUs,
      sameRunWithPrev: false,
      trackIndex: i + 1,
      effects: {},
    })
  }
  const inputs = assets.map((a) => ({
    assetId: a.assetId,
    path: a.sourcePath,
    hasVideo: a.width > 0 && a.height > 0,
    hasAudio: a.channels > 0,
    isStill: a.role === 'still',
  }))
  return { timeline: parseCompiledTimeline({ ...compiled, videoSegments: layers }), assets, inputs }
}
async function renderReel(
  ffmpeg: string,
  source: string,
  out: string,
  plan: ReturnType<typeof buildSeamAudition>,
  dir: string,
  signal: AbortSignal,
) {
  const parts = plan.ranges.map(
    (r, i) => `[0:a]atrim=start=${r.sourceStartUs / 1e6}:end=${r.sourceEndUs / 1e6},asetpts=PTS-STARTPTS[r${i}]`,
  )
  parts.push(plan.ranges.map((_, i) => '[r' + i + ']').join('') + 'concat=n=' + plan.ranges.length + ':v=0:a=1[a]')
  const script = join(dir, 'audition.ffscript')
  await writeFile(script, parts.join(';\n'))
  await new Promise<void>((ok, fail) => {
    const proc = spawn(
      ffmpeg,
      [
        '-nostdin',
        '-v',
        'error',
        '-i',
        source,
        '-filter_complex_script',
        script,
        '-map',
        '[a]',
        '-c:a',
        'pcm_s16le',
        out,
      ],
      { windowsHide: true, signal, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let errors = ''
    proc.stderr.setEncoding('utf8').on('data', (c) => {
      errors += c
    })
    proc.once('error', fail)
    proc.once('close', (code) => (code === 0 ? ok() : fail(Error('生成试听串失败：' + errors))))
  })
}
export async function deliver(context: ToolContext, args: Params) {
  const engine = context.engine,
    project = access(context, args)
  if (args.action === 'build_creator_draft_proposal') {
    const title = z.string().min(1).parse(args.title),
      body = z.string().parse(args.description ?? '')
    const platform = z.string().min(1).parse(args.platform),
      tags = z.array(z.string()).parse(args.tags ?? [])
    const job = engine.job(project.id, z.string().parse(args.jobId))
    const completed = z
      .object({
        type: z.literal('hbs.artifact_delivery'),
        artifact: z.object({ kind: z.literal('video'), path: z.string() }),
      })
      .parse(job.result)
    const path = await storedPath(engine, project, completed.artifact.path)
    return {
      type: 'action-proposals:create',
      title: '送至创作者草稿箱',
      summary: platform + ' · ' + title,
      actionLabel: '创建平台草稿',
      payload: {
        kind: 'creator-draft',
        projectId: project.id,
        platform,
        videoPath: path,
        tags,
        chapters: currentIntent(engine, project.id).chapters,
      },
      editableDraft: { subject: title, body, fields: [{ key: 'tags', label: '标签', value: tags.join('，') }] },
    }
  }
  const action = z
    .enum(['start_mp4_export_job', 'export_jianying_draft', 'build_seam_audition_plan'])
    .parse(args.action)
  const name = z
    .string()
    .min(1)
    .parse(args.title ?? engine.projects.getProject(project.id)!.title)
  const subtitleMode = z.enum(['burn', 'track']).optional().parse(args.subtitleMode)
  const smart = z.boolean().optional().parse(args.smartRender)
  // Pin a WAL read view with a small revision lookup. Deserialize the full project only after acknowledgement.
  const db = new DatabaseSync(join(engine.root, 'video-studio.db'), { readOnly: true })
  try {
    db.exec('BEGIN')
    const snapshot = new ProjectRepo(db)
    const revision = snapshot.getProject(project.id)!.revision
    return engine.launch(project, action, { intentRevision: revision }, async (work) => {
      const load = () => {
        try {
          work.signal.throwIfAborted()
          const intent = snapshot.getEditIntent(project.id)
          if (!intent) throw Error('请先保存项目剪辑意图')
          return { intent, facts: snapshot.listFactIndexes(project.id) }
        } finally {
          db.close()
        }
      }
      const { intent, facts } = load()
      work.progress(0, '编译时间线')
      const compiled = compileTimeline(intent, facts, args.options ?? {})
      const plan = action === 'build_seam_audition_plan' ? buildSeamAudition(compiled) : null
      if (plan && !plan.ranges.length) return { plan, message: '没有需要试听的硬切接缝' }
      const dir = await engine.output(project, 'delivery')
      let published = false
      try {
        const input = await prepare(engine, project, compiled, intent.boundSubjectIds, dir, work)
        if (action === 'export_jianying_draft') {
          const result = await exportJianyingDraft({
            timeline: input.timeline,
            assets: input.assets,
            intent,
            draftName: name,
            outputRoot: dir,
          })
          const path = join(result.draftDir, 'draft_content.json')
          const artifact = await delivery(project, path, 'file', name + ' · 剪映草稿', work.signal)
          work.signal.throwIfAborted()
          published = true
          return { ...result, ...artifact }
        }
        const tools = await engine.encoding(work.signal)
        const outputPath = join(dir, plan ? 'audition-source.mp4' : 'output.mp4')
        const result = await exportMp4(input.timeline, input.inputs, {
          ffmpegPath: tools.ffmpegPath,
          encoder: tools.encoder,
          outputPath,
          chapters: intent.chapters,
          ...(smart ? { ffprobePath: tools.ffprobePath, smartGopFacts: facts } : {}),
          subtitleMode: subtitleMode ?? (process.platform === 'darwin' ? 'track' : 'burn'),
          signal: work.signal,
          onProgress: (pct: number) => work.progress(pct, '导出成片'),
        })
        if (plan) {
          const path = join(dir, 'seam-audition.wav')
          await renderReel(tools.ffmpegPath, outputPath, path, plan, dir, work.signal)
          await rm(outputPath)
          const artifact = await delivery(
            project,
            path,
            'audio',
            name + ' · 接缝试听',
            work.signal,
            plan.totalDurationUs / 1e6,
            plan.markers,
          )
          work.signal.throwIfAborted()
          published = true
          return { plan, ...artifact }
        }
        const artifact = await delivery(
          project,
          result.outputPath,
          'video',
          name || basename(result.outputPath),
          work.signal,
          compiled.totalDurationUs / 1e6,
        )
        work.signal.throwIfAborted()
        published = true
        return { ...result, ...artifact }
      } finally {
        if (!published) await rm(dir, { force: true, recursive: true })
      }
    })
  } catch (error) {
    db.close()
    throw error
  }
}
