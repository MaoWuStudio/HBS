// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { promisify } from 'node:util'
import { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector, type WorkspaceTextEncoding } from '../../workspace/files/workspace-text-codec'
import { throwIfStructuredTraversalAborted } from './structured-workspace-traversal'
import type { StructuredSearchInputs } from './workspace-grep-temporary-files'

const readChunk = promisify(fs.read)
const CHUNK_BYTES = 64 * 1024
const PREFILTER_BUFFER_BYTES = 1024 * 1024

async function writeBytes(file: fs.promises.FileHandle, bytes: Buffer): Promise<void> {
  for (let written = 0; written < bytes.length;) {
    const { bytesWritten } = await file.write(bytes, written, bytes.length - written, null)
    written += bytesWritten
  }
}

/** Called inside the checked source-descriptor boundary. Small files stay in
 * memory; large UTF-8/binary files can copy their original representation once.
 * Other large text keeps the existing full detection then source-transcoding
 * passes, avoiding an extra raw copy. Only a failed UTF-8 fast path rechecks a
 * private copy. The input batch owns each file from its exclusive creation. */
export async function writeStructuredSearchSnapshot(input: {
  descriptor: number
  inputs: StructuredSearchInputs
  name: string
  signal?: AbortSignal
  onRead?: (bytes: number) => void
  mayContainMatch?: undefined
}): Promise<{ name: string; binary: boolean }>
export async function writeStructuredSearchSnapshot(input: {
  descriptor: number
  inputs: StructuredSearchInputs
  name: string
  signal?: AbortSignal
  onRead?: (bytes: number) => void
  mayContainMatch?: (utf8Bytes: Buffer) => boolean
}): Promise<{ name: string | null; binary: boolean }>
export async function writeStructuredSearchSnapshot(input: {
  descriptor: number
  inputs: StructuredSearchInputs
  name: string
  signal?: AbortSignal
  onRead?: (bytes: number) => void
  mayContainMatch?: (utf8Bytes: Buffer) => boolean
}): Promise<{ name: string | null; binary: boolean }> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
  const maxBufferedBytes = input.mayContainMatch ? PREFILTER_BUFFER_BYTES : CHUNK_BYTES
  const buffered: Buffer[] = []
  let position = 0
  let detector: ReturnType<typeof createWorkspaceTextEncodingDetector> | undefined
  let preferredUtf8: WorkspaceTextEncoding | undefined
  let usedRawCandidate: boolean | undefined
  let utf8Validator: TextDecoder | undefined
  let utf8Failed = false
  let snapshotMode: 'buffered' | 'raw' | 'source-transcode' = 'buffered'
  let destination: fs.promises.FileHandle | undefined
  const normalized = input.name + '.utf8'
  try {
    while (true) {
      throwIfStructuredTraversalAborted(input.signal)
      const { bytesRead } = await readChunk(input.descriptor, buffer, 0, buffer.length, position)
      detector ??= createWorkspaceTextEncodingDetector(buffer.subarray(0, bytesRead))
      if (bytesRead === 0) break
      input.onRead?.(bytesRead)
      const bytes = buffer.subarray(0, bytesRead)
      if (snapshotMode === 'buffered' && usedRawCandidate === undefined && position + bytesRead > CHUNK_BYTES) {
        const candidate = detector.end({ complete: false })
        usedRawCandidate = !candidate || candidate.encoding === 'utf-8' && candidate.encodingSource === 'utf8'
      }
      if (snapshotMode === 'buffered' && position + bytesRead > maxBufferedBytes) {
        const candidate = detector.end({ complete: false })
        snapshotMode = !candidate || candidate.encoding === 'utf-8' && candidate.encodingSource === 'utf8'
          ? 'raw' : 'source-transcode'
        if (candidate?.encoding === 'utf-8' && candidate.encodingSource === 'utf8') {
          preferredUtf8 = candidate
          utf8Validator = createWorkspaceTextDecoder(candidate)
          for (const pending of buffered) utf8Validator.decode(pending, { stream: true })
        }
        if (snapshotMode === 'source-transcode') buffered.length = 0
      }
      if (utf8Validator) {
        try { utf8Validator.decode(bytes, { stream: true }) }
        catch { utf8Failed = true; utf8Validator = undefined }
      } else if (!utf8Failed) detector.write(bytes)
      position += bytesRead
      if (snapshotMode === 'buffered') {
        buffered.push(Buffer.from(bytes))
        continue
      }
      if (snapshotMode === 'source-transcode') continue
      if (!destination) {
        destination = await input.inputs.create(input.name)
        for (const pending of buffered) await writeBytes(destination, pending)
        buffered.length = 0
      }
      await writeBytes(destination, bytes)
    }
    if (snapshotMode === 'buffered') {
      const encoding = detector.end()
      const rawInput = !encoding || encoding.encoding === 'utf-8' && encoding.encodingSource !== 'bom'
      const bytes = buffered.length === 0 ? Buffer.alloc(0) : buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, position)
      const payload = rawInput ? bytes : Buffer.from(createWorkspaceTextDecoder(encoding!).decode(bytes), 'utf8')
      if (input.mayContainMatch && !input.mayContainMatch(payload)) {
        return { name: null, binary: !encoding }
      }
      const outputName = usedRawCandidate && !rawInput ? normalized : input.name
      destination = await input.inputs.create(outputName)
      await destination.writeFile(payload, { signal: input.signal })
      await input.inputs.finishWriting(outputName)
      return { name: outputName, binary: !encoding }
    }
    if (snapshotMode === 'source-transcode') {
      const encoding = detector.end()
      const decoder = encoding ? createWorkspaceTextDecoder(encoding) : null
      destination = await input.inputs.create(input.name)
      position = 0
      while (true) {
        throwIfStructuredTraversalAborted(input.signal)
        const { bytesRead } = await readChunk(input.descriptor, buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        input.onRead?.(bytesRead)
        const bytes = buffer.subarray(0, bytesRead)
        await writeBytes(destination, decoder ? Buffer.from(decoder.decode(bytes, { stream: true }), 'utf8') : bytes)
        position += bytesRead
      }
      if (decoder) await writeBytes(destination, Buffer.from(decoder.decode(), 'utf8'))
      await input.inputs.finishWriting(input.name)
      return { name: input.name, binary: !encoding }
    }
    const privateSource = destination!
    let encoding: WorkspaceTextEncoding | null
    if (preferredUtf8) {
      try { utf8Validator?.decode() } catch { utf8Failed = true }
      if (utf8Failed) {
        // A late legacy byte or incomplete final character invalidates the fast
        // path. Re-run the exact detector on retained bytes before classifying it.
        let fallback: ReturnType<typeof createWorkspaceTextEncodingDetector> | undefined
        position = 0
        while (true) {
          throwIfStructuredTraversalAborted(input.signal)
          const { bytesRead } = await privateSource.read(buffer, 0, buffer.length, position)
          fallback ??= createWorkspaceTextEncodingDetector(buffer.subarray(0, bytesRead))
          if (bytesRead === 0) break
          input.onRead?.(bytesRead)
          fallback.write(buffer.subarray(0, bytesRead))
          position += bytesRead
        }
        encoding = fallback.end()
      } else encoding = preferredUtf8
    } else encoding = detector.end()
    const rawInput = !encoding || encoding.encoding === 'utf-8' && encoding.encodingSource !== 'bom'
    if (rawInput) {
      await input.inputs.finishWriting(input.name)
      return { name: input.name, binary: !encoding }
    }

    destination = await input.inputs.create(normalized)
    const decoder = createWorkspaceTextDecoder(encoding!)
    position = 0
    while (true) {
      throwIfStructuredTraversalAborted(input.signal)
      const { bytesRead } = await privateSource.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      input.onRead?.(bytesRead)
      await writeBytes(destination, Buffer.from(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }), 'utf8'))
      position += bytesRead
    }
    await writeBytes(destination, Buffer.from(decoder.decode(), 'utf8'))
    await input.inputs.finishWriting(normalized)
    await input.inputs.discard(input.name)
    return { name: normalized, binary: false }
  } catch (error) {
    // A skipped source or a deadline can leave this query running. Release its
    // partial inputs now and retry outstanding cleanup at the batch boundary.
    await Promise.allSettled([input.inputs.discard(input.name), input.inputs.discard(normalized)])
    throw error
  }
}
