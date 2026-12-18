// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceMediaEdit } from '@shared/workspace/mediaEdit'
import type { WorkspaceMediaDiagnostics } from '@shared/workspace/workspaceFiles'

/** All filters are built locally from a typed operation. No renderer-supplied FFmpeg expressions. */
export function mediaEditArgs(input: string, output: string, kind: 'video' | 'audio', edit: WorkspaceMediaEdit, probe: WorkspaceMediaDiagnostics) {
  const { action, startSec: start, endSec, value } = edit
  const duration = probe.durationSeconds
  if (probe.source !== 'ffprobe' || probe.error || !duration || !Number.isFinite(duration) || start >= duration) throw new Error('media_duration_unavailable')
  const end = Math.min(endSec, duration)
  const video = kind === 'video' && action !== 'extract'
  const audio = !!probe.audio
  if (video && !probe.video || !video && (action === 'rotate' || action === 'crop')) throw new Error('media_video_required')
  if (!audio && (!video || action === 'gain' || action === 'fade')) throw new Error('media_audio_required')
  const args = ['-nostdin', '-v', 'error', '-n', '-protocol_whitelist', 'file,pipe', '-i', input]
  const filters: string[] = []
  const map: string[] = []
  const parts = action === 'remove'
    ? [[0, start], [end, duration]].filter(([a,b]) => b > a)
    : [[start,end]]
  if (!parts.length) throw new Error('media_empty_result')
  for (const type of ['video','audio'] as const) {
    const v = type === 'video'
    if (v ? !video : !audio) continue
    const prefix = v ? 'v' : 'a', src = v ? '[0:V:0]' : '[0:a:0]'
    const track = '[' + prefix + 'out]'
    const chain = parts.map(([a,b], i) => {
      const trim = (v ? 'trim' : 'atrim') + '=start=' + a + ':end=' + b
      const reset = (v ? 'setpts' : 'asetpts') + '=PTS-STARTPTS'
      const sub = [trim, reset]
      if (action === 'speed') sub.push(v ? 'setpts=PTS/' + value : 'atempo=' + value)
      if (v && action === 'rotate') sub.push(value === 180 ? 'hflip,vflip' : value === 90 ? 'transpose=clock' : 'transpose=cclock')
      if (v && action === 'crop') sub.push("crop='min(iw,ih*" + value + ")':'min(ih,iw/" + value + ")'")
      if (!v && action === 'gain') sub.push('volume=' + value)
      if (!v && action === 'fade') sub.push('afade=t=in:d=' + value, 'afade=t=out:st=' + Math.max(0, b - a - value!) + ':d=' + value)
      const label = '[' + prefix + i + ']'
      filters.push(src + sub.join(',') + label)
      return label
    })
    const suffix = v ? 'pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p' : 'anull'
    filters.push(chain.join('') + (chain.length > 1 ? 'concat=n=2:v=' + Number(v) + ':a=' + Number(!v) + ',' : '') + suffix + track)
    map.push('-map',track)
  }
  args.push('-filter_complex', filters.join(';'), ...map)
  if (video) args.push('-c:v','libx264','-movflags','+faststart')
  if (audio) args.push('-c:a',video ? 'aac' : 'pcm_s24le')
  return [...args, output]
}
