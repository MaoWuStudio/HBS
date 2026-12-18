// SPDX-License-Identifier: MPL-2.0
import type { VideoStudioBridge } from './bridge.ts'
import type { HbsPluginFileLease, StudioAsyncJob } from './types.ts'
import { t } from './i18n.ts'

export function pluginMediaUrl(value: string | undefined): string {
  if (!value || !/^\/__plugin-data\/media\/[^/\\?#]+$/u.test(value)) return ''
  const url = new URL(value, document.baseURI)
  return url.pathname === value ? url.href : ''
}

/** Compare the two authorized streams without retaining the movie in JS memory. */
export async function sameMedia(known: string, candidate: HbsPluginFileLease) {
  const controller = new AbortController()
  try {
    const [left, right] = await Promise.all([known, candidate.streamUrl].map(url => fetch(url, { signal: controller.signal })))
    if (!left?.ok || !right?.ok || !left.body || !right.body) throw Error(t('素材不可用，请重新导入。'))
    if (left.headers.has('content-length') && Number(left.headers.get('content-length')) !== candidate.size) return false
    const source = left.body.getReader()
    const picked = right.body.getReader()
    let total = 0, offset = 0
    let chunk = await picked.read()
    for (;;) {
      const next = await source.read()
      if (next.done) return chunk.done && total === candidate.size && total > 0
      for (let i = 0; i < next.value.length;) {
        if (chunk.done) return false
        const count = Math.min(chunk.value.length - offset, next.value.length - i)
        for (let j = 0; j < count; j++) if (next.value[i + j] !== chunk.value[offset + j]) return false
        total += count
        i += count
        offset += count
        if (offset === chunk.value.length) { chunk = await picked.read(); offset = 0 }
      }
    }
  } finally { controller.abort() }
}

export async function pickMatchingLease(bridge: VideoStudioBridge, url: string) {
  if (!url) throw Error(t('素材不可用，请重新导入。'))
  const [file] = await bridge.pickMediaFiles({ multiSelections: false })
  if (!file) return
  if (!await sameMedia(url, file)) throw Error(t('所选文件与原素材内容不一致。'))
  return file
}

export function exportRevision(job: StudioAsyncJob) {
  const result = job.result
  if (!result || typeof result !== 'object' || !('artifact' in result)) return
  const file = result.artifact
  return file && typeof file === 'object' && 'revision' in file
    && typeof file.revision === 'string' && /^sha256:[a-f0-9]{64}$/u.test(file.revision) ? file.revision : undefined
}

/** Resolve a completed export afresh. No MCP absolute path or tool result is an access grant. */
export async function resolveExport(bridge: VideoStudioBridge, projectId: string, jobId: string) {
  const job = await bridge.callVideoEngine<StudioAsyncJob>('video_workspace', 'get_job', { projectId, jobId })
  const missing = () => Error(t('素材不可用，请重新导入。'))
  if (job.projectId !== projectId || job.jobId !== jobId || job.status !== 'completed' || !job.preview) throw missing()
  const kind = job.kind === 'start_mp4_export_job' ? 'video' : job.kind === 'build_seam_audition_plan' ? 'audio' : null
  const result = job.result
  if (!kind || !result || typeof result !== 'object' || !('artifact' in result)) throw missing()
  const file = result.artifact
  if (!file || typeof file !== 'object' || !('kind' in file) || file.kind !== kind
    || !('name' in file) || typeof file.name !== 'string' || !('byteLength' in file) || typeof file.byteLength !== 'number') throw missing()
  const slot = job.preview.slot
  if (slot && (slot.id !== projectId || slot.slotId !== 'video.studio')) throw missing()
  const url = slot ? await bridge.resolveSlotAssetUrl(slot) : pluginMediaUrl(job.preview.url)
  if (!url || !new URL(url).pathname.endsWith(kind === 'video' ? '.mp4' : '.wav')) throw missing()
  const head = await fetch(url, { method: 'HEAD' })
  if (!head.ok || file.byteLength <= 0 || Number(head.headers.get('content-length')) !== file.byteLength) throw missing()
  const name = file.name
  const mimeType = kind === 'video' ? 'video/mp4' : 'audio/wav'
  const markers = 'markers' in file && Array.isArray(file.markers) ? file.markers.filter(m =>
    m && typeof m.label === 'string' && Number.isFinite(m.timeSec) && m.timeSec >= 0) : undefined
  return {
    url, name, mimeType, markers, byteLength: file.byteLength, revision: exportRevision(job),
    durationSec: 'durationSec' in file && typeof file.durationSec === 'number' ? file.durationSec : undefined,
    path: slot?.relativePath ?? job.preview.url!,
  }
}
