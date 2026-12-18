// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  buildConversationExportMarkdown,
  buildConversationExportPlainText,
  createConversationExportMarkdownFormatter,
  createConversationExportPlainTextFormatter,
  getUtf8ByteLength,
} from '../conversations/conversationExport'
import { createTranslator } from '../i18n/core'
import { createRuntimeRecoveryPolicy } from '../runtime/recoveryPolicy'
import { collectChatDeliveredArtifacts, readChatArtifactDeliveryResult, type ChatArtifactDeliveryResult } from './chatArtifactDelivery'
import { readChatAttachmentSource } from './chatAttachmentSource'
import {
  createChatGoalCreateParameters,
  parseChatGoalModelControl,
  parseChatGoalModelCreate,
  parseChatGoalModelUpdate,
} from './chatGoalTools'
import { readChatReferenceSource } from './chatReferenceSource'
import {
  parseRendererChatResponseEvent,
  type RendererChatErrorEvent,
} from './chatTurnCommand'
import { parseChatTurnControlRequest } from './chatTurnControl'
import {
  collectChatDeliveredUiArtifacts,
  GEN_UI_MAX_MODEL_SUMMARY_BYTES,
  GEN_UI_MAX_UI_STATE_BYTES,
  normalizeGenUiRelativePath,
  parseGenUiFrameMessage,
  PUBLISH_UI_TOOL_NAME,
  readChatUiArtifactDeliveryResult,
  UI_ARTIFACT_DELIVERY_RESULT_TYPE,
} from './chatUiArtifactDelivery'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from './chatUserTurnDraft'
import {
  CONVERSATION_CONTEXT_VERSION,
  isConversationContextMetadata,
  resolveConversationInteractionKind,
} from './conversationContext'
import { applySmartPunctuationInput } from './smartPunctuation'
import {
  parseConfigAckPayload,
  parseProtocolMessageEnvelope,
  type ChatMessage,
} from './workbenchMessageProtocol'

describe('explicit Chat artifact delivery projection', () => {
  const delivery: ChatArtifactDeliveryResult = {
    type: 'hbs.artifact_delivery',
    schemaVersion: 1,
    artifact: { id: 'artifact-1', kind: 'md', path: 'F:\\original-workspace\\report.md', workspacePath: 'F:\\original-workspace', name: 'Report', byteLength: 25, previewText: '# Report' },
  }
  const native = { ok: true, toolName: 'deliver_artifact', data: delivery }
  const projected = { ok: true, status: 'success', capabilityName: 'deliver_artifact', data: native }

  it.each([delivery, native, projected, JSON.stringify(projected), { status: 'completed', content: [{ type: 'text', text: JSON.stringify(projected) }] }])('reads the known durable/native/live tool result shape', (value) => {
    expect(readChatArtifactDeliveryResult(value)).toEqual(delivery)
  })

  it.each(['video', 'audio'])('preserves all %s markers and rejects invalid media metadata', kind => {
    const artifact = { ...delivery.artifact, kind, durationSec: 0, markers: [{ timeSec: 0, label: 'Intro' }], mimeType: kind + '/mp4' }
    expect(readChatArtifactDeliveryResult({ ...delivery, artifact })?.artifact).toEqual(artifact)
    for (const invalid of [{ durationSec: NaN }, { markers: [{ timeSec: -1, label: 'x' }] }, { markers: [{ timeSec: 0, label: ' ' }] }, { posterPath: '../cover.png' }]) {
      expect(readChatArtifactDeliveryResult({ ...delivery, artifact: { ...artifact, ...invalid } })).toBeNull()
    }
  })

  it('collects only completed delivery calls and deduplicates the same Host artifact revision', () => {
    expect(collectChatDeliveredArtifacts([
      { name: 'file_write', status: 'completed', result: JSON.stringify(delivery) },
      { name: 'deliver_artifact', status: 'failed', result: JSON.stringify(delivery) },
      { name: 'deliver_artifact', status: 'completed', result: JSON.stringify(projected) },
      { name: 'deliver_artifact', status: 'completed', result: JSON.stringify(delivery) },
      {
        name: 'generate_image',
        status: 'completed',
        result: JSON.stringify({
          ok: true,
          status: 'success',
          capabilityName: 'generate_image',
          data: {
            ok: true,
            toolName: 'generate_image',
            data: {
              type: 'hbs.artifact_delivery',
              schemaVersion: 1,
              artifact: { id: 'artifact-img-1', kind: 'image', path: 'F:\\original-workspace\\out.png', name: 'out.png' },
              provider: 'google',
              model: 'gemini-nano-banana-2.1',
            },
          },
        }),
      },
    ])).toEqual([
      delivery.artifact,
      { id: 'artifact-img-1', kind: 'image', path: 'F:\\original-workspace\\out.png', name: 'out.png' },
    ])
  })

  it('rejects relative targets, unsupported versions, and prose containing an apparent delivery', () => {
    expect(readChatArtifactDeliveryResult({ ...delivery, artifact: { ...delivery.artifact, path: 'report.md' } })).toBeNull()
    expect(readChatArtifactDeliveryResult({ ...delivery, schemaVersion: 2 })).toBeNull()
    expect(readChatArtifactDeliveryResult(`I created this: ${JSON.stringify(delivery)}`)).toBeNull()
    expect(readChatArtifactDeliveryResult({ ...delivery, artifact: { ...delivery.artifact, kind: 'web', path: 'javascript:alert(1)' } })).toBeNull()
  })
})

