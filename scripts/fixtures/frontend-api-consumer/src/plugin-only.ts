// SPDX-License-Identifier: MPL-2.0
import type { HbsPluginNamespaceV1, HbsPluginRequest, HbsPluginHostMessage, HbsDocumentsMethods, HbsTerminalExecution, HbsTerminalState, HbsBrowserMethods, HbsBrowserPageTarget } from '@hongbaoshu/frontend-api/plugin'
// Runtime loading is also safe without React; the public subpath emits no runtime dependencies.
import { parseHbsChart, chartObservation, renderRichBlock, type HbsRichBlockRequest } from '@hongbaoshu/frontend-api/plugin'

export async function previewChart(source: string, request: (value: HbsPluginRequest) => Promise<unknown>) {
  const chart = parseHbsChart(source)
  const send = (block: HbsRichBlockRequest) => request({ channel: 'hbs:app', requestId: 'chart-preview', ...block })
  return { first: chartObservation(chart, 0, 0), image: await renderRichBlock(send, 'chart', source) }
}

export const namespace: HbsPluginNamespaceV1 = {
  schemaVersion: 1,
  contributes: {
    apps: [{
      id: 'page',
      title: 'Page',
      entry: './ui/index.html',
      requirements: [
        { capability: 'uiEnvironmentV1', access: 'read', optional: true },
        { capability: 'shellCustomizationV1', access: 'read-write', optional: true },
      ],
    }],
    actions: [{ id: 'open', label: 'Open', placement: 'activity-bar', command: { type: 'open-app', appId: 'page' } }],
    promptModules: [{ id: 'scene', name: 'Scene', description: 'Scene conventions', path: 'prompts/scene.md',
      tags: ['studio'], modelMatchers: ['office::gpt*'], activationScope: 'referenced', sceneMatchers: ['profile:*/director'],
      tagMatchers: ['actor:*'], samplingParameters: { temperature: 0.3 }, disabledPromptBlockIds: ['narration-guidance'], defaultEnabled: false }],
    sessionProfiles: [{ id: 'director', name: 'Director', promptModules: ['scene'], defaultTags: ['actor:director'],
      allowedMcpTools: ['read_state'], compaction: { mode: 'host_summary', promptModule: 'scene' } }],
    workspaceSlots: [{ id: 'studio', name: 'Studio', sessionProfile: { promptModules: ['scene'],
      excludeBuiltinPromptModules: ['implementation-style'], mcpServers: ['canvas'], compaction: { mode: 'sliding_window', keepRecentTurns: 2 } } },
      { id: 'stage', name: 'Stage', sessionProfile: 'director' }],
    widgets: [
      { id: 'usage', label: 'Context', placement: 'composer-bar', variant: 'ring', hostBinding: 'session.context-usage',
        command: { type: 'open-popover', appId: 'page', width: 340, height: 250 } },
      { id: 'timer', label: 'Timer', placement: 'activity-bar', variant: 'meter',
        stateBinding: { appId: 'page', stateKey: 'clock', progressKey: 'fraction', toneKey: 'tone' } },
    ],
    slashCommands: [{ id: 'review', label: 'Review', argumentHint: '<file>', action: { type: 'prompt-template', template: 'Review $1' } }],
    agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Review a change', entry: 'agents/reviewer.md', thinkingTier: 'high' }],
    hooks: [{ id: 'reminder', name: 'Review reminder', type: 'prompt', event: 'SessionStart', prompt: 'Review pending tasks.' },
      { id: 'format', name: 'Format', type: 'command', event: 'BeforeCommit', command: './format.sh', commandWindows: '.\\format.cmd' }],
    providerAdapters: [
      { id: 'gateway', label: 'Gateway', baseProtocol: 'openai-compatible', script: 'protocol/gateway.js',
        catalog: { path: 'inventory', items: 'models', fields: { id: 'sku', capabilities: 'modes', maxOutputTokens: 'limits.output' },
          operations: ['chat'], capabilityMap: { view: 'vision' }, pagination: { query: 'cursor', next: 'page.next' },
          examples: [{ payload: { models: [{ sku: 'm', modes: ['view'] }] }, expected: [{ id: 'm', capabilities: ['chat', 'vision'] }] }] },
        declarative: { extraBody: { vendor_option: true }, outputLimitField: 'limit', omitParameters: ['store'], reasoningFieldMap: { responseDeltaField: 'thought' },
          toolSchemaPolicy: { stripStrict: true } } },
      { id: 'claude-relay', label: 'Claude Relay', baseProtocol: 'anthropic-messages',
        declarative: { omitParameters: ['cache_control'] } },
    ],
    tools: [{ id: 'show-page', capability: 'browserPresentationV1', definition: 'tools/show-page.json' }],
    styles: [{ id: 'compact', path: 'ui/compact.css' }],
    shellLayout: { sidebarSide: 'right', dockSide: 'bottom' },
  },
}
export const request: HbsPluginRequest = { channel: 'hbs:app', requestId: 'first', type: 'state:set', state: { count: 1 } }
export const stageRequests = (scope: import('@hongbaoshu/frontend-api/plugin').HbsAgentSubjectScope): HbsPluginRequest[] => [
  { channel:'hbs:app',requestId:'save',type:'agent-runtime:instance',request:{ action:'checkpoint',...scope } },
  { channel:'hbs:app',requestId:'preview',type:'agent-runtime:context',request:{scope,sessionKey:'dialogue',history:'restart'} },
  { channel:'hbs:app',requestId:'chapter',type:'agent-runtime:context',request:{scope,sessionId:'archived-chapter'} },
  { channel:'hbs:app',requestId:'notes',type:'agent-runtime:memory',request:{scope,action:'assemble',budget:3000} },
  { channel:'hbs:app',requestId:'speak',type:'agent-runtime:run-turn',request:{scope,sessionKey:'dialogue',inputText:'Continue'} },
  { channel:'hbs:app',requestId:'predict',type:'prediction:environment',fields:['simulation'],scene:{
    instanceId:scope.instanceId,timelineId:scope.timelineId,participantId:scope.subjectId,rolePlay:true,inputTarget:'reply',stateVersion:'1',
  } },
]
export const agentTurn: HbsPluginRequest = { channel: 'hbs:app', requestId: 'turn', type: 'agent-runtime:run-turn',
  request: { sessionKey: 'scene-1', inputText: 'Continue', sessionProfileId: 'director', tags: ['actor:npc'], allowedMcpTools: [],
    contextBlocks: [{ id: 'state', title: 'State', content: 'Ready', placement: 'user-turn-tail' }] } }
