// SPDX-License-Identifier: MPL-2.0
import { serializeJson, type HarnessTool, type HarnessToolExecutionContext, type HarnessToolResult, type JsonObject } from '@hongbaoshu/harness-core'
import { RegexRuleBlockedError, regexToolExecution } from '../regex/session-regex-runtime'
import { parseTextPatch } from '../../tools/workspace-files/text-patch'

function persistPatchAddedLines(patch: string, filePath: string): string {
  const activeRegex = regexToolExecution.getStore()
  if (!activeRegex || !patch) return patch
  const lines = patch.split('\n')
  const out: string[] = []
  let addedRun: string[] = []
  const flushAdded = () => {
    if (!addedRun.length) return
    const persisted = activeRegex.persist(addedRun.join('\n'), filePath)
    for (const line of persisted.split('\n')) out.push(`+${line}`)
    addedRun = []
  }
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      addedRun.push(line.slice(1))
    } else {
      flushAdded()
      out.push(line)
    }
  }
  flushAdded()
  return out.join('\n')
}

/** Composition of admitted file tools; all reads and mutations keep their owners. */
export function createHbsFileEditingTools(leaves: readonly (Pick<HarnessTool, 'name'> & Partial<Pick<HarnessTool, 'execute'>>)[]): readonly HarnessTool[] {
  const names = new Set(leaves.map(tool => tool.name))
  if (!names.has('read') || !names.has('edit')) return []
  const editLeaf = leaves.find((tool): tool is HarnessTool => tool.name === 'edit' && typeof tool.execute === 'function')
  async function run(context: HarnessToolExecutionContext, operations: { name: string; args: JsonObject }[]): Promise<HarnessToolResult> {
    if (!context.invokeTool) throw new Error('File composition requires the shared tool execution port')
    for (const operation of operations) if (!names.has(operation.name)) throw new Error(`Required file tool is unavailable: ${operation.name}`)
    const receipts: JsonObject[] = []
    for (const [index, operation] of operations.entries()) {
      let result: Readonly<HarnessToolResult>
      const childId = `${context.callId}_file_${index}`
      try {
        result = operation.name === 'edit' && 'patch' in operation.args && editLeaf
          ? await editLeaf.execute({ ...context, parentCallId: context.callId, callId: childId, arguments: operation.args })
          : await context.invokeTool({ id: childId, name: operation.name,
              arguments: operation.args, argumentsJson: serializeJson(operation.args) }, context.signal)
      } catch (error) {
        return { status: 'indeterminate', retryable: false, content: [{ type: 'text', text: JSON.stringify({ operations: receipts,
          uncertainOperation: operation, message: `Execution ended without a receipt. Inspect the target before retrying. ${String(error)}` }) }] }
      }
      receipts.push({ tool: operation.name, path: operation.args.path ?? operation.args.paths ?? operation.args.items ?? null, status: result.status })
      if (result.status !== 'completed') return { status: result.status, retryable: false, content: [
        { type: 'text', text: JSON.stringify({ operations: receipts, message: 'Stopped at this operation. Earlier completed changes remain; inspect receipts before retrying.' }) }, ...result.content] }
    }
    return { status: 'completed', content: [{ type: 'text', text: JSON.stringify({ operations: receipts }) }] }
  }
  return [{
    name: 'apply_patch', executionKind: 'orchestration',
    description: 'Apply a *** Begin Patch / *** End Patch envelope (Add File, Delete File, Update File + optional Move to). Use space/-/+ lines in @@ hunks. The first @@ is optional. A hunk containing only + lines and no anchor appends to the file. Syntax is validated upfront. Files commit in order and Add File never overwrites.',
    inputSchema: { type: 'object', properties: { patch: { type: 'string' } }, required: ['patch'], additionalProperties: false },
    async execute(context) {
      try {
        const operations: { name: string; args: JsonObject }[] = []
        let pendingDeletes: string[] = []
        const flushDeletes = () => {
          if (!pendingDeletes.length) return
          operations.push({ name: 'trash_files', args: { paths: pendingDeletes } })
          pendingDeletes = []
        }
        for (const file of parseTextPatch(context.arguments.patch)) {
          if (file.kind === 'delete') {
            pendingDeletes.push(file.path)
            continue
          }
          flushDeletes()
          if (file.kind === 'add') operations.push({ name: 'write', args: { path: file.path, content: file.content, create_only: true } })
          else {
            if (file.patch) operations.push({ name: 'edit', args: { path: file.path, patch: persistPatchAddedLines(file.patch, file.path) } })
            if (file.destination) operations.push({ name: 'move', args: { items: [{ path: file.path, destination_path: file.destination }] } })
          }
        }
        flushDeletes()
        return await run(context, operations)
      } catch (error) {
        if (error instanceof RegexRuleBlockedError) {
          return { status: 'failed', content: [{ type: 'text', text: error.message }], retryable: true }
        }
        return { status: 'failed', content: [{ type: 'text', text: String(error) }], retryable: false }
      }
    },
  }]
}