describe('Chat attachment navigation source', () => {
  it('round trips a typed 3D bookmark without URLs and rejects mixed/invalid locations', () => {
    const scene = {
      revision: 'a'.repeat(64),
      bundleRevision: 'b'.repeat(64),
      node: 3,
      clip: 0,
      time: 0.4,
      region: { x: 0, y: 0, width: 1, height: 1 },
      eye: [1, 2, 3],
      target: [0, 0, 0],
      view: 'quad',
      zoom: 1.2,
      wire: true,
    }
    const source = { workspacePath: 'F:/root', relativePath: 'demo.glb', scene }
    expect(readChatAttachmentSource({ ...source, scene: { ...scene, previewUrl: 'blob:fake' } })).toEqual(source)
    for (const invalid of [{ time: -1 }, { view: 'bad' }, { node: 1.2 }, { eye: [NaN, 0, 0] }, { target: scene.eye }, { zoom: 0 }]) {
      expect(readChatAttachmentSource({ ...source, scene: { ...scene, ...invalid } })).toBeNull()
    }
    expect(readChatAttachmentSource({ ...source, startLine: 1 })).toBeNull()
  })

  it('round trips normalized frame marks and rejects malformed regions', () => {
    const region = { x: 0.15, y: 0.24, width: 0.8, height: 0.6 }
    const source = { workspacePath: 'F:/root', relativePath: 'movie.mp4' }
    const media = { kind: 'video', startSec: 2.5, artifactId: 'a', revision: 'rev', region }
    expect(readChatAttachmentSource({ ...source, media })?.media).toEqual(media)
    for (const invalid of [{ ...region, width: 0.9 }, { ...region, y: -0.3 }, { ...region, height: 0 }, { ...region, x: NaN }, null]) {
      expect(readChatAttachmentSource({ ...source, media: { ...media, region: invalid } })).toBeNull()
    }
    expect(readChatAttachmentSource({ ...source, media: { ...media, kind: 'audio' } })).toBeNull()
  })

  it('copies a source description without requiring its old workspace to remain registered', () => {
    const original = { workspacePath: 'F:\\original-project', relativePath: 'screens/report.png' }
    const source = readChatAttachmentSource(original)
    expect(source).toEqual(original)
    original.relativePath = 'changed.png'
    expect(source?.relativePath).toBe('screens/report.png')
  })

  it('preserves navigation line ranges and normalizes omitted optional endpoints', () => {
    const source = { workspacePath: 'F:\\project', relativePath: 'src/file.ts', startLine: 42, endLine: 58 }
    expect(readChatAttachmentSource(source)).toEqual(source)
    expect(readChatAttachmentSource({ ...source, endLine: undefined })).toEqual({ workspacePath: source.workspacePath, relativePath: source.relativePath, startLine: 42 })
    expect(readChatAttachmentSource({ ...source, document: undefined })).toEqual(source)
    expect(readChatAttachmentSource({ ...source, endLine: 1 })).toBeNull()
    expect(readChatAttachmentSource({ ...source, startLine: undefined })).toBeNull()
  })

  it('strips unknown or authority-like fields while rejecting malformed source data', () => {
    expect(readChatAttachmentSource({ workspacePath: 'F:\\project', relativePath: 'file.txt', writable: true })).toEqual({
      workspacePath: 'F:\\project',
      relativePath: 'file.txt',
    })
    for (const source of [
      null,
      { workspacePath: 'relative-root', relativePath: 'file.txt' },
      { workspacePath: 'F:\\project', relativePath: '' },
      { workspacePath: 'F:\\project', relativePath: 'file.txt\0' },
    ]) {
      expect(readChatAttachmentSource(source)).toBeNull()
    }
  })
})

