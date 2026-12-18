// SPDX-License-Identifier: MPL-2.0
import type { SecretaryTone } from '@shared/secretary/secretaryCall'

type Cue = 'ringback' | 'ringtone' | 'connected' | 'ended' | 'busy'
type Note = readonly [frequency: number, offset: number, duration: number]

const melodies: Record<string, readonly Note[]> = {
  busy: [[480,0,.22],[620,0,.22],[480,.44,.22],[620,.44,.22],[480,.88,.22],[620,.88,.22]],
  connected: [[660, 0, .12], [880, .09, .15]],
  ended: [[440, 0, .12], [330, .14, .14]],
  'ringback-classic': [[440, 0, 1], [480, 0, 1]],
  'ringback-gentle': [[392, 0, .28], [494, .26, .38]],
  'ringtone-chime': [[523, 0, .45], [659, .18, .48], [784, .35, .6]],
  'ringtone-classic': [[440, 0, .38], [554, .46, .42]],
}

const silent = () => {}

// Each invocation owns its audio sources, including already scheduled notes.
export function playSecretaryTone(cue: Cue, choice?: SecretaryTone, loop = false) {
  const preset = choice?.preset ?? (cue === 'ringtone' ? 'chime' : 'classic')
  if (preset === 'mute') return silent
  if (preset === 'custom') {
    if (!choice?.url) return silent
    const player = new Audio(choice.url)
    player.loop = loop
    void player.play().catch(silent)
    return () => { player.pause(); player.removeAttribute('src'); player.load() }
  }
  const notes = melodies[cue] ?? melodies[cue + '-' + preset]
  if (!notes || typeof AudioContext === 'undefined') return silent
  const context = new AudioContext()
  let stopped = false
  let timer: ReturnType<typeof setTimeout>
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    void context.close().catch(silent)
  }
  const pulse = () => {
    if (stopped) return
    const start = context.currentTime
    for (const [frequency, offset, duration] of notes) {
      const tone = context.createOscillator()
      const gain = context.createGain()
      const at = start + offset
      tone.frequency.value = frequency
      gain.gain.setValueAtTime(.0001, at)
      gain.gain.exponentialRampToValueAtTime(.055, at + .025)
      gain.gain.setValueAtTime(.055, at + duration - .05)
      gain.gain.exponentialRampToValueAtTime(.0001, at + duration)
      tone.connect(gain).connect(context.destination)
      tone.start(at)
      tone.stop(at + duration)
    }
    timer = setTimeout(loop ? pulse : stop, loop ? 3400 : 1200)
  }
  void context.resume().then(pulse, stop)
  return stop
}
