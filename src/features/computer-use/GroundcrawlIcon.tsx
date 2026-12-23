// SPDX-License-Identifier: MPL-2.0
import { memo, useId, type CSSProperties } from 'react'
import './GroundcrawlMark.css'

/** Compact monochrome artwork for the transcript and desktop controls. */
export function GroundcrawlIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M2.85 12.8Q2.94 10.8 1.7 8.45M4.42 12.7Q5 11.2 4.85 9.45" fill="none" stroke="currentColor" strokeWidth="1.5"/>
      <circle cx="1.65" cy="8.2" r="1.28"/>
      <circle cx="4.82" cy="9.05" r="1.14"/>
      <path fillRule="evenodd" d="M6.85 14.15A8.18 8.18 0 1 1 19.53 17.55Q20.18 18.46 22.46 19.1C24 19.55 24 21.25 22.48 21.25H6.42C4.56 21.25 3.66 20.37 3.37 18.55C2.95 16.07.65 16.19.65 14.1C.65 12.62 1.91 11.5 3.42 11.5C5.4 11.5 5.95 13.1 6.85 14.15Z
        M10.9 7.88C10.86 7.05 11.7 6.6 12.42 7.04L18.57 11.01C19.42 11.56 19.16 12.66 18.26 12.72L16.55 12.83L17.45 14.47C18.17 15.82 16.09 16.94 15.34 15.62L14.42 13.99L13.02 15.27C12.36 15.87 11.47 15.47 11.42 14.64Z"/>
    </svg>
  )
}

export function GroundcrawlMark({ phase, energy, voice = false, muted = false }: {
  phase: string
  energy: number
  voice?: boolean
  muted?: boolean
}) {
  const level = muted || !Number.isFinite(energy) ? 0 : Math.max(0, Math.min(1, energy))
  return (
    <span className="hbs-island-groundcrawl" data-phase={phase} data-voice={voice}
      data-muted={muted || undefined} style={{ '--energy': level.toFixed(3) } as CSSProperties} aria-hidden="true">
      <GroundcrawlArtwork />
    </span>
  )
}

