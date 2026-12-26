// SPDX-License-Identifier: MPL-2.0
import { useId, useRef, useState, type ButtonHTMLAttributes } from 'react'

// The head and tail stay attached to the two ends of the 320-unit capsule.
// Dragging only moves the shell and the curve of the back underneath it.
const limit = (x: number) => Math.max(109, Math.min(163, x))

export function GroundcrawlMascot({ onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  const id = useId()
  const paint = (part: string) => `url(#${id}-${part})`
  const [x, setX] = useState(118)
  const drag = useRef<{ pointer: number; start: number; shell: number } | null>(null)
  const moved = useRef(false)
  const left = x - 43
  const right = x + 41
  const back = `M3 73C3 54 16 39 37 39C56 39 ${left - 13} 46 ${left} 46
    C${left + 13} 46 ${x - 28} 66 ${x} 66C${x + 29} 66 ${right - 14} 46 ${right} 46
    C${right + 24} 46 ${right + 41} 69 264 69C298 69 320 81 319 97`
  return <button {...props} className="hbs-call-groundcrawl"
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return
      moved.current = false
      drag.current = { pointer: event.pointerId, start: event.clientX, shell: x }
      event.currentTarget.setPointerCapture(event.pointerId)
    }}
    onPointerMove={event => {
      const tracking = drag.current
      if (!tracking || tracking.pointer !== event.pointerId) return
      const delta = event.clientX - tracking.start
      if (!moved.current && Math.abs(delta) < 4) return
      moved.current = true
      setX(limit(tracking.shell + 320 * delta / event.currentTarget.getBoundingClientRect().width))
    }}
    onLostPointerCapture={() => { drag.current = null }}
    onClick={event => { if (!moved.current || !event.detail) onClick?.(event) }}
    onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      setX(limit(x + (event.key === 'ArrowLeft' ? -8 : 8)))
    }}>
    <svg aria-hidden="true" viewBox="0 -12 320 92" fill="none" strokeLinecap="round">
      <defs>
        <clipPath id={id + '-cut'}><rect x="-49" y="-48" width="98" height="85"/></clipPath>
        <radialGradient id={id + '-shell'} cx=".31" cy=".18" r=".88">
          <stop stopColor="#ffdc4c"/><stop offset=".34" stopColor="#ffab06"/><stop offset=".69" stopColor="#ff7b06"/>
          <stop offset=".93" stopColor="#ea4b07"/><stop offset="1" stopColor="#dc3e06"/>
        </radialGradient>
        <radialGradient id={id + '-rim'}>
          <stop offset=".88" stopColor="#fff1a6" stopOpacity="0"/><stop offset=".975" stopColor="#fff1a6" stopOpacity=".32"/>
          <stop offset="1" stopColor="#ffcb59" stopOpacity=".84"/>
        </radialGradient>
        <linearGradient id={id + '-gloss'} x2=".36" y2="1">
          <stop stopColor="#fff"/><stop offset=".88" stopColor="#fff" stopOpacity="0"/>
        </linearGradient>
        <linearGradient id={id + '-body'} gradientUnits="userSpaceOnUse" x1="0" y1="38" x2="0" y2="99">
          <stop stopColor="#ffd45a"/><stop offset=".25" stopColor="#ffb536"/><stop offset=".54" stopColor="#ff9820"/>
          <stop offset=".69" stopColor="#f57817"/><stop offset="1" stopColor="#ffb33d"/>
        </linearGradient>
        <linearGradient id={id + '-lip'} x2=".13" y2="1">
          <stop stopColor="#ffd753"/><stop offset=".64" stopColor="#ffae28"/><stop offset="1" stopColor="#ff9519" stopOpacity="0"/>
        </linearGradient>
        <linearGradient id={id + '-band'} x1=".22" y1="0" x2=".53" y2="1">
          <stop stopColor="#ffe28a"/><stop offset=".6" stopColor="#ffbf3e"/><stop offset="1" stopColor="#ff8e1c"/>
        </linearGradient>
        <radialGradient id={id + '-tip'} cx=".33" cy=".18" r=".83">
          <stop stopColor="#fff3b0"/><stop offset=".45" stopColor="#ffa411"/><stop offset="1" stopColor="#e54a03"/>
        </radialGradient>
      </defs>
      <g transform={`translate(${x} 38)`}>
        <g className="hbs-groundcrawl-shell" clipPath={paint('cut')}>
          <circle r="45" fill={paint('shell')} stroke="#f4820e" strokeWidth=".9"/>
          <circle r="44.7" fill={paint('rim')}/>
          <path d="M-39 -14C-32 -34 -14 -43 2 -41C11 -40 11 -36 3 -35C-12 -33 -29 -25 -36 -12C-39 -7 -41 -9 -39 -14Z" fill={paint('gloss')}/>
          <ellipse cx="14.5" cy="-35.5" rx="3.7" ry="1.65" transform="rotate(23 14.5 -35.5)" fill="#fff8cc" opacity=".8"/>
          <path d="M-31 25C-18 41 14 40 27 22C45 -4 22 -34 -4 -28C-31 -22 -36 7 -20 18" stroke="#da4d00" strokeOpacity=".36" strokeWidth="4.7"/>
          <path d="M-30 23C-16 40 13 36 25 19C41 -4 21 -32 -4 -26C-29 -20 -33 6 -19 16" stroke={paint('band')} strokeWidth="2.1"/>
          <path transform="translate(-1 -1) scale(.72) translate(-75 -59)" fill="#421c0b"
            d="M57 42C56.7 37.6 61 35.7 64.45 38L94.4 57.7C98 60 97.1 65.2 92.35 65.45L83.94 65.89Q82.6 66 83.2 67.25L87 74.15C91 81.8 80.2 87.2 76.25 80.1L72 72.56Q71.3 71.4 70.15 72.34L63.6 78.45C60.97 80.8 58.46 78.8 58.33 75.9Z"/>
        </g>
      </g>
      <g className="hbs-groundcrawl-feeler">
        <path d="M23 49C23 38 17 29 12 23L17 20C24 28 31 35 33 48Z" fill="#ff9a0b"/>
        <path d="M16 24Q23 33 25 40" stroke="#ffe88a" strokeWidth="1.65"/>
        <circle cx="13.6" cy="21.9" r="8.3" fill={paint('tip')}/>
        <ellipse cx="11.5" cy="18.4" rx="3.8" ry="1.7" fill="#fff9cf" opacity=".86" transform="rotate(-26 11.5 18.4)"/>
      </g>
      <g className="hbs-groundcrawl-feeler">
        <path d="M44 46C47 33 52 24 54 14L59 15C59 26 55 38 54 49Z" fill="#ffa211"/>
        <path d="M54 23Q51 33 49 39" stroke="#ffda56" strokeWidth="2"/>
        <circle cx="56.8" cy="15.2" r="9" fill={paint('tip')}/>
        <ellipse cx="54" cy="11" rx="4" ry="1.9" fill="#fffde4" opacity=".85" transform="rotate(-24 54 11)"/>
      </g>
      <path d={back + 'C318 105 308 105 307 96C305 85 295 81 280 81H254C245 81 247 89 241 89C234 89 238 81 227 81H90C81 81 84 85 76 85C70 85 70 81 62 81H32C17 81 14 92 8 91C2 90 2 81 3 73Z'}
        fill={paint('body')} stroke="#ef8c1a" strokeWidth=".75"/>
      <path d={back + 'Q308 75 266 76Q141 78 3 73Z'} fill={paint('lip')}/>
      <path d={`M${left} 49C${left + 12} 49 ${x - 27} 68 ${x} 68 M${right - 13} 53Q${right} 44 ${right + 18} 53 M258 72Q292 71 304 82M310 87Q316 92 315.7 97`}
        stroke="#ffe789" opacity=".75" strokeWidth="2.3"/>
      <path d="M9 61C11 51 24 41 39 42C45 42 48 44 44 46C28 46 20 53 14 61Q8 67 9 61Z" fill={paint('gloss')}/>
      <ellipse cx="49" cy="46.1" rx="2.5" ry="1.35" fill="#fffce6" opacity=".81" transform="rotate(20 49 46)"/>
      <path d="M6 81Q6 91 12 86M28 79L55 79M68 80C74 81 73 84 79 82M232 79.8C238 80 237 86.8 241 86.7M254 79.4Q272 78.3 281 79M310 93Q311 100 314 100"
        stroke="#ffedac" opacity=".79" strokeWidth="1.4"/>
      <g transform="translate(0 -1.7)">
        <g fill="#50200e"><ellipse cx="24" cy="61.2" rx="2.7" ry="3.7"/><ellipse cx="48" cy="60.5" rx="2.7" ry="3.7"/></g>
        <g fill="#fff9e2"><circle cx="23.3" cy="59.8" r=".95"/><circle cx="47.3" cy="59.2" r=".95"/></g>
        <g fill="#f95729" opacity=".54"><ellipse cx="16" cy="68" rx="5" ry="2.7"/><ellipse cx="56" cy="67" rx="5" ry="2.7"/></g>
        <path d="M31.6 66.4C33.3 70.1 38.7 70 40.4 66.1" stroke="#732a11" strokeWidth="1.9"/>
      </g>
    </svg>
  </button>
}
