// SPDX-License-Identifier: MPL-2.0
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProductActivityLogo } from './ProductActivityLogo'
import { createActivityMotion } from './productLogoMotionClient'
import { ReadyCelebrationLogo } from './ReadyCelebrationLogo'
import { WelcomeProductLogo } from './WelcomeProductLogo'

const activityMotion = vi.hoisted(() => ({ create: vi.fn(), draw: vi.fn() }))
const celebration = vi.hoisted(() => ({
  create: vi.fn<typeof import('./productLogoCelebration').createProductLogoCelebration>(),
  draw: vi.fn<(ms: number, surges?: readonly number[]) => void>(),
}))
const openingMotion = vi.hoisted(() => ({
  create: vi.fn<typeof import('./productLogoOpening').createProductLogoOpening>(),
  draw: vi.fn<(ms: number) => void>(),
}))

vi.mock('./productLogoMotion', () => ({ createProductLogoMotion: activityMotion.create }))
vi.mock('./productLogoCelebration', () => ({ createProductLogoCelebration: celebration.create }))
vi.mock('./productLogoOpening', () => ({ createProductLogoOpening: openingMotion.create }))

describe('ProductActivityLogo lifecycle', () => {
  let root: Root, container: HTMLDivElement, reduced: boolean, hidden: boolean
  let intersection: IntersectionObserverCallback | undefined
  let mediaListeners: Set<() => void>, frames: Map<number, FrameRequestCallback>, nextFrame: number
  const disconnect = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    reduced = false; hidden = false; frames = new Map(); mediaListeners = new Set(); nextFrame = 0
    intersection = undefined; disconnect.mockClear(); activityMotion.create.mockReset(); activityMotion.draw.mockReset()
    activityMotion.create.mockImplementation(async (canvas: HTMLCanvasElement, size: number) => {
      canvas.width = size; canvas.height = size
      return { draw: activityMotion.draw }
    })
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { const id = ++nextFrame; frames.set(id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.stubGlobal('matchMedia', () => ({ get matches() { return reduced }, addEventListener: (_name: string, listener: () => void) => mediaListeners.add(listener), removeEventListener: (_name: string, listener: () => void) => mediaListeners.delete(listener) }))
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { intersection = callback }
      observe() {}
      disconnect = disconnect
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  async function render(active: boolean, variant: 'mark' | 'inverse' = 'mark', replayLabel?: string) {
    await act(async () => root.render(<ProductActivityLogo active={active} variant={variant} size={28} replayLabel={replayLabel} />))
  }
  async function observe(isIntersecting: boolean) {
    await act(async () => { intersection?.([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver); await vi.dynamicImportSettled() })
  }
  async function frame(time: number) {
    await act(async () => { const pending = [...frames.values()]; frames.clear(); pending.forEach((callback) => callback(time)) })
  }

  it('replays the existing animation on idle clicks and settles without extra UI or frames', async () => {
    await render(false, 'mark', '播放标志动画')
    expect(activityMotion.create).not.toHaveBeenCalled()
    await act(async () => container.querySelector('button')!.click())
    await observe(true)
    await frame(100); await frame(180)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('true')
    expect(activityMotion.draw.mock.lastCall![0]).toBeGreaterThan(.22)
    await act(async () => container.querySelector('button')!.click())
    await frame(196)
    expect(activityMotion.draw.mock.lastCall![0]).toBeCloseTo(.236)
    expect(activityMotion.create).toHaveBeenCalledOnce()
    for (let time = 276; time <= 3396; time += 80) await frame(time)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('false')
    expect(container.textContent).toBe('')
    expect(container.querySelector('button')?.hasAttribute('title')).toBe(false)
    expect(frames.size).toBe(0)
    expect(mediaListeners.size).toBe(0)
  })

  it('lets real activity take over a replay and never revives it after the task ends', async () => {
    await render(false, 'mark', '播放标志动画')
    await act(async () => container.querySelector('button')!.click())
    await observe(true); await frame(100)
    await render(true, 'mark', '播放标志动画')
    expect(container.querySelector('button')?.disabled).toBe(true)
    for (let time = 180; time <= 3380; time += 80) await frame(time)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('true')
    expect(activityMotion.create).toHaveBeenCalledOnce()
    await render(false, 'mark', '播放标志动画')
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('false')
    expect(frames.size).toBe(0)
    reduced = true
    await act(async () => container.querySelector('button')!.click())
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('false')
    expect(activityMotion.create).toHaveBeenCalledOnce()
  })

  it('loads only for a visible active mark and stops when hidden, inactive or unmounted', async () => {
    await render(false)
    expect(activityMotion.create).not.toHaveBeenCalled()
    expect(container.querySelector('img')?.alt).toBe('鸿宝书')
    await render(true)
    expect(activityMotion.create).not.toHaveBeenCalled()
    await observe(true)
    expect(activityMotion.create).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-ready')).toBe('true')
    await frame(100); await frame(116)
    const beforeHide = activityMotion.draw.mock.lastCall![0]
    await observe(false)
    expect(frames.size).toBe(0)
    await observe(true); await frame(5000)
    expect(activityMotion.draw.mock.lastCall![0]).toBe(beforeHide)
    await render(true, 'inverse')
    expect(activityMotion.create).toHaveBeenCalledTimes(1)
    expect(activityMotion.draw.mock.lastCall![1]).toBe(true)
    hidden = true
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(frames.size).toBe(0)
    hidden = false
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(frames.size).toBe(1)
    await render(false)
    expect(frames.size).toBe(0)
    expect(disconnect).toHaveBeenCalled()
    expect(mediaListeners.size).toBe(0)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-playing')).toBe('false')
  })

  it('honors reduced motion before loading, and reacts to the preference changing', async () => {
    reduced = true
    await render(true); await observe(true)
    expect(activityMotion.create).not.toHaveBeenCalled()
    reduced = false
    await act(async () => { mediaListeners.forEach((listener) => listener()); await vi.dynamicImportSettled() })
    expect(activityMotion.create).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(1)
    reduced = true
    await act(async () => mediaListeners.forEach((listener) => listener()))
    expect(frames.size).toBe(0)
  })

  it('retains the static mark if animation preparation fails and ignores a late unmounted result', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    activityMotion.create.mockRejectedValueOnce(new Error('Image unavailable'))
    await render(true); await observe(true)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-ready')).toBe('false')
    expect(container.querySelector('img')).not.toBeNull()
    expect(frames.size).toBe(0)
    await render(false)
    let resolve: ((value: { draw: typeof activityMotion.draw }) => void) | undefined
    activityMotion.create.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    await render(true); await observe(true); await render(false)
    await act(async () => resolve?.({ draw: activityMotion.draw }))
    expect(frames.size).toBe(0)
    expect(container.querySelector('.product-activity-logo')?.getAttribute('data-ready')).toBe('false')
  })
})

describe('productLogoMotionClient', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('shares the animation worker, coalesces busy frames and releases it after the last visible logo', async () => {
    const terminate = vi.fn()
    const ports: MessagePort[] = []
    const requests: Array<{ seconds: number; inverse: boolean }> = []
    const worker = vi.fn(class {
      terminate = terminate
      postMessage({ port }: { port: MessagePort }) {
        ports.push(port)
        port.onmessage = ({ data }) => { if (data === null) port.close(); else requests.push(data) }
        port.postMessage({ bitmap: {} })
      }
    })
    // Use a same-thread port so the fake bitmap can own its close callback.
    class LocalPort {
      peer?: LocalPort
      onmessage?: (event: { data: unknown }) => void
      postMessage(data: unknown) {
        const message = data && typeof data === 'object' && 'bitmap' in data ? { bitmap: { close: vi.fn() } } : data
        queueMicrotask(() => this.peer?.onmessage?.({ data: message }))
      }
      close() {}
    }
    vi.stubGlobal('MessageChannel', class {
      port1 = new LocalPort()
      port2 = new LocalPort()
      constructor() { this.port1.peer = this.port2; this.port2.peer = this.port1 }
    })
    vi.stubGlobal('Worker', worker)
    vi.stubGlobal('OffscreenCanvas', class {})
    const ctx = { clearRect: vi.fn(), drawImage: vi.fn() }
    const canvas = () => ({ getContext: () => ctx }) as unknown as HTMLCanvasElement
    const first = { seconds: .22, inverse: false }
    const a = new AbortController(), b = new AbortController()
    try {
      const firstMotion = await createActivityMotion(canvas(), 84, first, a.signal, vi.fn())
      await createActivityMotion(canvas(), 84, first, b.signal, vi.fn())
      expect(worker).toHaveBeenCalledTimes(1)
      firstMotion.draw(1, false); firstMotion.draw(2, false); firstMotion.draw(3, true)
      await Promise.resolve()
      expect(requests).toEqual([{ seconds: 1, inverse: false }])
      ports[0]!.postMessage({ bitmap: {} })
      await Promise.resolve(); await Promise.resolve()
      expect(requests.at(-1)).toEqual({ seconds: 3, inverse: true })
      a.abort()
      expect(terminate).not.toHaveBeenCalled()
    } finally { a.abort(); b.abort() }
    expect(terminate).toHaveBeenCalledTimes(1)
  })
})

describe('ReadyCelebrationLogo', () => {
  let container: HTMLDivElement, root: Root, now: number, reduced: boolean, hidden: boolean
  let frames: Map<number, FrameRequestCallback>, listeners: Set<() => void>

  beforeEach(() => {
    now = 12000
    reduced = false
    hidden = false
    frames = new Map()
    listeners = new Set()
    let next = 0
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('CanvasRenderingContext2D', class {})
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return reduced },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }))
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this } as CanvasRenderingContext2D
    })
    celebration.create.mockReset().mockResolvedValue(celebration.draw)
    celebration.draw.mockClear()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function mount() {
    await act(async () => root.render(
      <StrictMode>
        <ReadyCelebrationLogo className="first-run-welcome__logo" replayLabel="播放标志动画" />
      </StrictMode>,
    ))
    await act(async () => { await vi.dynamicImportSettled() })
  }

  async function advance(ms: number) {
    now += ms
    await act(async () => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach(callback => callback(now))
    })
  }

  const logo = () => container.querySelector<HTMLElement>('.first-run-welcome__logo')!
  const canvas = () => container.querySelector('canvas')

  it('erupts immediately, keeps spraying continuously into steady cruise, and injects additive surges on click or keyboard', async () => {
    await mount()
    expect(celebration.create).toHaveBeenCalledTimes(1)
    expect(celebration.draw.mock.calls).toEqual([[0, [0]]])
    expect(logo().dataset.playing).toBe('true')
    expect(logo().dataset.ready).toBe('true')
    expect(logo().getAttribute('role')).toBe('button')
    expect(logo().getAttribute('aria-label')).toBe('播放标志动画')
    expect(canvas()).toBeTruthy()
    expect(container.querySelectorAll('button')).toHaveLength(0)

    await advance(16)
    expect(celebration.draw).toHaveBeenLastCalledWith(0, [0])
    for (let i = 0; i < 60; i++) await advance(60)
    expect(celebration.draw.mock.lastCall).toEqual([3600, [0]])
    expect(frames.size).toBe(1)
    expect(canvas()).toBeTruthy()

    await act(async () => { logo().click() })
    await advance(16)
    expect(celebration.create).toHaveBeenCalledTimes(1)
    expect(celebration.draw).toHaveBeenLastCalledWith(3616, [0, 3600])

    await advance(80)
    await act(async () => {
      logo().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await advance(16)
    expect(celebration.draw).toHaveBeenLastCalledWith(3712, [0, 3600, 3696])
  })

  it('pauses while document is hidden and resumes cleanly when visible', async () => {
    await mount()
    expect(frames.size).toBe(1)
    hidden = true
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(frames.size).toBe(0)
    hidden = false
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(frames.size).toBe(1)
  })

  it('respects reduced motion on mount and when toggled live', async () => {
    reduced = true
    await mount()
    expect(celebration.create).not.toHaveBeenCalled()
    expect(canvas()).toBeNull()
    expect(logo().getAttribute('role')).toBeNull()

    reduced = false
    await act(async () => {
      listeners.forEach(listener => listener())
      await vi.dynamicImportSettled()
    })
    expect(celebration.create).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(1)

    reduced = true
    await act(async () => listeners.forEach(listener => listener()))
    expect(frames.size).toBe(0)
    expect(canvas()).toBeNull()
    expect(logo().querySelector('img')).toBeTruthy()
  })

  it.each(['matchMedia', 'jsdom', 'context', 'decode'])('falls back quietly to static mark on %s failure', async failure => {
    const error = vi.spyOn(console, 'error')
    const warning = vi.spyOn(console, 'warn')
    if (failure === 'matchMedia') vi.stubGlobal('matchMedia', undefined)
    if (failure === 'jsdom') vi.stubGlobal('CanvasRenderingContext2D', undefined)
    if (failure === 'context') vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null)
    if (failure === 'decode') {
      celebration.create.mockRejectedValueOnce(new DOMException('Invalid image', 'EncodingError'))
    }
    await mount()
    expect(canvas()).toBeNull()
    expect(logo().querySelector('img')).toBeTruthy()
    expect(logo().dataset.playing).toBeUndefined()
    expect(logo().getAttribute('role')).toBeNull()
    expect(frames.size).toBe(0)
    expect(error).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
  })

  it('aborts pending setup cleanly on unmount', async () => {
    let finish!: (draw: typeof celebration.draw) => void
    celebration.create.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await mount()
    const signal = celebration.create.mock.calls[0][1]
    await act(async () => root.render(null))
    expect(signal.aborted).toBe(true)
    await act(async () => finish(celebration.draw))
    expect(celebration.draw).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
  })
})