/** Volume changes only affect the wrapper. Keep the artwork and its animations mounted. */
const GroundcrawlArtwork = memo(function GroundcrawlArtwork() {
  const id = useId()
  return (
    <svg className="groundcrawl-mark" width="26" height="26" viewBox="0 0 128 128" aria-hidden="true">
      <defs>
        <radialGradient id={id + "-shell"} cx=".3" cy=".14" r=".91">
          <stop stopColor="#ffe85e"/><stop offset=".31" stopColor="#ffb100"/>
          <stop offset=".72" stopColor="#ff6800"/><stop offset=".95" stopColor="#ee3506"/><stop offset="1" stopColor="#ff850f"/>
        </radialGradient>
        <radialGradient id={id + "-rim"} cx=".5" cy=".5" r=".5">
          <stop offset=".88" stopColor="#fff1a6" stopOpacity="0"/>
          <stop offset=".975" stopColor="#fff1a6" stopOpacity=".32"/>
          <stop offset="1" stopColor="#ffcb59" stopOpacity=".84"/>
        </radialGradient>
        <linearGradient id={id + "-gleam"} x2=".36" y2="1">
          <stop stopColor="#fff"/><stop offset=".88" stopColor="#fff" stopOpacity="0"/>
        </linearGradient>
        <linearGradient id={id + "-foot"} x1=".14" y1=".18" x2=".4" y2="1">
          <stop stopColor="#ffab27"/><stop offset=".24" stopColor="#f26404"/>
          <stop offset=".76" stopColor="#af250a"/><stop offset="1" stopColor="#f46c0c"/>
        </linearGradient>
        <radialGradient id={id + "-tip"} cx=".33" cy=".18" r=".83">
          <stop stopColor="#fff3b0"/><stop offset=".45" stopColor="#ffa411"/><stop offset="1" stopColor="#e54a03"/>
        </radialGradient>
        <radialGradient id={id + "-halo"}>
          <stop offset=".38" stopColor="#ffbb27" stopOpacity=".88"/><stop offset="1" stopColor="#ff8a08" stopOpacity="0"/>
        </radialGradient>
        <linearGradient id={id + "-trail"} x1="0" y1=".6" x2="1" y2=".6">
          <stop stopColor="#ff9d0d" stopOpacity=".03"/><stop offset=".66" stopColor="#ffa909"/><stop offset="1" stopColor="#ffdc64"/>
        </linearGradient>
      </defs>
      <g className="groundcrawl-sound">
        <circle cx="75" cy="59" r="60" fill={`url(#${id}-halo)`}/>
        <g fill="none" stroke="#ff9e1c" strokeWidth="3.5">
          <circle className="groundcrawl-wave" cx="75" cy="59" r="46"/>
          <circle className="groundcrawl-wave" cx="75" cy="59" r="46"/>
        </g>
      </g>
      <g className="groundcrawl-feelers">
        <g className="groundcrawl-near">
          <path d="M16 70Q16 57 9.5 47" stroke="#f57a06" strokeWidth="7" fill="none"/>
          <circle className="groundcrawl-glow" cx="9.5" cy="46" r="12" fill={`url(#${id}-halo)`}/>
          <circle cx="9.5" cy="46" r="6.3" fill={`url(#${id}-tip)`}/>
        </g>
        <g className="groundcrawl-far">
          <path d="M23 69Q27 60 26 53" stroke="#f57a06" strokeWidth="7" fill="none"/>
          <circle className="groundcrawl-glow" cx="26" cy="51" r="11.5" fill={`url(#${id}-halo)`}/>
          <circle cx="26" cy="51" r="5.65" fill={`url(#${id}-tip)`}/>
        </g>
      </g>
      <path d="M6 76C6 68 12 62 19 62C30 62 33 72 39 80L98 87C105 101 123 99 123 107C123 110 121 112 116 112H36C22 112 21 104 19 95C16 83 6 85 6 76Z" fill={`url(#${id}-foot)`}/>
      <path d="M9 76C9 69 15 64 22 65C24 65 25 67 24 68Q15 70 11 77Q9 79 9 76" fill={`url(#${id}-gleam)`}/>
      <g className="groundcrawl-shell">
        <circle cx="75" cy="59" r="43.5" fill={`url(#${id}-shell)`} stroke="#f57909"/>
        <circle cx="75" cy="59" r="43.5" fill={`url(#${id}-rim)`}/>
        <circle className="groundcrawl-light" cx="75" cy="59" r="43" fill="#ffdc52"/>
        <circle className="groundcrawl-voice" cx="75" cy="59" r="47.5" fill="none" stroke="#f6b346" strokeWidth="4.5"/>
        <path className="groundcrawl-glint" d="M36.5 52C40 31 59 16 81.5 19C88 20 88 23 82 24Q53 29 40 53Q35 61 36.5 52" fill={`url(#${id}-gleam)`}/>
        <path className="groundcrawl-pointer" d="M57 42C56.7 37.6 61 35.7 64.45 38L94.4 57.7C98 60 97.1 65.2 92.35 65.45L83.94 65.89Q82.6 66 83.2 67.25L87 74.15C91 81.8 80.2 87.2 76.25 80.1L72 72.56Q71.3 71.4 70.15 72.34L63.6 78.45C60.97 80.8 58.46 78.8 58.33 75.9Z" fill="#32130e"/>
      </g>
      <g className="groundcrawl-orbit">
        <path d="M26.5 59A48.5 48.5 0 0 1 109.295 24.705" fill="none" stroke={`url(#${id}-trail)`} strokeWidth="4.6" strokeLinecap="round"/>
        <circle cx="109.295" cy="24.705" r="11" fill={`url(#${id}-halo)`}/>
        <circle cx="109.295" cy="24.705" r="4.8" fill="#ffb316"/>
        <circle cx="109.295" cy="24.705" r="2.75" fill="#fffbd5"/>
      </g>
      <path className="groundcrawl-done" d="M54 60L69 75L97 44" fill="none" stroke="#32130e"
        strokeWidth="10" strokeLinecap="round" strokeLinejoin="round"/>
      <g className="groundcrawl-approval">
        <circle className="groundcrawl-ping" cx="110" cy="21" r="15" fill="none" stroke="#efa42b" strokeWidth="3"/>
        <circle cx="110" cy="21" r="15" fill="#ffcf62" stroke="#37210d" strokeWidth="4"/>
      </g>
      <g className="groundcrawl-question">
        <circle cx="110" cy="21" r="17" fill="#ffd36c" stroke="#37210d" strokeWidth="3"/>
        <path d="M104 16a6 6 0 1 1 9 5q-3 1-3 4M110 31v.2" fill="none" stroke="#37210d" strokeWidth="4" strokeLinecap="round"/>
      </g>
      <g className="groundcrawl-alert">
        <circle cx="111" cy="21" r="17" fill="#ee4943" stroke="#702018" strokeWidth="2.5"/>
        <path d="M111 12v10m0 7v.1" stroke="#fff" strokeWidth="5" strokeLinecap="round"/>
      </g>
    </svg>
  )
})
