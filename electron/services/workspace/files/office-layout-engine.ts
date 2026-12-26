// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { documentPlatform } from '../../host/platform-composition'
import type { OfficeLayoutEngine, OfficeLayoutKind } from '@shared/workspace/officeLayoutPreview'
import { getDocumentRuntimeService } from './document-runtime'
import { runDocumentPreviewProcess } from './document-preview-process'

export interface OfficeLayoutEngineRunner {
  resolve(kind: OfficeLayoutKind): Promise<{
    engine: OfficeLayoutEngine
    fingerprint: string
    render(source: string, output: string, signal: AbortSignal): Promise<void>
  }>
}

/** First-party runtime and helpers. User preview authority is held by the file owner. */
export function createOfficeLayoutEngineRunner(): OfficeLayoutEngineRunner {
  return { async resolve(_kind) {
    const service = getDocumentRuntimeService()
    const [runtime, renderer] = await Promise.all([service.prepare(), service.prepareRenderer()])
    const scripts = runtime.helpersDirectory
    const managed = documentPlatform.runtime === 'managed'
    const engine: OfficeLayoutEngine = managed
      ? { id: 'collabora', name: 'Collabora Office', available: true, version: renderer.version }
      : { id: 'libreoffice', name: 'LibreOffice', available: true, version: renderer.version }
    const profile = managed ? 'collabora-profile.xcu' : 'libreoffice-profile.xcu'
    const hash = createHash('sha256').update(engine.id).update(renderer.fingerprint)
    const helpers = ['office.py', 'office_renderer.py', profile, 'docx_validation.py', 'document_files.py', 'chart_preview.py', 'workbook_ooxml.py']
    for (const file of helpers) hash.update(await fs.readFile(path.join(scripts, file)))
    return { engine, fingerprint: hash.digest('hex'),
      async render(source, output, signal) {
        const work = await fs.mkdtemp(path.join(path.dirname(output), 'conversion-'))
        let failure: unknown
        try {
          const result: unknown = JSON.parse(await runDocumentPreviewProcess(runtime.python, path.join(scripts, 'office.py'), source, work, signal))
          if (!result || typeof result !== 'object' || !('pdf' in result) || typeof result.pdf !== 'string'
            || path.relative(work, result.pdf).startsWith('..') || path.isAbsolute(path.relative(work, result.pdf))) throw new Error('文档转换返回了无效输出路径。')
          await fs.rename(result.pdf, output)
        } catch (error) { failure = error }
        try {
          // Cancellation can stop Python before its finally path. Only
          // remove the private profile recorded by this Host-owned helper task.
          // POSIX previews use a private TMPDIR under work, removed below.
          const tasks = documentPlatform.preview === 'broker' ? await fs.readdir(work, { withFileTypes: true }) : []
          for (const entry of tasks) {
            if (!entry.isDirectory() || !/^hbs-office-[a-f0-9]{32}$/u.test(entry.name)) continue
            try {
              const task: unknown = JSON.parse(await fs.readFile(path.join(work, entry.name, 'task.json'), 'utf8'))
              if (task && typeof task === 'object' && 'profile' in task && typeof task.profile === 'string'
                && path.dirname(task.profile).toLowerCase() === path.resolve(os.tmpdir()).toLowerCase()
                && /^hbs-lo-[a-f0-9]{32}$/u.test(path.basename(task.profile)) && !(await fs.lstat(task.profile)).isSymbolicLink()) await fs.rm(task.profile, { recursive: true, force: true })
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
          await fs.rm(work, { recursive: true, force: true })
        } catch (error) {
          console.warn('文档转换临时文件清理未完成：', error)
        }
        if (failure) throw failure
      },
    }
  } }
}
