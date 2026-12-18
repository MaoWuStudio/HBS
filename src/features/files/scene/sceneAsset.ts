// SPDX-License-Identifier: MPL-2.0
import * as T from 'three'
import type { ScenePacket } from '@shared/workspace/scenePreview'

export async function loadSceneAsset(packet: ScenePacket): Promise<T.Object3D> {
  const bytes = packet.bytes.slice().buffer as ArrayBuffer
  if (packet.format === 'obj') {
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js')
    return new OBJLoader().parse(new TextDecoder().decode(bytes))
  }
  if (packet.format === 'ply' || packet.format === 'stl') {
    const geometry = packet.format === 'ply'
      ? new (await import('three/addons/loaders/PLYLoader.js')).PLYLoader().parse(bytes)
      : new (await import('three/addons/loaders/STLLoader.js')).STLLoader().parse(bytes)
    const vertexColors = geometry.hasAttribute('color')
    if (packet.format === 'ply' && !geometry.index) return new T.Points(geometry, new T.PointsMaterial({ vertexColors, size: 2, sizeAttenuation: false }))
    if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals()
    return new T.Mesh(geometry, new T.MeshStandardMaterial({ vertexColors, side: T.DoubleSide }))
  }
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')
  const urls = new Map<string, string>()
  const manager = new T.LoadingManager()
  let failed = false
  manager.onError = () => { failed = true }
  manager.setURLModifier(uri => {
    const local = urls.get(uri)
    if (local) return local
    // Only embedded resources and object URLs created by the loader itself.
    if (uri.startsWith('data:') || uri.startsWith('blob:')) return uri
    throw new Error('scene_external_resource')
  })
  try {
    for (const { uri, bytes } of packet.resources) urls.set(uri, URL.createObjectURL(new Blob([bytes.slice()])))
    const result = await new GLTFLoader(manager).parseAsync(bytes, '')
    if (failed) { disposeScene(result.scene); throw new Error('scene_resource_failed') }
    result.scene.animations = result.animations
    return result.scene
  } finally {
    for (const url of urls.values()) URL.revokeObjectURL(url)
  }
}

export function disposeScene(root: T.Object3D) {
  const textures = new Set<T.Texture>()
  const materials = new Set<T.Material>()
  root.traverse(item => {
    if (item instanceof T.SkinnedMesh) item.skeleton?.dispose()
    if (!(item instanceof T.Mesh || item instanceof T.Line || item instanceof T.Points || item instanceof T.Sprite)) return
    item.geometry.dispose()
    for (const material of Array.isArray(item.material) ? item.material : [item.material]) materials.add(material)
  })
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof T.Texture) textures.add(value)
    material.dispose()
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) texture.image.close()
    texture.dispose()
  }
}