describe('model Goal reports', () => {
  it('keeps evidence and accepts progress, waiting and achievement', () => {
    for (const status of ['progress', 'waiting', 'achieved']) {
      expect(parseChatGoalModelUpdate({ status, summary: 'Tests passed; result is saved.' })).toEqual({ status, summary: 'Tests passed; result is saved.' })
    }
  })

  it('keeps reports distinct from human controls and rejects budgets or other-session scope', () => {
    for (const status of ['create', 'running', 'resume', 'paused', 'ended']) expect(parseChatGoalModelUpdate({ status, summary: 'try' })).toBeNull()
    for (const extra of [{ tokenBudget: 1000 }, { sessionId: 'another' }, { resume: true }]) {
      expect(parseChatGoalModelUpdate({ status: 'progress', summary: 'try', ...extra })).toBeNull()
    }
    expect(parseChatGoalModelUpdate({ status: 'achieved', summary: ' ' })).toBeNull()
  })

  it('creates an objective grounded in an explicit human goal request without budget fields', () => {
    expect(parseChatGoalModelCreate({ objective: '  完成三个阶段  ', completionCriteria: '验证产物' }))
      .toEqual({ objective: '完成三个阶段', completionCriteria: '验证产物' })
    for (const value of [{ objective: ' ' }, { objective: 'task', tokenBudget: 1 }, { objective: 'task', maxGoalRounds: 3 }, { objective: 'task', sessionId: 'other' }]) {
      expect(parseChatGoalModelCreate(value)).toBeNull()
    }
    expect(Object.keys(createChatGoalCreateParameters().properties)).toEqual(['objective', 'completionCriteria'])
  })

  it('requires the exact goal intent revision and action-specific edits', () => {
    for (const status of ['pause', 'resume', 'end'] as const) {
      expect(parseChatGoalModelControl({ status, goalId: 'g', intentRevision: 0 })).toEqual({ status, goalId: 'g', intentRevision: 0 })
      expect(parseChatGoalModelControl({ status, goalId: 'g', intentRevision: 0, objective: 'unused replacement', summary: null }))
        .toEqual({ status, goalId: 'g', intentRevision: 0 })
    }
    expect(parseChatGoalModelControl({ status: 'edit', goalId: 'g', intentRevision: 2, objective: ' amended ' }))
      .toEqual({ status: 'edit', goalId: 'g', intentRevision: 2, objective: 'amended' })
    for (const value of [{ status: 'resume', goalId: 'g' }, { status: 'pause', goalId: 'g', intentRevision: -1 }, { status: 'edit', goalId: 'g', intentRevision: 0 }]) {
      expect(parseChatGoalModelControl(value)).toBeNull()
    }
  })

  it('accepts nullable or empty unused fields without changing the selected operation', () => {
    expect(parseChatGoalModelCreate({ objective: 'task', completionCriteria: null })).toEqual({ objective: 'task' })
    expect(parseChatGoalModelUpdate({ status: 'progress', summary: 'verified', goalId: '', intentRevision: null, objective: null, completionCriteria: '' }))
      .toEqual({ status: 'progress', summary: 'verified' })
    expect(parseChatGoalModelControl({ status: 'edit', goalId: 'g', intentRevision: 0, objective: 'updated', completionCriteria: '', summary: '' }))
      .toEqual({ status: 'edit', goalId: 'g', intentRevision: 0, objective: 'updated' })
    expect(parseChatGoalModelControl({ status: 'edit', goalId: 'g', intentRevision: 0, objective: '', completionCriteria: null })).toBeNull()
    expect(parseChatGoalModelControl({ status: 'resume', goalId: '', intentRevision: null })).toBeNull()
    expect(parseChatGoalModelUpdate({ status: 'achieved', summary: null })).toBeNull()
  })
})

describe('chat reference source provenance', () => {
  it('keeps legacy file references and usable web query/fragment provenance', () => {
    const file = { workspacePath: 'F:\\project', relativePath: 'src/view.tsx', startLine: 2, endLine: 4 }
    expect(readChatReferenceSource(file)).toEqual(file)
    const web = { kind: 'web', url: 'https://example.com/page?id=17#details', title: 'Details', capturedAt: 5, selector: 'main > h1', rect: { x: -5, y: 20, width: 120, height: 40 } }
    expect(readChatReferenceSource(web)).toEqual(web)
    expect(readChatReferenceSource({ ...web, url: 'https://example.com/page?access_token=private#details' })).toMatchObject({ url: 'https://example.com/page?[redacted]#details' })
  })

  it('preserves local document provenance, strips unknown fields, and rejects executable schemes or accessors', () => {
    expect(readChatReferenceSource({ kind: 'web', url: 'file:///C:/selected%20file.html' })).toEqual({ kind: 'web', url: 'file:///C:/selected%20file.html' })
    expect(readChatReferenceSource({ kind: 'web', url: 'javascript:alert(1)' })).toBeNull()
    expect(readChatReferenceSource({ kind: 'web', url: 'https://example.com/', futureTarget: true })).toEqual({ kind: 'web', url: 'https://example.com/' })
    expect(readChatReferenceSource({ kind: 'web', get url() { throw new Error('must not execute') } })).toBeNull()
    expect(readChatReferenceSource({ kind: 'web', url: 'https://example.com/', rect: { x: 0, y: 0, width: -1, height: 5 } })).toBeNull()
  })

  it('round-trips stable Documents provenance without retaining a mutable or authority-bearing object', () => {
    const source = {
      workspacePath: 'F:\\project',
      relativePath: 'old-title.md',
      document: { workspaceId: 'workspace-a', documentId: 'document-a', referenceId: 'frozen-reference-a' },
    }
    const decoded = readChatReferenceSource(source)
    expect(decoded).toEqual(source)
    source.document.documentId = 'document-b'
    expect(decoded).toMatchObject({ document: { documentId: 'document-a' } })
    expect(readChatReferenceSource({ ...source, document: { ...source.document, writable: true } })).toEqual(source)
    expect(readChatReferenceSource({ ...source, document: { workspaceId: 'workspace-a', documentId: 'document-a' } })).toBeNull()
    expect(readChatReferenceSource({
      ...source,
      document: {
        workspaceId: 'workspace-a',
        referenceId: 'frozen-reference-a',
        get documentId() { throw new Error('must not execute') },
      },
    })).toBeNull()
  })
})

