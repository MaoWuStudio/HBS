// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  createReadStream,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from 'fs'
import path from 'path'
import { detectPreviewMimeTypeFromSignature } from '@shared/workspace/mediaPreview'
import type {
  WorkspaceFileContent,
  WorkspaceTextFileWindow,
  WorkspaceTextSearchMatch,
  WorkspaceTextSearchResult,
  WorkspaceZipArchiveEntry,
  WorkspaceZipArchivePreview,
} from '@shared/workspace/workspaceFiles'
import { issueWorkbenchMediaPreviewUrl } from '../media/workbench-media-preview-registry'
import { createWorkspaceTextDecoder, decodeWorkspaceText, encodeWorkspaceText, readWorkspaceTextEncodingFromDescriptor, type WorkspaceDecodedText } from './workspace-text-codec'
export type { WorkspaceDecodedText } from './workspace-text-codec'

export interface WorkspaceFileCodecHost {
  resolveWorkspacePath(rootPath: string, relativePath: string): string
}

export interface WorkspaceFileCodecPort {
  readonly maxFileReadBytes: number
  readFile(folderPath: string, relativePath: string, fullText?: boolean): WorkspaceFileContent
  readFileSnapshotFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    fullText?: boolean
  }): { file: WorkspaceFileContent; rawBuffer?: Buffer }
  readTextFileWindow(
    folderPath: string,
    relativePath: string,
    options?: { startLine?: number; maxLines?: number },
  ): Promise<WorkspaceTextFileWindow>
  readTextFileWindowFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    options?: { startLine?: number; maxLines?: number }
  }): Promise<WorkspaceTextFileWindow>
  searchTextFile(
    folderPath: string,
    relativePath: string,
    query: string,
    options?: { maxMatches?: number },
  ): Promise<WorkspaceTextSearchResult>
  searchTextFileFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    query: string
    options?: { maxMatches?: number }
  }): Promise<WorkspaceTextSearchResult>
  readFileSample(absolutePath: string, maxBytes: number): Buffer
  detectMimeType(relativePath: string, sample: Buffer): string
  inferFileKind(mimeType: string): WorkspaceFileContent['kind']
  decodeText(buffer: Buffer): WorkspaceDecodedText | null
  encodeWorkspaceText(
    content: string,
    encoding: string,
    encodingSource: WorkspaceFileContent['encodingSource'],
  ): Buffer | null
}

class WorkspaceFileCodec {
  private readonly maxFileReadBytes = 5 * 1024 * 1024
  private readonly maxInlinePreviewBytes = 12 * 1024 * 1024
  private readonly defaultTextWindowLines = 1200
  private readonly maxTextWindowLines = 5000
  private readonly maxTextSearchMatches = 100

  constructor(private readonly host: WorkspaceFileCodecHost) {}

  createPort(): WorkspaceFileCodecPort {
    return Object.freeze({
      maxFileReadBytes: this.maxFileReadBytes,
      readFile: (folderPath, relativePath, fullText) => this.readFile(folderPath, relativePath, fullText),
      readFileSnapshotFromDescriptor: (input) => this.readFileSnapshotFromDescriptor(input),
      readTextFileWindow: (folderPath, relativePath, options) => (
        this.readTextFileWindow(folderPath, relativePath, options)
      ),
      readTextFileWindowFromDescriptor: (input) => this.readTextFileWindowFromDescriptor(input),
      searchTextFile: (folderPath, relativePath, query, options) => (
        this.searchTextFile(folderPath, relativePath, query, options)
      ),
      searchTextFileFromDescriptor: (input) => this.searchTextFileFromDescriptor(input),
      readFileSample: (absolutePath, maxBytes) => this.readFileSample(absolutePath, maxBytes),
      detectMimeType: (relativePath, sample) => this.detectMimeType(relativePath, sample),
      inferFileKind: (mimeType) => this.inferFileKind(mimeType),
      decodeText: decodeWorkspaceText,
      encodeWorkspaceText,
    } satisfies WorkspaceFileCodecPort)
  }

  private resolveWorkspacePath(rootPath: string, relativePath: string): string {
    return this.host.resolveWorkspacePath(rootPath, relativePath)
  }

