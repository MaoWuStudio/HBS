// SPDX-License-Identifier: MPL-2.0
import * as T from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { ChatSceneLocation } from '@shared/chat/chatAttachmentSource'
import { disposeScene } from './sceneAsset'

type View = ChatSceneLocation['view']
type Camera = T.PerspectiveCamera | T.OrthographicCamera
export type ScenePosition = Omit<ChatSceneLocation, 'revision' | 'bundleRevision'>
export type SceneFrame = ScenePosition & { playing: boolean; duration: number }

export function createViewport(canvas: HTMLCanvasElement, asset: T.Object3D, update: (frame: SceneFrame) => void, ended: () => void) {
  const bounds = new T.Box3().setFromObject(asset)
  const sphere = bounds.getBoundingSphere(new T.Sphere())
  if (bounds.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) throw new Error('scene_empty')
  const radius = sphere.radius
  const scene = new T.Scene()
  const camera = new T.PerspectiveCamera(38, 1, radius / 10000, radius * 10000)
  const orthos = {
    top: new T.OrthographicCamera(), front: new T.OrthographicCamera(), right: new T.OrthographicCamera(),
  }
  const nodes: T.Object3D[] = []
  const materialFlags = new Map<T.MeshBasicMaterial | T.MeshStandardMaterial | T.MeshPhongMaterial, boolean>()
  let triangles = 0
  asset.traverse(item => {
    if (item instanceof T.Mesh || item instanceof T.Line || item instanceof T.Points) nodes.push(item)
    if (item instanceof T.Mesh) {
      triangles += Math.floor((item.geometry.index?.count ?? item.geometry.getAttribute('position')?.count ?? 0) / 3)
      for (const m of Array.isArray(item.material) ? item.material : [item.material]) {
        if ('wireframe' in m) materialFlags.set(m, m.wireframe)
      }
    }
  })
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true })
  renderer.setPixelRatio(window.devicePixelRatio || 1)
  renderer.autoClear = false
  const grid = new T.GridHelper(radius * 5, 28, 0x8d8b89, 0x929598)
  grid.material.transparent = true
  grid.material.opacity = .22
  grid.position.copy(sphere.center)
  grid.position.y = bounds.min.y
  const key = new T.DirectionalLight(0xfff4e6, 2.25)
  key.position.set(3, 5, 4)
  const fill = new T.DirectionalLight(0xc4deff, 1.6)
  fill.position.set(-4, 3, -3)
  const highlight = new T.Box3Helper(new T.Box3(), 0xe47d39)
  highlight.visible = false
  scene.add(asset, grid, key, fill, new T.HemisphereLight(0xffffff, 0x9f9b98, 1.7), highlight)
  const controls = new OrbitControls(camera, canvas)
  controls.enableZoom = false
  controls.zoomToCursor = false
  controls.minDistance = radius / 1000
  controls.maxDistance = radius * 1000
  const mixer = new T.AnimationMixer(asset)
  const clips = asset.animations
  let node = -1, clip = clips.length ? 0 : -1, time = 0, speed = 1, looping = false, playing = false, wire = false
  let view: View = 'perspective', closed = false
  let width = 1, height = 1, zoom = 1, raf = 0, last = 0, pending = false
  const panes: { x: number; y: number; w: number; h: number; camera: Camera }[] = []
  const duration = () => clips[clip]?.duration ?? 0
  const position = (): ScenePosition => ({
    view, eye: camera.position.toArray(), target: controls.target.toArray(), zoom, node, clip, time, wire,
  })
  function request() {
    if (closed || pending) return
    pending = true
    raf = requestAnimationFrame(draw)
  }
  function resize() {
    width = Math.max(canvas.clientWidth, 1)
    height = Math.max(canvas.clientHeight, 1)
    renderer.setSize(width, height, false)
    request()
  }
  function focus(index = -1) {
    const current = nodes[index] ? new T.Box3().setFromObject(nodes[index]).getBoundingSphere(new T.Sphere()) : sphere
    if (current.radius <= 0) return
    controls.target.copy(current.center)
    camera.position.set(1, .62, 1.55).normalize().multiplyScalar(radius * 3.5).add(controls.target)
    zoom = radius / current.radius
    controls.update()
    request()
  }
  function showPane(name: Exclude<View, 'quad'>, x: number, y: number, w: number, h: number) {
    const aspect = w / h
    const scale = Math.min(aspect, 1) * zoom
    const cam = name === 'perspective' ? camera : orthos[name]
    if (cam instanceof T.PerspectiveCamera) {
      cam.aspect = aspect
      cam.zoom = scale
    } else {
      const span = radius * 1.13 / scale
      cam.left = -span * aspect
      cam.right = -cam.left
      cam.bottom = -span
      cam.top = span
      cam.near = radius / 10000
      cam.far = radius * 10000
      cam.up.set(0, name === 'top' ? 0 : 1, name === 'top' ? -1 : 0)
      cam.position.set(Number(name === 'right'), Number(name === 'top'), Number(name === 'front')).multiplyScalar(radius * 4).add(controls.target)
      cam.lookAt(controls.target)
    }
    cam.updateProjectionMatrix()
    panes.push({ x, y, w, h, camera: cam })
    renderer.setViewport(x, height - y - h, w, h)
    renderer.setScissor(x, height - y - h, w, h)
    renderer.render(scene, cam)
  }
  function draw(now: number) {
    pending = false
    if (closed) return
    let complete = false
    if (playing) {
      const next = time + (last ? (now - last) * speed / 1000 : 0)
      if (looping && duration() > 0 && next >= duration()) {
        mixer.clipAction(clips[clip]).reset().play()
        time = next % duration()
      } else time = Math.min(duration(), next)
      last = now
      mixer.setTime(time)
      if (time >= duration()) { playing = false; complete = true }
    }
    highlight.visible = !!nodes[node]
    if (highlight.visible) highlight.box.setFromObject(nodes[node])
    renderer.setScissorTest(false)
    renderer.clear()
    renderer.setScissorTest(true)
    panes.length = 0
    if (view === 'quad') {
      const w = width / 2, h = height / 2
      showPane('top', 0, 0, w, h)
      showPane('perspective', w, 0, w, h)
      showPane('front', 0, h, w, h)
      showPane('right', w, h, w, h)
    } else showPane(view, 0, 0, width, height)
    update({ ...position(), playing, duration: duration() })
    if (complete) ended()
    if (playing) request()
  }
  function seek(seconds: number) {
    playing = false
    last = 0
    time = Math.max(0, Math.min(duration(), seconds))
    if (clips[clip]) {
      const action = mixer.clipAction(clips[clip])
      action.reset().setLoop(T.LoopOnce, 1).play()
      action.clampWhenFinished = true
      mixer.setTime(time)
    }
    request()
  }
  function chooseClip(index: number) {
    mixer.stopAllAction()
    clip = clips[index] ? index : -1
    seek(0)
  }
  function wireframe(on: boolean) {
    wire = on
    materialFlags.forEach((flag, m) => { m.wireframe = on || flag })
    request()
  }
  let origin: { x: number; y: number } | null = null
  const touches = new Map<number, T.Vector2>()
  function distance() {
    const [a, b] = touches.values()
    return a && b ? a.distanceTo(b) : 0
  }
  function down(e: PointerEvent) {
    if (e.pointerType === 'touch') touches.set(e.pointerId, new T.Vector2(e.clientX, e.clientY))
    if (!e.isPrimary) { origin = null; return }
    origin = { x: e.clientX, y: e.clientY }
    controls.enableRotate = view === 'perspective' || view === 'quad' && e.offsetX >= width / 2 && e.offsetY < height / 2
    controls.mouseButtons.LEFT = controls.enableRotate ? T.MOUSE.ROTATE : T.MOUSE.PAN
    controls.touches.ONE = controls.enableRotate ? T.TOUCH.ROTATE : T.TOUCH.PAN
  }
  function move(e: PointerEvent) {
    const before = distance()
    touches.get(e.pointerId)?.set(e.clientX, e.clientY)
    if (before && distance()) magnify(distance() / before)
  }
  function release(e: PointerEvent) {
    touches.delete(e.pointerId)
  }
  function center() {
    if (node >= 0) focus(node)
  }
  function pick(e: PointerEvent) {
    if (!origin || e.button !== 0 || Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 4) return
    const rect = canvas.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top
    const p = panes.find(item => x >= item.x && x < item.x + item.w && y >= item.y && y < item.y + item.h)
    if (!p) return
    const ray = new T.Raycaster()
    ray.params.Points.threshold = radius * .012
    ray.params.Line.threshold = radius * .012
    ray.setFromCamera(new T.Vector2(2 * (x - p.x) / p.w - 1, 1 - 2 * (y - p.y) / p.h), p.camera)
    const hit = ray.intersectObjects(nodes, false).find(result => result.object.visible)
    node = hit ? nodes.indexOf(hit.object) : -1
    request()
  }
  function magnify(factor: number) {
    zoom = T.MathUtils.clamp(zoom * factor, .01, 1000)
    request()
  }
  function wheel(e: WheelEvent) { e.preventDefault(); magnify(Math.exp(-e.deltaY * .001)) }
  const observer = new ResizeObserver(resize)
  observer.observe(canvas)
  controls.addEventListener('change', request)
  canvas.addEventListener('pointerdown', down, true)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('pointercancel', release)
  canvas.addEventListener('pointerup', release)
  canvas.addEventListener('dblclick', center)
  canvas.addEventListener('pointerup', pick)
  canvas.addEventListener('wheel', wheel, { passive: false })
  resize()
  focus()
  chooseClip(clip)
  return {
    nodes, clips, triangles, position, seek, chooseClip, wireframe, magnify, focus,
    dimensions() { return (nodes[node] ? new T.Box3().setFromObject(nodes[node]) : bounds).getSize(new T.Vector3()).toArray() },
    setView(next: View) { view = next; request() },
    select(index: number) { node = index; request() },
    loop(enabled: boolean) { looping = enabled },
    rate(value: number) { speed = value },
    play() { if (time >= duration()) seek(0); playing = !playing; last = 0; request() },
    grid(enabled: boolean) { grid.visible = enabled; request() },
    capture() {
      renderer.setScissorTest(false)
      renderer.clear()
      renderer.setScissorTest(true)
      for (const p of panes) {
        renderer.setViewport(p.x, height - p.y - p.h, p.w, p.h)
        renderer.setScissor(p.x, height - p.y - p.h, p.w, p.h)
        renderer.render(scene, p.camera)
      }
      return canvas
    },
    restore(value: ScenePosition) {
      view = value.view
      controls.target.fromArray(value.target)
      camera.position.fromArray(value.eye)
      zoom = value.zoom
      node = value.node
      controls.update()
      wireframe(value.wire)
      chooseClip(value.clip)
      seek(value.time)
    },
    dispose() {
      closed = true
      cancelAnimationFrame(raf)
      observer.disconnect()
      canvas.removeEventListener('wheel', wheel)
      canvas.removeEventListener('pointerdown', down, true)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointercancel', release)
      canvas.removeEventListener('pointerup', release)
      canvas.removeEventListener('dblclick', center)
      canvas.removeEventListener('pointerup', pick)
      controls.dispose()
      mixer.stopAllAction()
      mixer.uncacheRoot(asset)
      disposeScene(scene)
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}