describe('chat turn command contract', () => {
  it('admits a structured-clone response while treating explicit undefined as absent', () => {
    const raw = {
      type: 'response',
      content: 'turn left',
      thinking: undefined,
      isComplete: true,
      sessionId: 'session-1',
      backendType: 'native_agent',
      model: undefined,
      modelLabel: undefined,
      providerLabel: undefined,
      messageId: 'assistant-1',
      continuationMessageId: undefined,
      finishReason: 'stop',
      agent: undefined,
      timestamp: undefined,
    }

    expect(parseRendererChatResponseEvent(raw)).toEqual({
      type: 'response',
      content: 'turn left',
      isComplete: true,
      sessionId: 'session-1',
      backendType: 'native_agent',
      messageId: 'assistant-1',
      finishReason: 'stop',
    })
  })

  it('preserves error correlation, recovery, and model capability fields', () => {
    const recoveryPolicy = createRuntimeRecoveryPolicy({
      code: 'provider_error',
      kind: 'provider_error',
      scope: 'model',
      action: 'retry',
      title: 'Provider error',
      summary: 'Retry the request.',
      modelInstruction: 'Retry after checking provider availability.',
    })
    const event = {
      type: 'error',
      code: 'provider_error',
      message: 'Provider failed.',
      sessionId: 'session-1',
      requestId: 'request-1',
      userMessageId: 'user-1',
      messageId: 'assistant-1',
      backendType: 'native_agent',
      timestamp: 123,
      recoveryPolicy,
      modelCapability: {
        provider: 'openai',
        model: 'gpt-test',
        endpointFingerprint: 'ep_0123456789abcdef',
        protocolProfile: 'responses',
        protocolVersion: 'v1',
        transportAvailability: 'available',
        structuredToolsAvailability: 'unavailable',
        evidence: 'tools_rejected',
      },
    } satisfies RendererChatErrorEvent

    expect(parseRendererChatResponseEvent(JSON.parse(JSON.stringify(event)))).toEqual(event)
  })

  it('rejects malformed required fields and drops untyped Main-only metadata', () => {
    expect(parseRendererChatResponseEvent({
      type: 'response',
      content: 'ok',
      isComplete: 'yes',
      sessionId: 'session-1',
    })).toBeNull()

    expect(parseRendererChatResponseEvent({
      type: 'response',
      content: 'ok',
      isComplete: true,
      sessionId: 'session-1',
      continuation_decision: { reason: 'provider_error' },
    })).toEqual({
      type: 'response',
      content: 'ok',
      isComplete: true,
      sessionId: 'session-1',
    })
  })
})

describe('turn control IPC envelopes', () => {
  it('requires an explicit Goal source and rejects retired budget actions', () => {
    const create = { type: 'goal_create', sessionId: 'main', goalId: 'goal', sourceMessageId: 'user' }
    expect(parseChatTurnControlRequest(create)).toEqual(create)
    expect(parseChatTurnControlRequest({ ...create, tokenBudget: 0 })).toEqual(create)
    expect(parseChatTurnControlRequest({ ...create, send: {} })).toBeNull()
    const budget = { type: 'goal_action', sessionId: 'main', goalId: 'goal', action: 'budget', tokenBudget: null }
    expect(parseChatTurnControlRequest(budget)).toBeNull()
    expect(parseChatTurnControlRequest({ ...budget, tokenBudget: undefined })).toBeNull()
    expect(parseChatTurnControlRequest({ ...budget, action: 'resume' })).toEqual({
      type: 'goal_action',
      sessionId: 'main',
      goalId: 'goal',
      action: 'resume',
    })
    expect(parseChatTurnControlRequest({ ...create, goalWork: { workId: 'forged' } })).toEqual(create)
  })

  it('keeps a new user intent and validates session/revision identities', () => {
    const send = { sessionId: 'main', requestId: 'q1', userTurn: { version: 1, messageId: 'u1', displayContent: 'later' } }
    expect(parseChatTurnControlRequest({ type: 'enqueue', sessionId: 'main', mode: 'queue', send })).toMatchObject({ send })
    expect(parseChatTurnControlRequest({ type: 'enqueue', sessionId: 'side', mode: 'queue', send })).toBeNull()
    for (const expectedRevision of [-1, 0.5, NaN, '1']) {
      expect(parseChatTurnControlRequest({ type: 'cancel', sessionId: 'main', itemId: 'q1', expectedRevision })).toBeNull()
    }
    expect(parseChatTurnControlRequest({ type: 'resume', sessionId: 'main', expectedRevision: 3 })).not.toBeNull()
  })

  it('strips extra authority fields while rejecting forged actions and accessor payloads', () => {
    expect(parseChatTurnControlRequest({ type: 'read', sessionId: 'main', grant: true })).toEqual({ type: 'read', sessionId: 'main' })
    expect(parseChatTurnControlRequest({ type: 'accepted', sessionId: 'main', itemId: 'q1', expectedRevision: 0 })).toBeNull()
    expect(parseChatTurnControlRequest({ get type() { throw new Error('must not invoke') } })).toBeNull()
    expect(parseChatTurnControlRequest({ type: 'preferences', defaultMode: 'interrupt' })).toBeNull()
  })
})