describe('WelcomeProductLogo', () => {
  let container: HTMLDivElement, root: Root, now: number, reduced: boolean
  let frames: Map<number, FrameRequestCallback>, listeners: Set<() => void>
  const introTime = vi.fn<(ms: number) => void>()

  beforeEach(() => {
    now = 8000
    reduced = false
    frames = new Map()
    listeners = new Set()
    let next = 0
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('CanvasRenderingContext2D', class {})
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return reduced },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }))
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++next, callback); return next })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this } as CanvasRenderingContext2D
    })
    openingMotion.create.mockReset().mockResolvedValue(openingMotion.draw)
    openingMotion.draw.mockClear()
    introTime.mockClear()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function mount(playOnMount = true) {
    await act(async () => root.render(<StrictMode><WelcomeProductLogo className="first-run-welcome__logo" playOnMount={playOnMount}
      replayLabel="播放标志动画" onIntroTime={introTime} /></StrictMode>))
    await act(async () => { await vi.dynamicImportSettled() })
  }
  async function advance(ms: number) {
    now += ms
    await act(async () => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach(callback => callback(0))
    })
  }
  const logo = () => container.querySelector<HTMLElement>('.first-run-welcome__logo')!
  const canvas = () => container.querySelector('canvas')

  it('opens once using elapsed time, hands off to the PNG, and replays only the mark', async () => {
    await mount()
    expect(openingMotion.create).toHaveBeenCalledTimes(1)
    expect(openingMotion.draw.mock.calls).toEqual([[0]])
    expect(logo().dataset.playback).toBe('intro')
    expect(logo().style.getPropertyValue('--welcome-mark-ms')).toBe('0')
    expect(canvas()).toBeTruthy()
    await advance(6.94)
    expect(introTime.mock.lastCall?.[0]).toBeCloseTo(6.94)
    await advance(578.06)
    expect(openingMotion.draw).toHaveBeenLastCalledWith(585)
    await advance(705)
    expect(logo().style.getPropertyValue('--welcome-mark-ms')).toBe('1290')
    await advance(10)
    expect(openingMotion.draw).toHaveBeenLastCalledWith(1300)
    expect(frames.size).toBe(0)
    expect(canvas()).toBeNull()
    expect(logo().getAttribute('aria-label')).toBe('播放标志动画')
    expect(logo().querySelector('img')?.getAttribute('src')).toContain('hongbaoshu-mark.png')

    introTime.mockClear()
    await act(async () => { logo().click(); await vi.dynamicImportSettled() })
    expect(logo().dataset.playback).toBe('replay')
    expect(openingMotion.draw).toHaveBeenLastCalledWith(0)
    await act(async () => logo().click())
    expect(openingMotion.create).toHaveBeenCalledTimes(2)
    await advance(1600)
    expect(introTime).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
    expect(canvas()).toBeNull()
    expect(container.querySelectorAll('button')).toHaveLength(0)
    expect(container.textContent).toBe('')
  })

  it('returns already open and permits an explicit keyboard replay', async () => {
    await mount(false)
    expect(canvas()).toBeNull()
    expect(openingMotion.create).not.toHaveBeenCalled()
    expect(logo().tabIndex).toBe(0)
    await act(async () => {
      logo().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
      await vi.dynamicImportSettled()
    })
    expect(logo().dataset.playback).toBe('replay')
    await advance(1300)
    expect(introTime).not.toHaveBeenCalled()
  })

  it('honours reduced motion on mount and if the preference changes during a replay', async () => {
    reduced = true
    await mount()
    expect(openingMotion.create).not.toHaveBeenCalled()
    expect(canvas()).toBeNull()
    expect(logo().getAttribute('role')).toBeNull()
    reduced = false
    await act(async () => listeners.forEach(listener => listener()))
    expect(openingMotion.create).not.toHaveBeenCalled()
    await act(async () => { logo().click(); await vi.dynamicImportSettled() })
    expect(frames.size).toBe(1)
    reduced = true
    await act(async () => listeners.forEach(listener => listener()))
    expect(frames.size).toBe(0)
    expect(canvas()).toBeNull()
    expect(logo().querySelector('img')).toBeTruthy()
    expect(introTime).not.toHaveBeenCalled()
  })

  it.each(['matchMedia', 'jsdom', 'context', 'decode'])('quietly falls back to the static logo on %s failure', async failure => {
    const error = vi.spyOn(console, 'error'), warning = vi.spyOn(console, 'warn')
    const decode = vi.fn(async () => { throw new DOMException('Invalid image', 'EncodingError') })
    if (failure === 'matchMedia') vi.stubGlobal('matchMedia', undefined)
    if (failure === 'jsdom') vi.stubGlobal('CanvasRenderingContext2D', undefined)
    if (failure === 'context') vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null)
    if (failure === 'decode') {
      vi.stubGlobal('Image', class { decode = decode })
      const implementation = await vi.importActual<typeof import('./productLogoOpening')>('./productLogoOpening')
      openingMotion.create.mockImplementation(implementation.createProductLogoOpening)
    }
    await mount()
    expect(canvas()).toBeNull()
    expect(logo().querySelector('img')).toBeTruthy()
    expect(logo().hasAttribute('data-playback')).toBe(false)
    expect(logo().getAttribute('role')).toBeNull()
    expect(frames.size).toBe(0)
    expect(introTime).not.toHaveBeenCalled()
    if (failure === 'jsdom') expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled()
    if (failure === 'decode') expect(decode).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
  })

  it('discards a late renderer after the welcome view has gone away', async () => {
    let finish!: (draw: typeof openingMotion.draw) => void
    openingMotion.create.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await mount()
    expect(logo().dataset.playback).toBe('intro')
    expect(logo().style.getPropertyValue('--welcome-mark-ms')).toBe('')
    const signal = openingMotion.create.mock.calls[0][1]
    await act(async () => root.render(null))
    expect(signal.aborted).toBe(true)
    await act(async () => finish(openingMotion.draw))
    expect(openingMotion.draw).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
    expect(listeners.size).toBe(0)
  })
})
