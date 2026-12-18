// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import type { CredentialImportSource } from '@shared/contracts/credentialImport'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { BrowserCredentialSource, type BrowserCredentialContext } from '../browser/browser-credential-source'
import { withCheckedHostReadableFile } from '../sandbox/filesystem/host-authorized-file-read'
import { issueMainToolReadExecutionContext, resolvePathWithinToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'

export interface CredentialSourceReadContext extends BrowserCredentialContext {
  executionContext?: Readonly<ToolExecutionContext>
  assertLocalRead: (canonicalPath: string) => void
}

export async function readCredentialSource(source: CredentialImportSource, context: CredentialSourceReadContext): Promise<string> {
  context.assertCurrent(); context.signal?.throwIfAborted()
  const browser = new BrowserCredentialSource()
  if (source.kind === 'browser_field') return browser.read(source, context)
  const filename = source.kind === 'file' ? source.path : browser.download(source.downloadId, context)
  if (!context.executionContext || context.executionContext.sessionId !== context.sessionId) throw new Error('credential_file_authority_unavailable')
  const readContext = issueMainToolReadExecutionContext(context.executionContext, canonicalPath => {
    context.assertCurrent(); context.signal?.throwIfAborted(); context.assertLocalRead(canonicalPath)
  })
  const target = resolvePathWithinToolExecutionContext(readContext, filename, 'read')
  return withCheckedHostReadableFile({ context: readContext, target, read: ({ descriptor }) => fs.readFileSync(descriptor, 'utf8') })
}