describe('chatUiArtifactDelivery', () => {
  const VALID_DIGEST = 'a'.repeat(64)

  it('normalizes relative bundle paths and rejects traversal, reserved kit paths, or absolute paths', () => {
    expect(normalizeGenUiRelativePath('index.html')).toBe('index.html')
    expect(normalizeGenUiRelativePath('./assets\\chart.js')).toBe('assets/chart.js')
    expect(normalizeGenUiRelativePath('../escape.html')).toBeNull()
    expect(normalizeGenUiRelativePath('/abs/index.html')).toBeNull()
    expect(normalizeGenUiRelativePath('C:\\temp\\index.html')).toBeNull()
    expect(normalizeGenUiRelativePath('__hbs_kit__/ui-kit.js')).toBeNull()
  })

  it('parses settled publish_ui tool results across live and Harness Core wrapped shapes while rejecting untrusted strings', () => {
    const receipt = {
      type: UI_ARTIFACT_DELIVERY_RESULT_TYPE,
      schemaVersion: 1 as const,
      artifactId: 'ui-compound-sim',
      revision: 2,
      bundleDigest: VALID_DIGEST,
      entry: 'index.html',
      title: '复利推演模拟器',
      summaryText: '年化 6%、定投 20 年预计总额 92.4 万。',
      preferredLayout: 'inline' as const,
    }
    const coreWrapped = {
      status: 'completed',
      content: [{ type: 'text', text: JSON.stringify(receipt) }],
    }
    expect(readChatUiArtifactDeliveryResult(receipt)).toEqual(receipt)
    expect(readChatUiArtifactDeliveryResult(coreWrapped)).toEqual(receipt)
    expect(readChatUiArtifactDeliveryResult('::visualize{path="index.html"}')).toBeNull()
    expect(readChatUiArtifactDeliveryResult({ ...receipt, bundleDigest: 'short' })).toBeNull()

    expect(
      collectChatDeliveredUiArtifacts([
        { name: PUBLISH_UI_TOOL_NAME, status: 'failed', result: JSON.stringify(receipt) },
        { name: PUBLISH_UI_TOOL_NAME, status: 'completed', result: JSON.stringify(coreWrapped) },
        { name: 'file_read', status: 'completed', result: JSON.stringify(receipt) },
      ]),
    ).toEqual([
      {
        artifactId: 'ui-compound-sim',
        revision: 2,
        bundleDigest: VALID_DIGEST,
        entry: 'index.html',
        title: '复利推演模拟器',
        summaryText: '年化 6%、定投 20 年预计总额 92.4 万。',
        preferredLayout: 'inline',
      },
    ])
  })

  it('enforces the 4-message narrow frame protocol and byte limits on uiState and modelSummary', () => {
    expect(parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'ui:ready' })).toEqual({ type: 'ui:ready' })
    expect(parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'ui:resize', height: 412.6 })).toEqual({
      type: 'ui:resize',
      height: 413,
    })
    expect(
      parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'ui:resize', height: 1480.2, width: 1240.4 }),
    ).toEqual({
      type: 'ui:resize',
      height: 1480,
      width: 1240,
    })
    expect(
      parseGenUiFrameMessage({
        channel: 'hbs:gen-ui',
        type: 'ui:set-state',
        uiState: { rate: 6.5, years: 20 },
        modelSummary: '当前参数：年化 6.5%，期限 20 年',
      }),
    ).toEqual({
      type: 'ui:set-state',
      uiState: { rate: 6.5, years: 20 },
      modelSummary: '当前参数：年化 6.5%，期限 20 年',
    })
    expect(
      parseGenUiFrameMessage({
        channel: 'hbs:gen-ui',
        type: 'ui:set-state',
        uiState: { huge: 'x'.repeat(GEN_UI_MAX_UI_STATE_BYTES + 10) },
      }),
    ).toBeNull()
    expect(
      parseGenUiFrameMessage({
        channel: 'hbs:gen-ui',
        type: 'ui:set-state',
        modelSummary: 'y'.repeat(GEN_UI_MAX_MODEL_SUMMARY_BYTES + 10),
      }),
    ).toBeNull()
    expect(
      parseGenUiFrameMessage({
        channel: 'hbs:gen-ui',
        type: 'ui:draft-action',
        mode: 'fill_prompt',
        summaryText: '利率 5.2%，月供 4320 元',
        promptText: '按这组参数对比等额本息与等额本金前 5 年总利息差异',
      }),
    ).toEqual({
      type: 'ui:draft-action',
      mode: 'fill_prompt',
      summaryText: '利率 5.2%，月供 4320 元',
      promptText: '按这组参数对比等额本息与等额本金前 5 年总利息差异',
    })
    expect(parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'tools/call' })).toBeNull()
    expect(parseGenUiFrameMessage({ channel: 'other', type: 'ui:ready' })).toBeNull()
  })
})

