// SPDX-License-Identifier: MPL-2.0
import { startTransition, useEffect, useState } from 'react'
import type { Root } from 'mdast'

interface ParseJob { id: number; text: string; filePreview: boolean; finish(tree: Root | undefined): void }
const jobs = new Map<number, ParseJob>()
let worker: Worker | undefined, active: number | undefined, sequence = 0, unavailable = false

function failWorker() {
  unavailable = true
  worker?.terminate(); worker = undefined; active = undefined
  for (const job of jobs.values()) job.finish(undefined)
}

function dispatch() {
  if (active !== undefined || !jobs.size) return
  if (unavailable) { for (const job of jobs.values()) job.finish(undefined); return }
  try {
    if (!worker) {
      worker = new Worker(new URL('./markdownParse.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!data || typeof data !== 'object' || !('id' in data) || data.id !== active || !('tree' in data)) { failWorker(); return }
        const tree = data.tree
        if (tree !== null && (!tree || typeof tree !== 'object' || !('type' in tree) || tree.type !== 'root' || !('children' in tree) || !Array.isArray(tree.children))) { failWorker(); return }
        const job = jobs.get(active!)
        active = undefined
        job?.finish(tree === null ? undefined : tree as Root)
        dispatch()
      }
      worker.onerror = event => { event.preventDefault(); failWorker() }
      worker.onmessageerror = failWorker
    }
    const job = jobs.values().next().value!
    active = job.id
    worker.postMessage({ id: job.id, text: job.text, filePreview: job.filePreview })
  } catch { failWorker() }
}

function requestParse(text: string, filePreview: boolean, signal: AbortSignal): Promise<Root | undefined> {
  return new Promise(resolve => {
    const id = ++sequence
    const finish = (tree: Root | undefined) => { signal.removeEventListener('abort', abort); jobs.delete(id); resolve(tree) }
    const abort = () => finish(undefined)
    signal.addEventListener('abort', abort, { once: true })
    jobs.set(id, { id, text, filePreview, finish })
    dispatch()
  })
}

if (import.meta.hot) import.meta.hot.dispose(() => { worker?.terminate(); for (const job of jobs.values()) job.finish(undefined) })

/** Scheduling threshold, never a content limit. Superseded queued work is removed. */
export function useMarkdownParse(text: string, filePreview: boolean, streaming: boolean) {
  const offload = text.length >= (streaming ? 4096 : 64 * 1024) && typeof Worker !== 'undefined'
  const [parsed, setParsed] = useState<{ text: string; filePreview: boolean; tree?: Root }>()
  useEffect(() => {
    if (!offload) return
    const abort = new AbortController()
    void requestParse(text, filePreview, abort.signal).then(tree => {
      if (!abort.signal.aborted) startTransition(() => setParsed({ text, filePreview, tree }))
    })
    return () => abort.abort()
  }, [text, filePreview, offload])
  const ready = parsed?.text === text && parsed.filePreview === filePreview
  return { pending: offload && !ready, tree: ready ? parsed.tree : undefined }
}