  readFile(folderPath: string, relativePath: string, fullText = false): WorkspaceFileContent {
    const absolutePath = this.resolveWorkspacePath(folderPath, relativePath)
    const descriptor = openSync(absolutePath, 'r')
    try {
      return this.readFileSnapshotFromDescriptor({ descriptor, absolutePath, relativePath, fullText }).file
    } finally {
      closeSync(descriptor)
    }
  }

  /**
   * Decode a file exclusively through an already-authorized descriptor. No
   * target bytes or metadata are fetched again through the pathname.
   */
  readFileSnapshotFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    fullText?: boolean
  }): { file: WorkspaceFileContent; rawBuffer?: Buffer } {
    const stats = fstatSync(input.descriptor)
    if (!stats.isFile()) {
      throw new Error('目标不是文件')
    }
    const absolutePath = path.resolve(input.absolutePath)
    const relativePath = input.relativePath
    const extension = path.extname(absolutePath).toLowerCase()
    const sample = this.readFileSampleFromDescriptor(
      input.descriptor,
      Math.min(Math.max(stats.size, 1), 8192),
    )
    const mimeType = this.detectMimeType(relativePath, sample)
    const kind = this.inferFileKind(mimeType)
    const isSvg = mimeType === 'image/svg+xml'
    if (kind === 'image' || kind === 'pdf' || kind === 'audio' || kind === 'video') {
      const decodedSvgSample = isSvg ? decodeWorkspaceText(sample) : null
      const previewUrl = issueWorkbenchMediaPreviewUrl({
        descriptor: input.descriptor,
        absolutePath,
      })
      if (stats.size > this.maxInlinePreviewBytes) {
        return {
          file: this.createMetadataOnlyFileContent({
            relativePath,
            absolutePath,
            lastModifiedAt: stats.mtimeMs,
            byteLength: stats.size,
            extension,
            mimeType,
            kind,
            encoding: decodedSvgSample?.encoding ?? '',
            encodingConfidence: decodedSvgSample?.encodingConfidence ?? 'certain',
            encodingSource: decodedSvgSample?.encodingSource ?? 'empty',
            isText: Boolean(decodedSvgSample),
            fallbackReason: 'too-large',
            isPreviewable: true,
            previewUrl,
          }),
        }
      }

      if (!isSvg) {
        return {
          file: {
            path: relativePath,
            absolutePath,
            lastModifiedAt: stats.mtimeMs,
            kind,
            mimeType,
            extension,
            content: '',
            byteLength: stats.size,
            encoding: '',
            encodingConfidence: 'certain',
            encodingSource: 'empty',
            isText: false,
            isPreviewable: true,
            previewUrl,
            readMode: 'full',
            maxInlinePreviewBytes: this.maxInlinePreviewBytes,
          },
        }
      }

      const previewBuffer = this.readFileBufferFromDescriptor(input.descriptor, stats.size)
      const decodedSvg = decodeWorkspaceText(previewBuffer)
      return {
        rawBuffer: previewBuffer,
        file: {
          path: relativePath,
          absolutePath,
          lastModifiedAt: stats.mtimeMs,
          kind,
          mimeType,
          extension,
          content: decodedSvg?.content ?? '',
          byteLength: stats.size,
          encoding: decodedSvg?.encoding ?? '',
          encodingConfidence: decodedSvg?.encodingConfidence ?? 'certain',
          encodingSource: decodedSvg?.encodingSource ?? 'empty',
          isText: Boolean(decodedSvg),
          isPreviewable: true,
          previewUrl,
          readMode: 'full',
          maxInlinePreviewBytes: this.maxInlinePreviewBytes,
        },
      }
    }
    if (mimeType === 'application/zip' || extension === '.zip') {
      const zipArchive = this.readZipArchiveFromDescriptor(input.descriptor, stats.size)
      return {
        file: this.createBinaryFileContent(
          relativePath,
          absolutePath,
          stats.size,
          extension,
          mimeType,
          stats.mtimeMs,
          zipArchive ?? undefined,
        ),
      }
    }
    if (!input.fullText && stats.size > this.maxFileReadBytes) {
      const decodedSample = decodeWorkspaceText(sample)
      if (kind === 'text' || decodedSample) {
        return {
          file: this.createMetadataOnlyFileContent({
            relativePath,
            absolutePath,
            lastModifiedAt: stats.mtimeMs,
            byteLength: stats.size,
            extension,
            mimeType: this.isLikelyTextMimeType(mimeType) ? mimeType : 'text/plain',
            kind: 'text',
            encoding: decodedSample?.encoding ?? '',
            encodingConfidence: decodedSample?.encodingConfidence ?? 'certain',
            encodingSource: decodedSample?.encodingSource ?? 'empty',
            isText: true,
            fallbackReason: 'too-large',
            maxReadableBytes: this.maxFileReadBytes,
          }),
        }
      }
      return {
        file: this.createBinaryFileContent(
          relativePath,
          absolutePath,
          stats.size,
          extension,
          mimeType,
          stats.mtimeMs,
        ),
      }
    }

    const buffer = this.readFileBufferFromDescriptor(input.descriptor, stats.size)
    const decoded = decodeWorkspaceText(buffer)
    if (!decoded) {
      return {
        rawBuffer: buffer,
        file: this.createBinaryFileContent(
          relativePath,
          absolutePath,
          stats.size,
          extension,
          mimeType,
          stats.mtimeMs,
        ),
      }
    }

    return {
      rawBuffer: buffer,
      file: {
        path: relativePath,
        absolutePath,
        lastModifiedAt: stats.mtimeMs,
        kind: 'text',
        mimeType: this.isLikelyTextMimeType(mimeType) ? mimeType : 'text/plain',
        extension,
        content: decoded.content,
        byteLength: buffer.byteLength,
        encoding: decoded.encoding,
        encodingConfidence: decoded.encodingConfidence,
        encodingSource: decoded.encodingSource,
        isText: true,
        isPreviewable: true,
        readMode: 'full',
        maxReadableBytes: this.maxFileReadBytes,
      },
    }
  }

  async readTextFileWindow(
    folderPath: string,
    relativePath: string,
    options?: { startLine?: number; maxLines?: number },
  ): Promise<WorkspaceTextFileWindow> {
    const absolutePath = this.resolveWorkspacePath(folderPath, relativePath)
    const descriptor = openSync(absolutePath, 'r')
    try {
      return await this.readTextFileWindowFromDescriptor({
        descriptor,
        absolutePath,
        relativePath,
        options,
      })
    } finally {
      closeSync(descriptor)
    }
  }

  async readTextFileWindowFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    options?: { startLine?: number; maxLines?: number }
  }): Promise<WorkspaceTextFileWindow> {
    const context = this.getTextFileReadContextFromDescriptor(input)
    const requestedStartLine = Math.max(1, Math.trunc(input.options?.startLine ?? 1))
    const maxLines = Math.max(1, Math.min(
      this.maxTextWindowLines,
      Math.trunc(input.options?.maxLines ?? this.defaultTextWindowLines),
    ))
    const lines: string[] = []

    const result = await this.visitTextFileLines(
      context.absolutePath,
      context,
      (line, lineNumber) => {
        if (lineNumber >= requestedStartLine && lines.length < maxLines) {
          lines.push(line)
        }
      },
      input.descriptor,
    )

    if (lines.length === 0 && result.lineCount > 0 && requestedStartLine > result.lineCount) {
      const clampedStartLine = Math.max(1, result.lineCount - maxLines + 1)
      return this.readTextFileWindowFromDescriptor({
        ...input,
        options: { startLine: clampedStartLine, maxLines },
      })
    }

    const startLine = lines.length > 0 ? requestedStartLine : 1
    const endLine = lines.length > 0 ? startLine + lines.length - 1 : startLine
    const content = lines.join('\n')

    return {
      path: input.relativePath,
      absolutePath: context.absolutePath,
      content,
      byteLength: context.byteLength,
      windowByteLength: Buffer.byteLength(content, 'utf8'),
      extension: context.extension,
      mimeType: context.mimeType,
      encoding: context.encoding,
      encodingConfidence: context.encodingConfidence,
      encodingSource: context.encodingSource,
      startLine,
      endLine,
      requestedStartLine,
      maxLines,
      totalLines: result.lineCount,
      hasPrevious: startLine > 1,
      hasNext: endLine < result.lineCount,
    }
  }

  async searchTextFile(
    folderPath: string,
    relativePath: string,
    query: string,
    options?: { maxMatches?: number },
  ): Promise<WorkspaceTextSearchResult> {
    const context = this.getTextFileReadContext(folderPath, relativePath)
    return this.searchTextFileWithContext(context, relativePath, query, options)
  }

  async searchTextFileFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
    query: string
    options?: { maxMatches?: number }
  }): Promise<WorkspaceTextSearchResult> {
    const context = this.getTextFileReadContextFromDescriptor(input)
    return this.searchTextFileWithContext(
      context,
      input.relativePath,
      input.query,
      input.options,
      input.descriptor,
    )
  }

  private async searchTextFileWithContext(
    context: ReturnType<WorkspaceFileCodec['getTextFileReadContext']>,
    relativePath: string,
    query: string,
    options?: { maxMatches?: number },
    descriptor?: number,
  ): Promise<WorkspaceTextSearchResult> {
    const normalizedQuery = query.trim()
    const maxMatches = Math.max(1, Math.min(500, Math.trunc(options?.maxMatches ?? this.maxTextSearchMatches)))
    const matches: WorkspaceTextSearchMatch[] = []

    if (!normalizedQuery) {
      return {
        path: relativePath,
        absolutePath: context.absolutePath,
        query: normalizedQuery,
        byteLength: context.byteLength,
        extension: context.extension,
        mimeType: context.mimeType,
        encoding: context.encoding,
        encodingConfidence: context.encodingConfidence,
        encodingSource: context.encodingSource,
        matches,
        maxMatches,
        limited: false,
        totalLinesScanned: 0,
      }
    }

    const lowerQuery = normalizedQuery.toLocaleLowerCase()
    let limited = false
    const result = await this.visitTextFileLines(context.absolutePath, context, (line, lineNumber) => {
      const matchStart = line.toLocaleLowerCase().indexOf(lowerQuery)
      if (matchStart < 0) {
        return
      }

      matches.push({
        lineNumber,
        preview: this.buildTextSearchPreview(line, matchStart, normalizedQuery.length),
        matchStart,
        matchEnd: matchStart + normalizedQuery.length,
      })

      if (matches.length >= maxMatches) {
        limited = true
        return false
      }
    }, descriptor)

    return {
      path: relativePath,
      absolutePath: context.absolutePath,
      query: normalizedQuery,
      byteLength: context.byteLength,
      extension: context.extension,
      mimeType: context.mimeType,
      encoding: context.encoding,
      encodingConfidence: context.encodingConfidence,
      encodingSource: context.encodingSource,
      matches,
      maxMatches,
      limited,
      totalLinesScanned: result.lineCount,
    }
  }

  private createBinaryFileContent(
    relativePath: string,
    absolutePath: string,
    byteLength: number,
    extension: string,
    mimeType: string,
    lastModifiedAt?: number,
    zipArchive?: WorkspaceZipArchivePreview,
  ): WorkspaceFileContent {
    return {
      path: relativePath,
      absolutePath,
      lastModifiedAt: lastModifiedAt ?? statSync(absolutePath).mtimeMs,
      kind: 'binary',
      mimeType,
      extension,
      content: '',
      byteLength,
      encoding: '',
      encodingConfidence: 'certain',
      encodingSource: 'empty',
      isText: false,
      isPreviewable: Boolean(zipArchive),
      ...(zipArchive ? { zipArchive } : {}),
      readMode: 'metadata',
      fallbackReason: 'binary',
      maxReadableBytes: this.maxFileReadBytes,
      maxInlinePreviewBytes: this.maxInlinePreviewBytes,
    }
  }

  private readZipArchiveFromDescriptor(
    descriptor: number,
    byteLength: number,
  ): WorkspaceZipArchivePreview | null {
    const maxCentralDirBytes = 2 * 1024 * 1024
    const maxPreviewEntries = 500
    if (byteLength < 22) return null
    try {
      const tailLength = Math.min(byteLength, 65_557)
      const tail = Buffer.allocUnsafe(tailLength)
      const tailRead = readSync(descriptor, tail, 0, tailLength, byteLength - tailLength)
      if (tailRead < 22) return null
      let eocdOffset = -1
      for (let i = tailRead - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === 0x06054b50) {
          eocdOffset = i
          break
        }
      }
      if (eocdOffset < 0) return null
      const cdSize = tail.readUInt32LE(eocdOffset + 12)
      const cdOffset = tail.readUInt32LE(eocdOffset + 16)
      if (
        cdSize === 0xffffffff
        || cdOffset === 0xffffffff
        || cdSize > maxCentralDirBytes
        || cdOffset + cdSize > byteLength
      ) {
        return null
      }
      const cd = Buffer.allocUnsafe(cdSize)
      let offset = 0
      while (offset < cdSize) {
        const read = readSync(descriptor, cd, offset, cdSize - offset, cdOffset + offset)
        if (read === 0) return null
        offset += read
      }
      const entries: WorkspaceZipArchiveEntry[] = []
      let totalEntries = 0
      let cursor = 0
      const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
      while (cursor + 46 <= cdSize) {
        if (cd.readUInt32LE(cursor) !== 0x02014b50) break
        const uncompressedSize = cd.readUInt32LE(cursor + 24)
        const nameLen = cd.readUInt16LE(cursor + 28)
        const extraLen = cd.readUInt16LE(cursor + 30)
        const commentLen = cd.readUInt16LE(cursor + 32)
        const nameStart = cursor + 46
        const nameEnd = nameStart + nameLen
        if (nameEnd > cdSize) break
        const entryPath = utf8Decoder.decode(cd.subarray(nameStart, nameEnd))
        totalEntries += 1
        if (entries.length < maxPreviewEntries) {
          entries.push({
            path: entryPath,
            byteLength: uncompressedSize,
            directory: entryPath.endsWith('/'),
          })
        }
        cursor = nameEnd + extraLen + commentLen
      }
      return totalEntries > 0 || cdSize === 0
        ? { entries, totalEntries, truncated: totalEntries > entries.length }
        : null
    } catch {
      return null
    }
  }

  private createMetadataOnlyFileContent(params: {
    relativePath: string
    absolutePath: string
    lastModifiedAt?: number
    byteLength: number
    extension: string
    mimeType: string
    kind: WorkspaceFileContent['kind']
    encoding: string
    encodingConfidence: WorkspaceFileContent['encodingConfidence']
    encodingSource: WorkspaceFileContent['encodingSource']
    isText: boolean
    fallbackReason: NonNullable<WorkspaceFileContent['fallbackReason']>
    maxReadableBytes?: number
    isPreviewable?: boolean
    previewUrl?: string
  }): WorkspaceFileContent {
    return {
      path: params.relativePath,
      absolutePath: params.absolutePath,
      lastModifiedAt: params.lastModifiedAt ?? statSync(params.absolutePath).mtimeMs,
      kind: params.kind,
      mimeType: params.mimeType,
      extension: params.extension,
      content: '',
      byteLength: params.byteLength,
      encoding: params.encoding,
      encodingConfidence: params.encodingConfidence,
      encodingSource: params.encodingSource,
      isText: params.isText,
      isPreviewable: params.isPreviewable ?? false,
      previewUrl: params.previewUrl,
      readMode: 'metadata',
      fallbackReason: params.fallbackReason,
      maxReadableBytes: params.maxReadableBytes ?? this.maxFileReadBytes,
      maxInlinePreviewBytes: this.maxInlinePreviewBytes,
    }
  }

  private getTextFileReadContext(folderPath: string, relativePath: string): {
    absolutePath: string
    byteLength: number
    extension: string
    mimeType: string
    encoding: string
    encodingConfidence: WorkspaceFileContent['encodingConfidence']
    encodingSource: WorkspaceFileContent['encodingSource']
  } {
    const absolutePath = this.resolveWorkspacePath(folderPath, relativePath)
    const descriptor = openSync(absolutePath, 'r')
    try {
      return this.getTextFileReadContextFromDescriptor({ descriptor, absolutePath, relativePath })
    } finally {
      closeSync(descriptor)
    }
  }

  private getTextFileReadContextFromDescriptor(input: {
    descriptor: number
    absolutePath: string
    relativePath: string
  }): {
    absolutePath: string
    byteLength: number
    extension: string
    mimeType: string
    encoding: string
    encodingConfidence: WorkspaceFileContent['encodingConfidence']
    encodingSource: WorkspaceFileContent['encodingSource']
  } {
    const absolutePath = path.resolve(input.absolutePath)
    const stats = fstatSync(input.descriptor)

    if (!stats.isFile()) {
      throw new Error('Target is not a file')
    }

    const extension = path.extname(absolutePath).toLowerCase()
    const sample = this.readFileSampleFromDescriptor(
      input.descriptor,
      Math.min(Math.max(stats.size, 1), 8192),
    )
    const mimeType = this.detectMimeType(input.relativePath, sample)
    const decoded = readWorkspaceTextEncodingFromDescriptor(input.descriptor)
    if (!decoded) {
      throw new Error('Only text files can be opened in large-file mode')
    }

    return {
      absolutePath,
      byteLength: stats.size,
      extension,
      mimeType: this.isLikelyTextMimeType(mimeType) ? mimeType : 'text/plain',
      ...decoded,
    }
  }

  private async visitTextFileLines(
    absolutePath: string,
    encoding: Pick<WorkspaceFileContent, 'encoding' | 'encodingSource'>,
    visitor: (line: string, lineNumber: number) => false | void,
    descriptor?: number,
  ): Promise<{ lineCount: number }> {
    const decoder = createWorkspaceTextDecoder(encoding)
    let pending = ''
    let lineCount = 0
    let stopped = false

    const stream = descriptor === undefined
      ? createReadStream(absolutePath, { highWaterMark: 64 * 1024 })
      : createReadStream(absolutePath, {
          fd: descriptor,
          autoClose: false,
          start: 0,
          highWaterMark: 64 * 1024,
        })
    for await (const chunk of stream) {
      if (stopped) {
        break
      }

      pending += decoder.decode(chunk as Buffer, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''

      for (const rawLine of lines) {
        lineCount += 1
        const shouldContinue = visitor(rawLine.replace(/\r$/, ''), lineCount)
        if (shouldContinue === false) {
          stopped = true
          break
        }
      }
    }

    if (!stopped) {
      pending += decoder.decode()
      if (pending.length > 0) {
        lineCount += 1
        visitor(pending.replace(/\r$/, ''), lineCount)
      }
    }

    return { lineCount }
  }

  private buildTextSearchPreview(line: string, matchStart: number, matchLength: number): string {
    const previewRadius = 96
    const start = Math.max(0, matchStart - previewRadius)
    const end = Math.min(line.length, matchStart + matchLength + previewRadius)
    const prefix = start > 0 ? '...' : ''
    const suffix = end < line.length ? '...' : ''
    return `${prefix}${line.slice(start, end)}${suffix}`
  }

  private readFileSample(absolutePath: string, maxBytes: number): Buffer {
    const safeLength = Math.max(0, maxBytes)
    if (safeLength === 0) {
      return Buffer.alloc(0)
    }

    const fd = openSync(absolutePath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(safeLength)
      const bytesRead = readSync(fd, buffer, 0, safeLength, 0)
      return buffer.subarray(0, bytesRead)
    } finally {
      closeSync(fd)
    }
  }

  private readFileSampleFromDescriptor(descriptor: number, maxBytes: number): Buffer {
    const safeLength = Math.max(0, maxBytes)
    if (safeLength === 0) {
      return Buffer.alloc(0)
    }
    const buffer = Buffer.allocUnsafe(safeLength)
    const bytesRead = readSync(descriptor, buffer, 0, safeLength, 0)
    return buffer.subarray(0, bytesRead)
  }

  private readFileBufferFromDescriptor(descriptor: number, byteLength: number): Buffer {
    if (byteLength <= 0) {
      return Buffer.alloc(0)
    }
    const buffer = Buffer.allocUnsafe(byteLength)
    let offset = 0
    while (offset < byteLength) {
      const bytesRead = readSync(descriptor, buffer, offset, byteLength - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return offset === byteLength ? buffer : buffer.subarray(0, offset)
  }

  private detectMimeType(relativePath: string, sample: Buffer): string {
    const fromSignature = detectPreviewMimeTypeFromSignature(sample)
    if (fromSignature) {
      return fromSignature
    }

    const extension = path.extname(relativePath).toLowerCase()
    const knownTypes: Record<string, string> = {
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.markdown': 'text/markdown',
      '.json': 'application/json',
      '.jsonc': 'application/json',
      '.yaml': 'application/yaml',
      '.yml': 'application/yaml',
      '.xml': 'application/xml',
      '.html': 'text/html',
      '.htm': 'text/html',
      '.css': 'text/css',
      '.scss': 'text/x-scss',
      '.less': 'text/x-less',
      '.js': 'text/javascript',
      '.mjs': 'text/javascript',
      '.cjs': 'text/javascript',
      '.ts': 'text/typescript',
      '.tsx': 'text/typescript',
      '.jsx': 'text/javascript',
      '.py': 'text/x-python',
      '.java': 'text/x-java-source',
      '.go': 'text/x-go',
      '.rs': 'text/x-rust',
      '.c': 'text/x-c',
      '.h': 'text/x-c',
      '.hpp': 'text/x-c++',
      '.cpp': 'text/x-c++',
      '.cs': 'text/x-csharp',
      '.sh': 'text/x-shellscript',
      '.ps1': 'text/x-powershell',
      '.sql': 'text/x-sql',
      '.toml': 'application/toml',
      '.ini': 'text/plain',
      '.log': 'text/plain',
      '.csv': 'text/csv',
      '.tsv': 'text/tab-separated-values',
      '.ipynb': 'application/x-ipynb+json',
      '.svg': 'image/svg+xml',
      '.avif': 'image/avif',
      '.png': 'image/png',
      '.apng': 'image/apng',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.jfif': 'image/jpeg',
      '.pjpeg': 'image/jpeg',
      '.pjp': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
      '.ico': 'image/x-icon',
      '.cur': 'image/x-icon',
      '.tif': 'image/tiff',
      '.tiff': 'image/tiff',
      '.heic': 'image/heic',
      '.heif': 'image/heif',
      '.jxl': 'image/jxl',
      '.pdf': 'application/pdf',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.oga': 'audio/ogg',
      '.opus': 'audio/opus',
      '.weba': 'audio/webm',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.aac': 'audio/aac',
      '.aif': 'audio/aiff',
      '.aiff': 'audio/aiff',
      '.caf': 'audio/x-caf',
      '.wma': 'audio/x-ms-wma',
      '.amr': 'audio/amr',
      '.ape': 'audio/x-ape',
      '.mka': 'audio/x-matroska',
      '.ra': 'audio/vnd.rn-realaudio',
      '.mp4': 'video/mp4',
      '.m4v': 'video/x-m4v',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.qt': 'video/quicktime',
      '.ogv': 'video/ogg',
      '.mpg': 'video/mpeg',
      '.mpeg': 'video/mpeg',
      '.avi': 'video/x-msvideo',
      '.mkv': 'video/x-matroska',
      '.wmv': 'video/x-ms-wmv',
      '.flv': 'video/x-flv',
      '.3gp': 'video/3gpp',
      '.3g2': 'video/3gpp2',
      '.asf': 'video/x-ms-asf',
      '.rm': 'application/vnd.rn-realmedia',
      '.rmvb': 'application/vnd.rn-realmedia-vbr',
      '.vob': 'video/mpeg',
      '.m2ts': 'video/mp2t',
      '.zip': 'application/zip',
      '.gz': 'application/gzip',
      '.7z': 'application/x-7z-compressed',
      '.rar': 'application/vnd.rar',
      '.tar': 'application/x-tar',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    }

    return knownTypes[extension] ?? 'application/octet-stream'
  }

  private inferFileKind(mimeType: string): WorkspaceFileContent['kind'] {
    if (mimeType.startsWith('image/')) {
      return 'image'
    }
    if (mimeType === 'application/pdf') {
      return 'pdf'
    }
    if (mimeType.startsWith('audio/')) {
      return 'audio'
    }
    if (mimeType.startsWith('video/')) {
      return 'video'
    }
    if (this.isLikelyTextMimeType(mimeType)) {
      return 'text'
    }
    return 'binary'
  }

  private isLikelyTextMimeType(mimeType: string): boolean {
    if (
      mimeType.startsWith('application/vnd.openxmlformats-officedocument.')
      || mimeType === 'application/msword'
      || mimeType === 'application/vnd.ms-powerpoint'
      || mimeType === 'application/vnd.ms-excel'
    ) {
      return false
    }

    return mimeType.startsWith('text/')
      || mimeType.includes('json')
      || mimeType.includes('xml')
      || mimeType.includes('javascript')
      || mimeType.includes('typescript')
      || mimeType.includes('yaml')
      || mimeType.includes('toml')
      || mimeType.includes('shellscript')
      || mimeType.includes('powershell')
      || mimeType.includes('markdown')
  }
}

export function createWorkspaceFileCodec(host: WorkspaceFileCodecHost): WorkspaceFileCodecPort {
  return new WorkspaceFileCodec(host).createPort()
}