describe('conversation context contract', () => {
  it('prefers an explicit interaction kind', () => {
    expect(resolveConversationInteractionKind({
      channel: 'document.selection',
      interactionKind: 'general',
      lifecycle: { kind: 'ephemeral' },
    })).toBe('general')
  })

  it('classifies ephemeral and selection conversations as local temporary', () => {
    expect(resolveConversationInteractionKind({ lifecycle: { kind: 'ephemeral' } })).toBe('local-temporary')
    expect(resolveConversationInteractionKind({ channel: 'document.selection' })).toBe('local-temporary')
    expect(resolveConversationInteractionKind({ channel: 'plan.selection' })).toBe('local-temporary')
  })

  it('uses general for ordinary conversations', () => {
    expect(resolveConversationInteractionKind({ channel: 'general.chat' })).toBe('general')
  })

  it('accepts the persisted metadata envelope', () => {
    expect(isConversationContextMetadata({
      version: CONVERSATION_CONTEXT_VERSION,
      channel: 'general.chat',
      surface: 'surface-side-panel',
      interactionKind: 'general',
      lifecycle: { kind: 'session' },
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    })).toBe(true)
  })

  it.each([
    null,
    {},
    {
      version: 2,
      channel: 'general.chat',
      surface: 'full-chat',
      lifecycle: { kind: 'session' },
      createdAt: 'now',
      updatedAt: 'now',
    },
    {
      version: CONVERSATION_CONTEXT_VERSION,
      channel: 'unknown',
      surface: 'full-chat',
      lifecycle: { kind: 'session' },
      createdAt: 'now',
      updatedAt: 'now',
    },
    {
      version: CONVERSATION_CONTEXT_VERSION,
      channel: 'general.chat',
      surface: 'unknown',
      lifecycle: { kind: 'session' },
      createdAt: 'now',
      updatedAt: 'now',
    },
    {
      version: CONVERSATION_CONTEXT_VERSION,
      channel: 'general.chat',
      surface: 'full-chat',
      interactionKind: 'unknown',
      lifecycle: { kind: 'session' },
      createdAt: 'now',
      updatedAt: 'now',
    },
  ])('rejects invalid metadata: %j', (value) => {
    expect(isConversationContextMetadata(value)).toBe(false)
  })
})

describe('applySmartPunctuationInput', () => {
  function simulateTyping(sequence: string): string {
    let text = ''
    for (const char of sequence) {
      const next = text + char
      text = applySmartPunctuationInput(text, next, next.length).text
    }
    return text
  }

  it('formats quotes, em-dashes, ellipses, arrows, and math symbols while typing', () => {
    expect(simulateTyping('"hello" \'world\'')).toBe('“hello” ‘world’')
    expect(simulateTyping('wait... really--yes')).toBe('wait… really—yes')
    expect(simulateTyping('a -> b <- c => d')).toBe('a → b ← c ⇒ d')
    expect(simulateTyping('x != y, a >= b, c <= d, +-5')).toBe('x ≠ y, a ≥ b, c ≤ d, ±5')
  })

  it('restores Markdown horizontal rules (---) and strict JS operators (!==) on third keystroke', () => {
    expect(simulateTyping('---')).toBe('---')
    expect(simulateTyping('a !== b')).toBe('a !== b')
  })

  it('skips inline code spans, fenced code blocks, pastes, and deletions', () => {
    expect(simulateTyping('run `a -> b && x != y` now')).toBe('run `a -> b && x != y` now')
    expect(simulateTyping('```ts\nconst f = () => x != y\n```')).toBe('```ts\nconst f = () => x != y\n```')

    expect(applySmartPunctuationInput('', 'a -> b -- c...', 14)).toEqual({
      text: 'a -> b -- c...',
      cursor: 14,
    })

    expect(applySmartPunctuationInput('hello—', 'hello', 5)).toEqual({
      text: 'hello',
      cursor: 5,
    })
  })
})

