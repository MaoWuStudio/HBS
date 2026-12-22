// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HarnessImagePart } from '@hongbaoshu/harness-core'
import { RUNTIME_PROMPT_IMAGE_MAX_COUNT } from '@shared/runtime/context/runtimePromptImage'
import { ONE_PIXEL_PNG_BASE64 } from '../test-support'
import { normalizeProviderImageTrailer, prepareProviderImage } from './provider-image-preparation'
import { createDecodedProviderImageSidecar, createProviderImageSidecar } from './provider-image-sidecar'
import { verifiedImageDigest } from './verified-image-digest'
import {
  projectProviderPromptImagesFromAttachments,
  ProviderPromptImageProjectionError,
  verifyProviderPromptImageAttachment,
} from './provider-prompt-image'
import {
  createIsolatedSharpClient,
  readImageSharpMetadata,
  resolveLinuxVanillaNodeLaunchSpec,
  SharpOperationFailedError,
  verifyImagePixelsDecodable,
  type IsolatedSharpClient,
} from './sharp-runtime'
import { encodeFixture } from './test-support/image-fixtures.mts'
import { paddedPng } from './test-support/padded-png'
import { invalidViewImageFixtures, validViewImageFixtures } from './test-support/view-image-fixtures'

describe('provider prompt image projection', () => {
  function imageAttachment(overrides: Record<string, unknown> = {}) {
    return {
      type: 'image',
      name: 'pixel.png',
      mimeType: 'image/png',
      content: ONE_PIXEL_PNG_BASE64,
      ...overrides,
    }
  }

  function expectProjectionError(
    action: () => unknown,
    code: ProviderPromptImageProjectionError['code'],
  ) {
    try {
      action()
      throw new Error('expected provider prompt image projection to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderPromptImageProjectionError)
      expect((error as ProviderPromptImageProjectionError).code).toBe(code)
    }
  }

  it('validates and canonicalizes a minimal image attachment', () => {
    const [image] = projectProviderPromptImagesFromAttachments([
      imageAttachment(),
      { type: 'file', name: 'notes.txt', content: 'ignored' },
    ])

    expect(image).toEqual({
      type: 'image',
      mediaType: 'image/png',
      data: ONE_PIXEL_PNG_BASE64,
      detail: 'auto',
      name: 'pixel.png',
      sha256: `sha256:${createHash('sha256')
        .update(Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
        .digest('hex')}`,
      width: 1,
      height: 1,
    })
    expect(Object.isFrozen(image)).toBe(true)
  })

  it('rejects malformed and non-canonical base64 before provider projection', () => {
    for (const content of ['not base64', 'AAAA\n', 'a===']) {
      expectProjectionError(
        () => projectProviderPromptImagesFromAttachments([
          imageAttachment({ content }),
        ]),
        'provider_prompt_image_base64_invalid',
      )
    }
  })

  it('rejects a declared MIME type that disagrees with the image bytes', () => {
    expectProjectionError(
      () => projectProviderPromptImagesFromAttachments([
        imageAttachment({ mimeType: 'image/jpeg' }),
      ]),
      'provider_prompt_image_mime_mismatch',
    )
  })

  it('identifies the failing image among mixed attachments and rejects MIME mismatches before enqueue', async () => {
    const wrong = imageAttachment({ mimeType: 'image/jpeg' })
    expect(() => projectProviderPromptImagesFromAttachments([imageAttachment(), { type: 'file' }, wrong]))
      .toThrow(expect.objectContaining({ code: 'provider_prompt_image_mime_mismatch', imageIndex: 1 }))
    await expect(verifyProviderPromptImageAttachment(wrong)).rejects.toMatchObject({ code: 'provider_prompt_image_mime_mismatch' })
  })

  it('enforces the per-message image-count upper bound', () => {
    const maximum = Array.from(
      { length: RUNTIME_PROMPT_IMAGE_MAX_COUNT },
      (_, index) => imageAttachment({ name: `pixel-${index}.png` }),
    )
    expect(projectProviderPromptImagesFromAttachments(maximum)).toHaveLength(
      RUNTIME_PROMPT_IMAGE_MAX_COUNT,
    )

    expectProjectionError(
      () => projectProviderPromptImagesFromAttachments([
        ...maximum,
        imageAttachment({ name: 'one-too-many.png' }),
      ]),
      'provider_prompt_image_count_exceeded',
    )
  })
})

describe('Provider image send preparation', () => {
  const image = (bytes: Buffer, mediaType = 'image/png'): HarnessImagePart => ({
    type: 'image',
    source: { type: 'base64', mediaType, data: bytes.toString('base64') },
  })
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

  it.each(validViewImageFixtures.filter(f => f.name === 'png' || f.mediaType === 'image/jpeg'))(
    'keeps $name source bytes and original detail, strips only the trailer from the model copy',
    async fixture => {
      const encoded = Buffer.from(fixture.base64, 'base64')
      // A second end marker in the trailer must not override the real boundary.
      const trailer = Buffer.alloc(1604, 0x41)
      encoded.subarray(fixture.name === 'png' ? -12 : -2).copy(trailer, 1576)
      const original = Buffer.concat([encoded, trailer])
      const attachment = { type: 'image', content: original.toString('base64'), mimeType: fixture.mediaType }
      await verifyProviderPromptImageAttachment(attachment)
      expect(projectProviderPromptImagesFromAttachments([attachment])[0]).toMatchObject({
        width: fixture.width, height: fixture.height, mediaType: fixture.mediaType,
        data: attachment.content, sha256: 'sha256:' + digest(original),
      })
      const source = Object.freeze({ ...image(original, fixture.mediaType), detail: 'original' as const })
      const signal = new AbortController().signal
      const copy = await normalizeProviderImageTrailer(source, signal)
      expect(source.source).toMatchObject({ data: attachment.content })
      expect(copy).toMatchObject({ source: { data: fixture.base64 }, detail: 'original', width: fixture.width, height: fixture.height })
      expect(verifiedImageDigest(copy)).toBe(digest(encoded))
      expect(await normalizeProviderImageTrailer(copy, signal)).toBe(copy)
      const untouched = image(encoded, fixture.mediaType)
      expect(await normalizeProviderImageTrailer(untouched, signal)).toBe(untouched)
      const disposable = Buffer.from(original)
      const sidecar = await createDecodedProviderImageSidecar(disposable)
      expect(sidecar.takeBase64()).toBe(attachment.content)
      expect(disposable.every(b => b === 0)).toBe(true)
    },
  )

  it('ignores JPEG end markers embedded inside metadata, and rejects a scan with no real EOI', async () => {
    const encoded = Buffer.from(validViewImageFixtures[1].base64, 'base64')
    const comment = Buffer.from([0xff, 0xfe, 0, 6, 0xff, 0xd8, 0xff, 0xd9])
    const jpeg = Buffer.concat([encoded.subarray(0, 2), comment, encoded.subarray(2)])
    const copy = await normalizeProviderImageTrailer(image(Buffer.concat([jpeg, Buffer.from('tail')]), 'image/jpeg'), new AbortController().signal)
    expect(copy.source).toMatchObject({ data: jpeg.toString('base64') })
    expect(() => createProviderImageSidecar(jpeg.subarray(0, -2))).toThrow('provider_image_truncated')
    expect(() => createProviderImageSidecar(Buffer.from(validViewImageFixtures[0].base64, 'base64').subarray(0, -12)))
      .toThrow('provider_image_truncated')
  })

  it('rejects a structurally complete but undecodable PNG with a trailer before enqueue and on replay', async () => {
    const bytes = Buffer.concat([Buffer.from(invalidViewImageFixtures[0].base64, 'base64'), Buffer.from('tail')])
    const attachment = { content: bytes.toString('base64'), mimeType: 'image/png' }
    await expect(verifyProviderPromptImageAttachment(attachment)).rejects.toMatchObject({ code: 'provider_image_decode_failed' })
    await expect(normalizeProviderImageTrailer(image(bytes), new AbortController().signal))
      .rejects.toMatchObject({ code: 'provider_image_decode_failed' })
  })

  it('does not treat trailing bytes as a missing PNG end checksum', async () => {
    const bytes = Buffer.concat([Buffer.from(validViewImageFixtures[0].base64, 'base64').subarray(0, -4), Buffer.from('trailer')])
    await expect(verifyProviderPromptImageAttachment({ content: bytes.toString('base64'), mimeType: 'image/png' }))
      .rejects.toMatchObject({ code: 'provider_image_format_unsupported' })
  })

  it('rejects a cut JPEG scan even if a new EOI precedes appended bytes', async () => {
    const encoded = await encodeFixture({
      pixels: randomBytes(320 * 240 * 3), raw: { width: 320, height: 240, channels: 3 },
    }, { format: 'jpeg' })
    const incomplete = Buffer.concat([encoded.subarray(0, Math.floor(encoded.length / 2)), Buffer.from([0xff, 0xd9, 0])])
    await expect(verifyProviderPromptImageAttachment({ content: incomplete.toString('base64'), mimeType: 'image/jpeg' }))
      .rejects.toMatchObject({ code: 'provider_image_decode_failed' })
  })

  it('accepts >40MP headers in sidecar inspection before downscaling while preserving explicit original detail', async () => {
    const header = paddedPng(100)
    header.writeUInt32BE(9_000, 16); header.writeUInt32BE(5_000, 20)
    expect(createProviderImageSidecar(header)).toMatchObject({ width: 9_000, height: 5_000, mediaType: 'image/png' })
    const bytes = await encodeFixture({ create: { width: 8_193, height: 1, channels: 4, background: 'blue' } })
    const original = { ...image(bytes), detail: 'original' as const }
    const before = JSON.stringify(original)
    expect(await prepareProviderImage(original, { maxWidth: 8_000, maxHeight: 8_000 }, new AbortController().signal)).toEqual({ image: original, changed: false })
    expect(JSON.stringify(original)).toBe(before)
  })

  it('preserves a fitting image byte for byte and removes oversized encoding overhead without shrinking pixels', async () => {
    const source = image(paddedPng(20 * 1024 * 1024))
    const before = JSON.stringify(source)
    const prepared = await prepareProviderImage(source, { maxBase64Bytes: 10_000_000 }, new AbortController().signal)
    expect(prepared.changed).toBe(true)
    expect(prepared.image).toMatchObject({ width: 1, height: 1 })
    expect(JSON.stringify(source)).toBe(before)
    if (prepared.image.source.type !== 'base64') throw new Error('Expected inline image.')
    expect(prepared.image.source.data.length).toBeLessThanOrEqual(10_000_000)
    await expect(verifyImagePixelsDecodable(Buffer.from(prepared.image.source.data, 'base64'))).resolves.toBeUndefined()
    expect(await prepareProviderImage(prepared.image, { maxBase64Bytes: 10_000_000 }, new AbortController().signal))
      .toEqual({ image: prepared.image, changed: false })
  })

  it('measures encoded bytes after aspect-preserving resize without mutating the original', async () => {
    const original = await encodeFixture({ pixels: randomBytes(500 * 300 * 3), raw: { width: 500, height: 300, channels: 3 } })
    const before = digest(original)
    const prepared = await prepareProviderImage(image(original), { maxBase64Bytes: 80_000 }, new AbortController().signal)
    expect(prepared.changed).toBe(true)
    if (prepared.image.source.type !== 'base64') throw new Error('Expected inline image.')
    expect(prepared.image.source.data.length).toBeLessThanOrEqual(80_000)
    expect(prepared.image.width).toBeLessThan(500)
    expect(prepared.image.width! / prepared.image.height!).toBeCloseTo(500 / 300, 1)
    expect(digest(original)).toBe(before)
  })

  it('keeps alpha and accounts for EXIF orientation when reporting coordinate dimensions', async () => {
    const transparent = await encodeFixture({ create: { width: 100, height: 50, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } })
    const prepared = await prepareProviderImage(image(transparent), { maxWidth: 40, maxHeight: 40 }, new AbortController().signal)
    if (prepared.image.source.type !== 'base64') throw new Error('Expected inline image.')
    const metadata = await readImageSharpMetadata(Buffer.from(prepared.image.source.data, 'base64'))
    expect(metadata).toMatchObject({ width: 40, height: 20, hasAlpha: true })
    const rotated = await encodeFixture({ create: { width: 100, height: 50, channels: 3, background: 'red' } }, { format: 'jpeg', orientation: 6 })
    const oriented = await prepareProviderImage(image(rotated, 'image/jpeg'), { maxWidth: 40, maxHeight: 40 }, new AbortController().signal)
    expect(oriented).toMatchObject({ originalWidth: 50, originalHeight: 100, image: { width: 20, height: 40 } })
  })

  it('honors original detail, rejects malformed input and stops on cancellation', async () => {
    const original = { ...image(paddedPng(1000)), detail: 'original' as const }
    expect(await prepareProviderImage(original, { maxBytes: 100 }, new AbortController().signal)).toEqual({ image: original, changed: false })
    await expect(prepareProviderImage(image(Buffer.from('not an image')), { maxBytes: 100 }, new AbortController().signal)).rejects.toThrow()
    const controller = new AbortController()
    controller.abort(new Error('User stopped image processing.'))
    await expect(prepareProviderImage(original, {}, controller.signal)).rejects.toThrow(/User stopped/u)
  })

  it('cancels ongoing local preparation without changing the source bytes', async () => {
    const original = await encodeFixture({ pixels: randomBytes(1200 * 800 * 3), raw: { width: 1200, height: 800, channels: 3 } })
    const before = digest(original)
    const controller = new AbortController()
    const pending = prepareProviderImage(image(original), { maxBase64Bytes: 10_000 }, controller.signal)
    setImmediate(() => controller.abort(new Error('Stop local image work.')))
    await expect(pending).rejects.toThrow(/Stop local image work/u)
    expect(digest(original)).toBe(before)
  })
})

describe('isolated Sharp native execution client', () => {
  function resolveWorkingTestLaunchSpec() {
    if (process.platform === 'linux') {
      return resolveLinuxVanillaNodeLaunchSpec()
    }
    return {
      command: process.execPath,
      argsPrefix: [] as readonly string[],
      env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    }
  }

  function createTestIsolatedClient(extraOptions: Parameters<typeof createIsolatedSharpClient>[0] = {}): IsolatedSharpClient {
    if (process.platform === 'linux') {
      return createIsolatedSharpClient(extraOptions)
    }
    return createIsolatedSharpClient({
      resolveLaunchSpec: resolveWorkingTestLaunchSpec,
      allowElectronWorkerForTesting: true,
      ...extraOptions,
    })
  }

  const clientsToDispose: IsolatedSharpClient[] = []
  const tempDirs: string[] = []

  afterEach(() => {
    while (clientsToDispose.length > 0) {
      clientsToDispose.pop()?.dispose()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('decodes valid PNG/JPEG/GIF/WebP fixtures and rejects corrupt pixel streams without mutating caller buffers', async () => {
    const client = createTestIsolatedClient()
    clientsToDispose.push(client)

    for (const fixture of validViewImageFixtures) {
      const bytes = Buffer.from(fixture.base64, 'base64')
      const beforeDigest = createHash('sha256').update(bytes).digest('hex')
      await expect(client.verifyPixelsDecodable(bytes)).resolves.toBeUndefined()
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(beforeDigest)
    }

    for (const invalid of invalidViewImageFixtures) {
      const bytes = Buffer.from(invalid.base64, 'base64')
      await expect(client.verifyPixelsDecodable(bytes)).rejects.toBeInstanceOf(SharpOperationFailedError)
    }
  })

  it('streams 20MB buffers, reads EXIF metadata, and transforms PNG/JPEG/WebP over binary frames', async () => {
    const client = createTestIsolatedClient()
    clientsToDispose.push(client)

    const largePng = paddedPng(20 * 1024 * 1024)
    const beforeDigest = createHash('sha256').update(largePng).digest('hex')
    const reencoded = await client.transformImage(
      {
        buffer: largePng,
        autoOrient: true,
        resize: { width: 1, height: 1, fit: 'inside', withoutEnlargement: true },
        format: { kind: 'png', compressionLevel: 9 },
      },
      new AbortController().signal,
    )
    expect(reencoded.byteLength).toBeLessThan(4_096)
    expect(createHash('sha256').update(largePng).digest('hex')).toBe(beforeDigest)
    await expect(client.verifyPixelsDecodable(reencoded)).resolves.toBeUndefined()

    const rotatedJpeg = await encodeFixture({
      create: { width: 80, height: 40, channels: 3, background: 'red' },
    }, { format: 'jpeg', orientation: 6 })
    const meta = await client.readMetadata(rotatedJpeg)
    expect(meta).toMatchObject({ orientation: 6, width: 80, height: 40, format: 'jpeg' })

    const resizedJpeg = await client.transformImage(
      {
        buffer: rotatedJpeg,
        autoOrient: true,
        resize: { width: 20, height: 40, fit: 'inside', withoutEnlargement: true },
        format: { kind: 'jpeg', quality: 100, chromaSubsampling: '4:4:4' },
      },
      new AbortController().signal,
    )
    const resizedMeta = await client.readMetadata(resizedJpeg)
    expect(resizedMeta).toMatchObject({ width: 20, height: 40, format: 'jpeg' })
  })

  it('propagates AbortSignal cancellation and recovers cleanly if a worker process crashes', async () => {
    const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-sharp-crash-'))
    tempDirs.push(crashDir)
    const crashHook = path.join(crashDir, 'crash.cjs')
    fs.writeFileSync(crashHook, 'process.exit(139)\n')

    let attempt = 0
    const client = createIsolatedSharpClient({
      resolveLaunchSpec: () => {
        attempt += 1
        if (attempt === 1) {
          const base = resolveWorkingTestLaunchSpec()
          return {
            command: base.command,
            argsPrefix: [...base.argsPrefix, '--require', crashHook],
            env: base.env,
          }
        }
        return resolveWorkingTestLaunchSpec()
      },
      allowElectronWorkerForTesting: process.platform !== 'linux',
    })
    clientsToDispose.push(client)

    const pngBytes = Buffer.from(validViewImageFixtures[0].base64, 'base64')
    await expect(client.verifyPixelsDecodable(pngBytes)).rejects.toThrow(/sharp_isolated_worker_exited:code:139/u)
    // Next request automatically spawns a fresh worker and succeeds.
    await expect(client.verifyPixelsDecodable(pngBytes)).resolves.toBeUndefined()

    const bigRawPng = await encodeFixture({
      pixels: randomBytes(1000 * 800 * 3), raw: { width: 1000, height: 800, channels: 3 },
    })
    const controller = new AbortController()
    const inFlight = client.transformImage(
      {
        buffer: bigRawPng,
        autoOrient: true,
        resize: { width: 200, height: 160, fit: 'inside', withoutEnlargement: true },
        format: { kind: 'png', compressionLevel: 9 },
      },
      controller.signal,
    )
    setImmediate(() => controller.abort(new Error('cancel_isolated_transform')))
    await expect(inFlight).rejects.toThrow(/cancel_isolated_transform/u)
    await expect(client.verifyPixelsDecodable(pngBytes)).resolves.toBeUndefined()
  })

  it('rejects an Electron binary before attempting to load the native module', async () => {
    if (!process.versions.electron) return
    const client = createIsolatedSharpClient({
      resolveLaunchSpec: () => ({
        command: process.execPath,
        argsPrefix: [],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      }),
      resolveSharpModulePath: () => path.resolve('must-not-be-loaded', 'missing-sharp.cjs'),
      allowElectronWorkerForTesting: false,
    })
    clientsToDispose.push(client)
    const pngBytes = Buffer.from(validViewImageFixtures[0].base64, 'base64')
    await expect(client.verifyPixelsDecodable(pngBytes)).rejects.toThrow(/sharp_isolated_worker_must_not_be_electron/u)
  })

  it('resolves Linux vanilla Node launch specs while rejecting ELECTRON_RUN_AS_NODE wrappers', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-sharp-node-spec-'))
    tempDirs.push(root)

    const electronWrapper = path.join(root, 'electron-wrapper-dir')
    fs.mkdirSync(electronWrapper, { recursive: true })
    const badNode = path.join(electronWrapper, 'node')
    fs.writeFileSync(badNode, '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec /opt/hbs/runtime/electron "$@"\n', { mode: 0o755 })

    const goodDir = path.join(root, 'vanilla-node-dir')
    fs.mkdirSync(goodDir, { recursive: true })
    const goodNode = path.join(goodDir, 'node')
    fs.writeFileSync(goodNode, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(32)]), { mode: 0o755 })

    const resolvedFromPath = resolveLinuxVanillaNodeLaunchSpec({
      PATH: [electronWrapper, goodDir].join(path.delimiter),
    })
    expect(resolvedFromPath).toEqual({ command: goodNode, argsPrefix: [] })

    const loaderPath = path.join(root, 'ld-linux-x86-64.so.2')
    const stageLib = path.join(root, 'lib')
    fs.writeFileSync(loaderPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 })
    fs.mkdirSync(stageLib, { recursive: true })

    const resolvedStaged = resolveLinuxVanillaNodeLaunchSpec({
      HBS_SHARP_NODE_BINARY: goodNode,
      HBS_SHARP_STAGE_LOADER: loaderPath,
      HBS_SHARP_STAGE_LIB_DIR: stageLib,
    })
    expect(resolvedStaged).toEqual({
      command: loaderPath,
      argsPrefix: ['--inhibit-cache', '--library-path', stageLib, goodNode],
    })
  })
})
