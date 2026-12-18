// SPDX-License-Identifier: MPL-2.0
import { basename } from 'node:path'
import type { CompiledAudioSegment, MediaAssetRecord } from '../../../contracts-store/src/index.ts'
import { addSpeed, segmentFor, uuid } from '../schema/draftContent.ts'
import type { Materials } from '../schema/draftContent.ts'
import { keys } from './keyframeAndMaskBuilder.ts'

export function audioSegment(materials: Materials, source: CompiledAudioSegment, asset: MediaAssetRecord, path: string, muted: boolean, speed: number) {
  const id = uuid()
  materials.audios.push({ id, type: 'extract_music', path, name: basename(path), duration: asset.durationUs,
    category_name: 'local', category_id: '', check_flag: 3, local_material_id: id, music_id: id,
    source_platform: 0, wave_points: [], is_vip: false })
  const gain = (db: number) => muted ? 0 : 10 ** (db / 20)
  const target = { start: source.outputStartUs, duration: source.outputEndUs - source.outputStartUs }
  const segment = segmentFor(id, { start: source.sourceStartUs, duration: source.sourceEndUs - source.sourceStartUs }, target, gain(source.volumeDb))
  addSpeed(materials, segment, speed)
  const fade = { id: uuid(), type: 'audio_fade', fade_type: 0,
    fade_in_duration: source.skipFadeIn ? 0 : source.fadeInUs, fade_out_duration: source.skipFadeOut ? 0 : source.fadeOutUs }
  materials.audio_fades.push(fade)
  const channel = { id: uuid(), type: 'none', audio_channel_mapping: 0, is_config_open: false }
  materials.sound_channel_mappings.push(channel)
  segment.extra_material_refs.push(fade.id, channel.id)
  if (source.duckingKeyframes?.length) {
    segment.common_keyframes.push(keys('KFTypeVolume', source.duckingKeyframes.map(k => ({
      time: k.outputTimeUs - target.start, value: gain(source.volumeDb + k.gainDb),
    }))))
  }
  return segment
}