describe('workbench message boundary parsers', () => {
  it('requires an owned and valid sampling phase without breaking older attempt boundaries', () => {
    const owner = { messageId: 'reply', sessionId: 'session' }
    const progress = { requestId: 'request', wire: 1, turnSequence: 2, attempt: 1, status: 'connected' }
    const message = { ...owner, type: 'attempt_progress', progress }
    expect(parseProtocolMessageEnvelope(message)).toEqual(message)
    expect(parseProtocolMessageEnvelope({ ...message, sessionId: '' })).toBeNull()
    for (const override of [{ status: 'pending' }, { requestId: '' }, { wire: 0 }, { attempt: 1.1 }, { turnSequence: 0 }]) {
      expect(parseProtocolMessageEnvelope({ ...message, progress: { ...progress, ...override } })).toBeNull()
    }
    expect(parseProtocolMessageEnvelope({ ...owner, type: 'attempt_started', modelTurn: 1, attempt: 1 })).not.toBeNull()
  })

  it('accepts a known protocol envelope and rejects malformed or unknown envelopes', () => {
    expect(parseProtocolMessageEnvelope({
      type: 'plan_update',
      sessionId: 'session-1',
      timestamp: 42,
    })).toEqual({
      type: 'plan_update',
      sessionId: 'session-1',
      timestamp: 42,
    })
    expect(parseProtocolMessageEnvelope({ type: 'future_unregistered_message' })).toBeNull()
    expect(parseProtocolMessageEnvelope({ type: 'plan_update', timestamp: Number.NaN })).toBeNull()
    expect(parseProtocolMessageEnvelope(null)).toBeNull()
  })

  it.each([
    ['an array', []],
    ['a non-string type', { type: 7 }],
    ['a non-string session id', { type: 'plan_update', sessionId: 7 }],
    ['an infinite timestamp', { type: 'plan_update', timestamp: Number.POSITIVE_INFINITY }],
  ])('rejects %s', (_label, payload) => {
    expect(parseProtocolMessageEnvelope(payload)).toBeNull()
  })

  it('projects only a valid configuration acknowledgement', () => {
    expect(parseConfigAckPayload({
      success: true,
      message: 'saved',
      modelCatalogInvalidated: false,
      ignoredInternalField: 'not projected',
    })).toEqual({
      success: true,
      message: 'saved',
      modelCatalogInvalidated: false,
    })
    expect(parseConfigAckPayload({ success: 'yes', message: 'saved' })).toBeNull()
    expect(parseConfigAckPayload({ success: true })).toBeNull()
    expect(parseConfigAckPayload({
      success: true,
      message: 'saved',
      modelCatalogInvalidated: 'false',
    })).toBeNull()
  })
})

