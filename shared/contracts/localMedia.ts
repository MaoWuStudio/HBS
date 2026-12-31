// SPDX-License-Identifier: MPL-2.0
import { isJsonObject } from '../providers/providerContinuationJson'

type Slots = Record<string, [node: string, input: string]>

/** Only the user-saved model supplies the graph. File values come from host-approved uploads. */
export interface ComfyWorkflow {
  protocol: 'comfyui'
  version: string
  graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>
  bindings: Slots
  files?: Slots
  output: { node: string; field?: string; index?: number }
}

export type LocalMediaOperation = ComfyWorkflow | { protocol: 'vllm-videos'; mode: 'sync' | 'async' }

/** Missing LoadImage inputs must not silently reuse filenames from the exported graph. */
export function matchesComfyFiles(workflow: ComfyWorkflow, names: readonly string[]) {
  const slots = Object.keys(workflow.files ?? {})
  return slots.length === names.length && slots.every(slot => names.includes(slot))
}

function validFileSlots(kind: string, files: Record<string, unknown>) {
  const keys = Object.keys(files)
  if (kind === 'model3d') return keys.every(key => key === 'sourceImage')
  if (kind !== 'video' && kind !== 'image-edit') return !keys.length
  const roles = kind === 'video' ? ['firstFrame', 'lastFrame'] : ['mask', 'markup']
  const references = keys.filter(key => !roles.includes(key))
  return (kind !== 'image-edit' || references.length > 0 && !(Object.hasOwn(files, 'mask') && Object.hasOwn(files, 'markup')))
    && references.every((_, index) => Object.hasOwn(files, 'reference' + index))
}

function invalid(): never { throw new Error('local_model_options_invalid') }
function name(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\0\r\n]/u.test(value)
}

export function readLocalMediaOperation(value: unknown, kind: string): LocalMediaOperation {
  if (!isJsonObject(value)) return invalid()
  if (value.protocol === 'vllm-videos' && kind === 'video' && Object.keys(value).length === 2
    && (value.mode === 'sync' || value.mode === 'async')) {
    return { protocol: 'vllm-videos', mode: value.mode }
  }
  const { protocol, version, graph, bindings, files, output, ...rest } = value
  if (protocol !== 'comfyui' || !['image', 'image-edit', 'video', 'audio', 'model3d'].includes(kind) || Object.keys(rest).length
    || !name(version) || !isJsonObject(graph) || !isJsonObject(bindings) || !isJsonObject(output)
    || files !== undefined && !isJsonObject(files) || !validFileSlots(kind, files ?? {})) return invalid()
  const nodes = Object.fromEntries(Object.entries(graph).map(([id, node]) => {
    if (!name(id) || !isJsonObject(node) || !name(node.class_type) || !isJsonObject(node.inputs)) return invalid()
    // Retain extension fields and node metadata exactly as exported.
    return [id, { ...node, class_type: node.class_type, inputs: node.inputs }]
  }))
  const { node, field, index, ...other } = output
  if (!name(node) || !Object.hasOwn(nodes, node) || Object.keys(other).length
    || field !== undefined && !name(field)
    || index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
    || !Object.hasOwn(bindings, 'prompt') && !(kind === 'model3d' && files && Object.hasOwn(files, 'sourceImage'))) return invalid()
  const slots = new Set<string>()
  const readSlots = (fields: Record<string, unknown>, file: boolean): Slots => {
    return Object.fromEntries(Object.entries(fields).map(([key, slot]): [string, [string, string]] => {
      if (!name(key) || !Array.isArray(slot) || slot.length !== 2 || file && Object.hasOwn(bindings, key)) return invalid()
      const [id, input] = slot
      if (!name(id) || !name(input) || !Object.hasOwn(nodes, id) || !Object.hasOwn(nodes[id]!.inputs, input)
        || slots.has(JSON.stringify(slot))) return invalid()
      const original = nodes[id]!.inputs[input]
      if (file ? typeof original !== 'string' : original !== null && typeof original === 'object') return invalid()
      slots.add(JSON.stringify(slot))
      return [key, [id, input]]
    }))
  }
  return { protocol, version, graph: nodes, bindings: readSlots(bindings, false), ...(files && { files: readSlots(files, true) }),
    output: { node, ...(field !== undefined && { field }), ...(index !== undefined && { index }) } }
}