export const customizationRequest: HbsPluginRequest = {
  channel: 'hbs:app',
  requestId: 'second',
  type: 'shell-customization:update',
  patch: { css: ':root { --radius-md: 10px; }', sidebarSide: 'right', dockSide: 'bottom' },
}
export const documentInput: HbsDocumentsMethods['catalog.create']['input'] = { parentId: null, name: 'Note.md', kind: 'document', commandId: 'new-note' }
export const browserPage: HbsBrowserPageTarget = { engine: 'headless', sessionId: 'conversation', connectionId: 'connection-generation', tabId: 'page' }
export const companionPage: HbsBrowserPageTarget = { engine: 'companion', profileId: 'profile', tabId: '7' }
export const companionInstall: HbsBrowserMethods['companion']['input'] = { action: 'install_host', browsers: ['edge'] }
export const companionFrame: HbsBrowserMethods['getPageFrame']['input'] = { target: companionPage }
export const pageHandoff: HbsBrowserMethods['controlPage']['input'] = { target: browserPage, action: 'takeover' }
export function describeMessage(message: HbsPluginHostMessage): string {
  return message.channel === 'hbs:app-ready' ? String(message.capabilities.uiEnvironmentV1 ?? 'not granted') : message.channel
}

export function defaultTerminalCount(message: HbsPluginHostMessage): number | undefined {
  if (message.channel === 'hbs:workbench-changed' && message.capability === 'terminalV1') return message.value.sessions.length
}

export function negotiatedTerminalCount(message: HbsPluginHostMessage<'offsets'>): number | undefined {
  if (message.channel === 'hbs:workbench-changed' && message.capability === 'terminalV1') {
    return 'offsets' in message.value ? message.value.offsets.length : message.value.sessions.length
  }
}

export function retainedTerminalCommands(state: HbsTerminalState): readonly HbsTerminalExecution[] {
  const terminal = state.sessions.find(session => session.id === state.selectedId)
  return terminal?.executions ?? (terminal?.execution ? [terminal.execution] : [])
}
export function terminalAcceptsCommand(state: HbsTerminalState): boolean {
  return state.sessions.some(session => session.status === 'running' && session.inputState === 'idle')
}
export function terminalCommandSequence(execution: HbsTerminalExecution): number | undefined {
  return execution.sequence
}
