// SPDX-License-Identifier: MPL-2.0
import type { LiveWatchPacket } from '@shared/live/liveIslandState'

export function readWatchPacket(raw: unknown): LiveWatchPacket | undefined {
  if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string' || !raw.id || !('type' in raw)) return
  const { id, type } = raw
  if (type === 'open' || type === 'close') return { id, type }
  if (type !== 'frame' || !('data' in raw) || typeof raw.data !== 'string' || !raw.data) return
  const pcm = 'pcm' in raw ? raw.pcm : undefined
  const sampleRate = 'sampleRate' in raw ? raw.sampleRate : undefined
  if (pcm !== undefined && typeof pcm !== 'string') return
  if (sampleRate !== undefined && sampleRate !== 16000 && sampleRate !== 24000) return
  return { id, type, data: raw.data, ...(pcm ? { pcm } : {}), ...(sampleRate ? { sampleRate } : {}) }
}
