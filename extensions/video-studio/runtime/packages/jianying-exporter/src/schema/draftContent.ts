// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { CompiledTimeline } from '../../../contracts-store/src/index.ts'

export const uuid = () => randomUUID().toUpperCase()
export interface Timerange { start: number; duration: number }
export interface Point { x: number; y: number }
export interface Clip {
  alpha: number
  rotation: number
  flip: { horizontal: boolean; vertical: boolean }
  scale: Point
  transform: Point
}
export interface KeyframeGroup {
  id: string
  material_id: string
  property_type: string
  keyframe_list: { id: string; time_offset: number; values: number[]; curveType: string;
    graphID: string; left_control: Point; right_control: Point }[]
}
export interface Segment {
  id: string
  material_id: string
  extra_material_refs: string[]
  source_timerange: Timerange
  target_timerange: Timerange
  clip?: Clip
  common_keyframes: KeyframeGroup[]
  uniform_scale: { on: boolean; value: number }
  speed: number
  volume: number
  render_index: number
  track_render_index: number
  visible: boolean
  enable_adjust: boolean
  enable_lut: boolean
  keyframe_refs: string[]
}
export interface Track {
  id: string
  type: 'video' | 'audio' | 'text'
  name: string
  attribute: number
  flag: number
  segments: Segment[]
}
export interface Material { id: string; type: string; [key: string]: unknown }
export interface VideoMaterial extends Material {
  path: string
  width: number
  height: number
  crop: Record<'upper_left_x' | 'upper_left_y' | 'upper_right_x' | 'upper_right_y' |
    'lower_left_x' | 'lower_left_y' | 'lower_right_x' | 'lower_right_y', number>
}
export interface AudioMaterial extends Material { path: string }
export interface TextMaterial extends Material { content: string }
export interface Materials {
  videos: VideoMaterial[]
  audios: AudioMaterial[]
  texts: TextMaterial[]
  speeds: Material[]
  canvases: Material[]
  masks: Material[]
  common_mask: Material[]
  audio_fades: Material[]
  transitions: Material[]
  sound_channel_mappings: Material[]
  chromas: Material[]
}
export interface DraftContent {
  id: string
  name: string
  version: number
  new_version: string
  create_time: number
  update_time: number
  duration: number
  fps: number
  canvas_config: { width: number; height: number; ratio: string }
  materials: Materials
  tracks: Track[]
  platform: { app_id: number; app_source: string; app_version: string; os: string }
  last_modified_platform: DraftContent['platform']
  config: { maintrack_adsorb: boolean; material_save_mode: number; video_mute: boolean }
  keyframes: Record<string, never[]>
  keyframe_graph_list: never[]
  relationships: never[]
  color_space: number
  source: string
  render_index_track_mode_on: boolean
}

export function contentFor(timeline: CompiledTimeline, name: string, nowUs: number): DraftContent {
  const platform = { app_id: 3704, app_source: 'lv', app_version: '5.9.0', os: process.platform === 'darwin' ? 'mac' : 'windows' }
  return {
    id: uuid(), name, version: 360000, new_version: '110.0.0', fps: timeline.fpsRate.num / timeline.fpsRate.den,
    duration: timeline.totalDurationUs, create_time: nowUs, update_time: nowUs,
    canvas_config: { width: timeline.width, height: timeline.height, ratio: timeline.aspect.replace('_dual', '') },
    platform, last_modified_platform: platform, config: { maintrack_adsorb: true, material_save_mode: 0, video_mute: false },
    keyframes: { videos: [], audios: [], texts: [], adjusts: [], effects: [], filters: [], stickers: [], handwrites: [] },
    keyframe_graph_list: [], relationships: [], color_space: 0, source: 'default', render_index_track_mode_on: true,
    materials: { videos: [], audios: [], texts: [], speeds: [], canvases: [], masks: [], common_mask: [],
      chromas: [], audio_fades: [], transitions: [], sound_channel_mappings: [] }, tracks: [],
  }
}

export function segmentFor(materialId: string, source: Timerange, target: Timerange, volume: number): Segment {
  return {
    id: uuid(), material_id: materialId, source_timerange: source, target_timerange: target, speed: 1, volume,
    visible: true, enable_adjust: true, enable_lut: true, extra_material_refs: [], common_keyframes: [], keyframe_refs: [],
    uniform_scale: { on: false, value: 1 }, render_index: 0, track_render_index: 0,
  }
}
export function neutralClip(): Clip {
  return { alpha: 1, rotation: 0, flip: { horizontal: false, vertical: false }, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } }
}
export function addSpeed(materials: Materials, segment: Segment, speed: number) {
  if (!Number.isFinite(speed) || speed <= 0) throw new Error('草稿片段倍速无效')
  const material = { id: uuid(), type: 'speed', speed, curve_speed: null, mode: 0 }
  materials.speeds.push(material)
  segment.speed = speed
  segment.extra_material_refs.push(material.id)
}

// Overlapping clips of the same kind need separate editable tracks.
export class DraftTracks {
  private readonly groups = new Map<number, Track[]>()
  add(layer: number, type: Track['type'], name: string, segment: Segment) {
    const lanes = this.groups.get(layer) ?? []
    let track = lanes.find(lane => {
      const last = lane.segments.at(-1)?.target_timerange
      return !last || last.start + last.duration <= segment.target_timerange.start
    })
    if (!track) {
      track = { id: uuid(), type, name, flag: 0, attribute: 0, segments: [] }
      lanes.push(track)
      this.groups.set(layer, lanes)
    }
    track.segments.push(segment)
  }
  ordered() {
    return Array.from(this.groups.entries()).sort(([a], [b]) => a - b).flatMap(([, lanes]) => lanes)
  }
}
