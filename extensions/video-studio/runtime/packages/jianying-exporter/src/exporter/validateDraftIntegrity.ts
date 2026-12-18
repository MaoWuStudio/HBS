// SPDX-License-Identifier: MPL-2.0
import { isAbsolute, normalize } from 'node:path'

export function record(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('需要草稿对象')
  return input as Record<string, unknown>
}
function list(input: unknown, field: string): unknown[] {
  if (!Array.isArray(input)) throw new TypeError('需要数组 ' + field)
  return input
}
function natural(input: unknown, field: string): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0) throw new RangeError('无效的非负整数 ' + field)
  return input
}
function positive(input: unknown, field: string) {
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0) throw new RangeError('无效的正数 ' + field)
}
function range(input: unknown) {
  const r = record(input)
  const start = natural(r.start, 'start')
  const duration = natural(r.duration, 'duration')
  return { start, duration, end: natural(start + duration, 'end') }
}
function absolute(input: unknown) {
  if (typeof input !== 'string' || !isAbsolute(input) || normalize(input) !== input) throw new Error('素材路径必须是规范绝对路径')
}
function uuidString(input: unknown) {
  if (typeof input !== 'string' || !/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/.test(input)) {
    throw new Error('无效的 UUIDv4')
  }
  return input
}
function scan(value: unknown) {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('草稿包含无效数值')
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'is_vip' || key === 'isVip') && child !== false) throw new Error('草稿包含付费素材')
      scan(child)
    }
  }
}

function subtitle(content: unknown) {
  if (typeof content !== 'string') throw new Error('字幕缺少样式内容')
  const value = record(JSON.parse(content) as unknown)
  scan(value)
  if (typeof value.text !== 'string') throw new Error('字幕缺少文本')
  let covered = 0
  for (const style of list(value.styles, 'styles')) {
    const r = list(record(style).range, 'range')
    const end = natural(r[1], 'end')
    if (r.length !== 2 || r[0] !== covered || end <= covered || end > value.text.length) throw new Error('字幕样式范围无效')
    covered = end
  }
  if (covered !== value.text.length) throw new Error('字幕样式未覆盖全文')
}

export function validateDraftIntegrity(contentInput: unknown, metaInput: unknown) {
  const content = record(contentInput)
  const meta = record(metaInput)
  const ids = new Set<string>()
  const register = (input: unknown) => {
    const id = uuidString(input)
    if (ids.has(id)) throw new Error('重复 UUID ' + id)
    ids.add(id)
    return id
  }
  register(content.id)
  const duration = natural(content.duration, 'duration')
  if (meta.draft_id !== content.id || meta.tm_duration !== duration || meta.draft_name !== content.name) throw new Error('草稿元数据不匹配')
  absolute(meta.draft_fold_path)
  absolute(meta.draft_root_path)
  natural(meta.tm_draft_create, 'tm_draft_create')
  natural(meta.tm_draft_modified, 'tm_draft_modified')
  positive(content.fps, 'fps')
  positive(record(content.canvas_config).width, 'width')
  positive(record(content.canvas_config).height, 'height')
  scan(content)
  scan(meta)
  const materials = record(content.materials)
  const buckets = new Map<string, string>()
  const maskIds = new Set<string>()
  const aliases = new Set<string>()
  for (const name of ['videos', 'audios', 'texts', 'speeds', 'canvases', 'masks', 'common_mask', 'audio_fades', 'transitions', 'sound_channel_mappings']) {
    list(materials[name], name)
  }
  for (const [name, bucket] of Object.entries(materials)) {
    for (const entry of list(bucket, name)) {
      const material = record(entry)
      if (name === 'common_mask') {
        const id = uuidString(material.id)
        if (aliases.has(id)) throw new Error('重复的蒙版兼容记录')
        aliases.add(id)
        continue
      }
      const id = register(material.id)
      buckets.set(id, name)
      if (name === 'masks') maskIds.add(id)
      if (name === 'videos' || name === 'audios') absolute(material.path)
      if (name === 'texts') subtitle(material.content)
    }
  }
  if (maskIds.size !== aliases.size || [...maskIds].some(id => !aliases.has(id))) throw new Error('蒙版双写不完整')
  const trackArray = list(content.tracks, 'tracks')
  const groups = { video: 'videos', audio: 'audios', text: 'texts' } as const
  let segments = 0
  for (const entry of trackArray) {
    const track = record(entry)
    register(track.id)
    if (track.type !== 'video' && track.type !== 'audio' && track.type !== 'text') throw new Error('未知轨道类型')
    let previousEnd = 0
    for (const raw of list(track.segments, 'segments')) {
      const segment = record(raw)
      register(segment.id)
      segments++
      if (buckets.get(uuidString(segment.material_id)) !== groups[track.type]) throw new Error('片段缺少对应类型的素材')
      for (const ref of list(segment.extra_material_refs, 'extra_material_refs')) {
        if (!buckets.has(uuidString(ref))) throw new Error('片段包含孤儿素材引用')
      }
      range(segment.source_timerange)
      const target = range(segment.target_timerange)
      if (target.end > duration || target.start < previousEnd) throw new Error('同轨片段重叠或超出项目时长')
      previousEnd = target.end
      for (const k of list(segment.common_keyframes, 'common_keyframes')) {
        const group = record(k)
        register(group.id)
        let last = -1
        for (const p of list(group.keyframe_list, 'keyframe_list')) {
          const point = record(p)
          register(point.id)
          const offset = natural(point.time_offset, 'time_offset')
          if (offset <= last || offset > target.duration) throw new Error('关键帧时刻无效')
          last = offset
        }
      }
    }
  }
  return { tracks: trackArray.length, segments, materials: buckets.size, durationUs: duration }
}