describe('shared conversation export', () => {
  it('formats paged plain-text and Markdown history with the same content, coordinates, and activity count as one batch', () => {
    const messages: ChatMessage[] = [
      { id: 'user', role: 'user', content: 'A question\nSecond line', timestamp: 1 },
      {
        id: 'assistant',
        role: 'assistant',
        content: 'An answer\nConclusion',
        timestamp: 2,
        toolCalls: [
          { id: 'tool', name: 'read', arguments: {}, status: 'completed', result: 'Hidden raw tool output' },
        ],
      },
    ]
    const options = { t: createTranslator('en-US'), exportedAt: new Date(3) }
    const plainFormatter = createConversationExportPlainTextFormatter(options)
    const plainPages = [[messages[0]], [], [messages[1]]].map((page) => plainFormatter.formatPage(page))
    expect(plainFormatter.build(plainPages)).toEqual(buildConversationExportPlainText(messages, options))
    expect(plainFormatter.build(plainPages)).toMatchObject({ messageCount: 2, toolActivityCount: 1 })

    const markdownFormatter = createConversationExportMarkdownFormatter(options)
    const markdownPages = [[messages[0]], [], [messages[1]]].map((page) => markdownFormatter.formatPage(page))
    expect(markdownFormatter.build(markdownPages)).toEqual(buildConversationExportMarkdown(messages, options))
    expect(markdownFormatter.build(markdownPages)).toMatchObject({ messageCount: 2, toolActivityCount: 1 })
  })

  it.each(['', 'A visible user body.'])('includes references and annotations after the %j body without exposing private metadata', content => {
    const message: ChatMessage = {
      id: 'u',
      role: 'user',
      content,
      timestamp: 1,
      attachments: [{ type: 'file', name: 'evidence.txt', content: 'PRIVATE_ATTACHMENT_BYTES', preview: '', annotationIds: ['annotation-1'] }],
      meta: {
        rawTrace: 'PRIVATE_TRACE',
        rawToolPayload: 'PRIVATE_TOOL_PAYLOAD',
        [CHAT_USER_TURN_QUOTES_METADATA_KEY]: {
          schemaVersion: 1,
          quotes: [
            {
              text: 'SOURCE_NEEDLE 中文😀\n## A quoted heading\n```quoted```',
              scope: 'selection',
              sourceRole: 'assistant',
              sourceLabel: 'A document',
              source: { workspacePath: 'F:/private', relativePath: 'chapter.md', startLine: 2, endLine: 4 },
              annotation: { id: 'annotation-1', note: 'NOTE_NEEDLE\nSecond note line\nworkspacePath=F:/private' },
            },
            { text: 'WEB_NEEDLE', scope: 'message', sourceRole: 'system', source: { kind: 'web', url: 'https://example.test/article', title: 'Web title' } },
            { text: 'Local development source', scope: 'selection', sourceRole: 'user', source: { kind: 'web', url: 'https://example.test/file/F:/private/document.md' } },
          ],
        },
      },
    }
    const options = { t: createTranslator('zh-CN'), exportedAt: new Date(3) }
    const markdown = buildConversationExportMarkdown([message], options)
    const plain = buildConversationExportPlainText([message], options)
    for (const result of [markdown, plain]) {
      for (const visible of ['SOURCE_NEEDLE 中文😀', '> ## A quoted heading', 'NOTE_NEEDLE', 'WEB_NEEDLE', 'chapter.md', '用户批注', 'https://example.test/article', 'workspacePath=F:/private']) expect(result.content).toContain(visible)
      expect(result.content.slice(result.content.indexOf('用户批注'), result.content.indexOf('WEB_NEEDLE'))).toContain('evidence.txt')
      for (const hidden of ['PRIVATE_TRACE', 'PRIVATE_TOOL_PAYLOAD', 'PRIVATE_ATTACHMENT_BYTES']) expect(result.content).not.toContain(hidden)
    }
    const lines = markdown.content.split('\n')
    const searchable = markdown.searchableLines!.map(number => lines[number - 1])
    expect(searchable).toContain('> SOURCE_NEEDLE 中文😀')
    expect(searchable).toContain('> NOTE_NEEDLE')
    expect(searchable).toContain('> WEB_NEEDLE')
  })

  it('ignores unknown reference envelopes and does not treat arbitrary assistant metadata as user-authored content', () => {
    for (const schemaVersion of [1, 2]) {
      const result = buildConversationExportPlainText([{
        id: 'a',
        role: 'assistant',
        content: 'Visible',
        timestamp: 1,
        meta: { [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion, quotes: [{ text: 'HIDDEN_METADATA', scope: 'selection', sourceRole: 'system' }] } },
      }], { t: createTranslator('en-US') })
      expect(result.content).toContain('Visible')
      expect(result.content).not.toContain('HIDDEN_METADATA')
    }
  })

  it('retains a compact Provider-hosted search activity without exporting its evidence payload', () => {
    const result = buildConversationExportMarkdown([{
      id: 'a',
      role: 'assistant',
      content: 'Answer',
      timestamp: 1,
      meta: {
        providerActivities: [{
          schemaVersion: 1,
          id: 'search',
          tool: 'web_search',
          provider: 'xai',
          protocol: 'native',
          declared: true,
          status: 'completed',
          query: 'control query',
          details: { evidence: 'raw evidence payload' },
        }],
      },
    }], { t: createTranslator('zh-CN') })
    expect(result.content).toContain('control query')
    expect(result.content).toContain('xAI')
    expect(result.content).not.toContain('raw evidence payload')
    expect(result.toolActivityCount).toBe(1)
  })

  it('preserves the renderer activity group indentation and user-visible text without path mangling', () => {
    const result = buildConversationExportMarkdown([{ id: 'a', role: 'assistant', content: 'Reply', timestamp: 1 }], {
      t: createTranslator('zh-CN'),
      projectActivity: () => ['Root step', '  - Child step workspacePath=F:/private'],
    })
    expect(result.content).toContain('\n- Root step\n  - Child step workspacePath=F:/private')
    expect(result.content).not.toContain('- - Child step')
  })

  it('exports visible text without mangling local paths and gives search coordinates only for message bodies', () => {
    const result = buildConversationExportMarkdown([
      { id: 'u', role: 'user', content: '你好\n第二行', timestamp: 1, attachments: [{ type: 'file', name: '名字.md', content: 'hidden attachment', preview: '' }] },
      { id: 'a', role: 'assistant', content: 'fallback', timestamp: 2, thinking: 'private thinking', segments: [{ type: 'text', content: '回复\nworkspacePath=F:/secret' }, { type: 'thinking', content: 'secret reasoning' }], toolCalls: [{ id: 't', name: 'read', arguments: { path: 'visible.md' }, status: 'completed', result: 'raw tool secret' }] },
    ], { t: createTranslator('zh-CN'), exportedAt: new Date(3) })
    expect(result.content).toContain('名字.md')
    expect(result.content).toContain('workspacePath=F:/secret')
    for (const hidden of ['private thinking', 'secret reasoning', 'raw tool secret', 'hidden attachment']) expect(result.content).not.toContain(hidden)
    const lines = result.content.split('\n')
    expect(result.searchableLines?.map((line) => lines[line - 1])).toEqual(['你好', '第二行', '回复', 'workspacePath=F:/secret'])
    expect(getUtf8ByteLength('中🙂\ud800')).toBe(10)
  })
})
