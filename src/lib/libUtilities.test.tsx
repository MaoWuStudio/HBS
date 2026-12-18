// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { compileAgentPrompt } from '@shared/agents/agentPromptCompiler'
import html from '../../index.html?raw'
import { rendererManualChunk } from '../shared/rendererChunkPolicy.mts'
import { installRendererFaultHandlers, reportRendererFault } from '../shared/rendererFaults'
import { activateVisibilityOwnedResource } from '../shared/visibilityOwnedResource'
import {
  focusOnPointerDownWithoutScroll,
  revealElementWithinScroller,
} from './localScrollAlignment'
import { createPersonaPresetPackage, parsePersonaPresetImport } from './personaPresetPackage'
import { buildWorkspaceFileOperationContext } from './workspaceFileOperationContext'

describe('localScrollAlignment', () => {
  function defineMetrics(el: HTMLElement, metrics: Record<string, unknown>) {
    for (const [key, value] of Object.entries(metrics)) {
      Object.defineProperty(el, key, { configurable: true, value })
    }
  }

  it('focuses on primary mousedown with preventScroll and ignores secondary buttons', () => {
    const btn = document.createElement('button')
    document.body.appendChild(btn)
    const focusSpy = vi.spyOn(btn, 'focus')
    try {
      const rightPrevent = vi.fn()
      expect(focusOnPointerDownWithoutScroll({
        button: 2,
        defaultPrevented: false,
        preventDefault: rightPrevent,
        currentTarget: btn,
      })).toBe(false)
      expect(rightPrevent).not.toHaveBeenCalled()
      expect(focusSpy).not.toHaveBeenCalled()

      const leftPrevent = vi.fn()
      expect(focusOnPointerDownWithoutScroll({
        button: 0,
        defaultPrevented: false,
        preventDefault: leftPrevent,
        currentTarget: btn,
      })).toBe(true)
      expect(leftPrevent).toHaveBeenCalledTimes(1)
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    } finally {
      btn.remove()
    }
  })

  it('aligns locally on y-axis even when static scroller has a large outer offsetTop', () => {
    const outer = document.createElement('div')
    const scroller = document.createElement('div')
    const buttons = Array.from({ length: 6 }, () => document.createElement('button'))
    buttons.forEach((btn) => scroller.appendChild(btn))
    outer.appendChild(scroller)
    document.body.appendChild(outer)

    const outerOffset = 280
    defineMetrics(scroller, {
      clientHeight: 240,
      scrollHeight: 364,
      offsetTop: outerOffset,
      offsetParent: outer,
    })
    buttons.forEach((btn, idx) => {
      defineMetrics(btn, {
        offsetTop: outerOffset + idx * 62,
        offsetHeight: 54,
        offsetParent: outer,
      })
    })
    scroller.scrollTop = 0

    try {
      revealElementWithinScroller(scroller, buttons[2], 'y')
      expect(scroller.scrollTop).toBe(0)

      revealElementWithinScroller(scroller, buttons[5], 'y')
      expect(scroller.scrollTop).toBe(124)

      revealElementWithinScroller(scroller, buttons[1], 'y')
      expect(scroller.scrollTop).toBe(62)

      revealElementWithinScroller(scroller, buttons[0], 'y')
      expect(scroller.scrollTop).toBe(0)
    } finally {
      outer.remove()
    }
  })

  it('aligns locally on x-axis using getBoundingClientRect when layout rects are available', () => {
    const scroller = document.createElement('div')
    const item = document.createElement('button')
    scroller.appendChild(item)
    document.body.appendChild(scroller)

    defineMetrics(scroller, { clientWidth: 200, scrollWidth: 500, clientLeft: 0 })
    scroller.scrollLeft = 40
    scroller.getBoundingClientRect = () => new DOMRect(100, 0, 200, 40)

    try {
      item.getBoundingClientRect = () => new DOMRect(260, 0, 80, 40)
      revealElementWithinScroller(scroller, item, 'x')
      expect(scroller.scrollLeft).toBe(80)

      item.getBoundingClientRect = () => new DOMRect(150, 0, 80, 40)
      revealElementWithinScroller(scroller, item, 'x')
      expect(scroller.scrollLeft).toBe(80)

      item.getBoundingClientRect = () => new DOMRect(70, 0, 80, 40)
      revealElementWithinScroller(scroller, item, 'x')
      expect(scroller.scrollLeft).toBe(50)
    } finally {
      scroller.remove()
    }
  })
})

describe('SillyTavern character text import', () => {
  it('converts prompt-bearing fields to real standard modules and preserves metadata outside the prompt', () => {
    const raw = { spec: 'chara_card_v2', spec_version: '2.0', futureRoot: { keep: true }, data: { name: 'Guide', description: '  original description\r\n', personality: 'patient and concise', scenario: 'working together', system_prompt: 'character-specific instruction', creator_notes: 'author-only note', first_mes: 'greeting to preserve', extensions: { future: ['exact'] } } }
    const draft = parsePersonaPresetImport(raw, 'guide.json')
    expect(draft.promptModules.map((module) => module.inlineContent)).toEqual([raw.data.description, raw.data.personality, raw.data.scenario, raw.data.system_prompt])
    expect(draft.agentProfile.systemPrompt).toBe('')
    expect(draft.packageRecord.metadata?.sourceCharacterCard).toEqual(raw)
    const compiled = compileAgentPrompt(draft.agentProfile, { roots: { profileRoot: 'profile', workspaceRoot: null }, errors: [], assets: draft.promptModules.map((asset) => ({ scope: 'profile', kind: 'prompt-module', manifestPath: `${asset.id}/module.json`, asset })) }).systemPromptAppend
    expect(compiled).toContain('original description')
    expect(compiled).toContain('patient and concise')
    expect(compiled).toContain('working together')
    expect(compiled).not.toContain('author-only note')
    expect(compiled).not.toContain('greeting to preserve')
  })

  it('maps SillyTavern preset sampling parameters into agentProfile.samplingParameters and round-trips export', () => {
    const rawPreset = {
      prompts: [{ identifier: 'main', name: 'Main', content: 'Write vividly.', enabled: true }],
      prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
      temperature: 0.85,
      top_p: 0.92,
      top_k: 40,
      frequency_penalty: 0.3,
      presence_penalty: 0,
      openai_max_tokens: 4096,
    }
    const draft = parsePersonaPresetImport(rawPreset, 'story-preset.json')
    expect(draft.agentProfile.samplingParameters).toEqual({
      temperature: 0.85,
      topP: 0.92,
      topK: 40,
      frequencyPenalty: 0.3,
      maxOutputTokens: 4096,
    })

    const exported = createPersonaPresetPackage({
      profile: draft.agentProfile,
      promptModules: draft.promptModules,
    })
    const reimported = parsePersonaPresetImport(exported, 'story-preset.hbs.json')
    expect(reimported.agentProfile.samplingParameters).toEqual(draft.agentProfile.samplingParameters)
  })
})

describe('workspace file operation session authority', () => {
  it('keeps ordinary workspace surfaces session-agnostic when requested', () => {
    expect(buildWorkspaceFileOperationContext({
      sessionId: 'session-1',
      workspace: {
        id: 'workspace-1',
        path: 'D:\\workspace',
        kind: 'main',
      },
      source: 'files-view',
      bindSession: false,
    })).toMatchObject({
      sessionId: null,
      workspaceId: 'workspace-1',
      workspaceRoot: 'D:\\workspace',
    })
  })

  it('always carries the Main-provisioned session selector for a worktree', () => {
    expect(buildWorkspaceFileOperationContext({
      workspace: {
        id: 'worktree-session-1',
        path: 'D:\\workspace\\.worktrees\\session-1',
        kind: 'worktree',
        sessionId: 'session-1',
      },
      source: 'documents-view',
      bindSession: false,
    })).toMatchObject({
      sessionId: 'session-1',
      workspaceId: 'worktree-session-1',
      workspaceRoot: 'D:\\workspace\\.worktrees\\session-1',
    })
  })
})

describe('rendererManualChunk', () => {
  it('normalizes Windows module ids before assigning startup framework chunks', () => {
    expect(rendererManualChunk('D:\\HBS files\\node_modules\\react-dom\\client.js'))
      .toBe('vendor-react')
    expect(rendererManualChunk('D:\\HBS files\\node_modules\\react\\jsx-runtime.js'))
      .toBe('vendor-react')
    expect(rendererManualChunk('D:\\HBS files\\node_modules\\react-router-dom\\dist\\index.js'))
      .toBe('vendor-router')
  })

  it('leaves editor and route modules inside their dynamic import islands', () => {
    expect(rendererManualChunk('/repo/node_modules/monaco-editor/esm/vs/editor/editor.api.js'))
      .toBeUndefined()
    expect(rendererManualChunk('/repo/src/features/agent/PrototypeAgentPage.tsx')).toBeUndefined()
    expect(rendererManualChunk('/repo/src/features/files/components/MonacoCodePane.tsx')).toBeUndefined()
  })

  it('does not create a catch-all vendor chunk across deferred route boundaries', () => {
    expect(rendererManualChunk('/repo/node_modules/@blocknote/core/dist/index.js')).toBeUndefined()
    expect(rendererManualChunk('/repo/node_modules/react-markdown/lib/index.js')).toBeUndefined()
    expect(rendererManualChunk('/repo/node_modules/zustand/esm/index.mjs')).toBeUndefined()
  })
})

describe('renderer fault handlers and CSP image policy', () => {
  it('captures an error once and never transfers its free text, paths, or a rejection body', () => {
    const report = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('workbench', { reportRendererFault: report })
    const dispose = installRendererFaultHandlers()
    try {
      const error = new TypeError('PRIVATE')
      error.stack = 'TypeError: PRIVATE\n    at render (file:///Users/private/main.js:29:7)'
      reportRendererFault('boundary', error, { boundary: 'message-block:PRIVATE' })
      window.dispatchEvent(new ErrorEvent('error', { error }))
      window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: { message: 'PRIVATE' } }))
      expect(report.mock.calls).toEqual([
        [{ source: 'boundary', name: 'TypeError', line: 29, column: 7, boundary: 'message-block' }],
        [{ source: 'rejection', name: 'UnknownError', line: undefined, column: undefined }],
      ])
      report.mockRejectedValueOnce(new Error('IPC unavailable'))
      expect(() => reportRendererFault('error', 'PRIVATE')).not.toThrow()
    } finally {
      dispose()
      vi.unstubAllGlobals()
    }
  })

  it('allows bundled plugin icons in the renderer image CSP policy', () => {
    const imageSources = /\bimg-src\s+([^;"]+)/u.exec(html)?.[1]?.split(/\s+/u)
    expect(imageSources).toContain('hbs-extension:')
  })
})

describe('visibility-owned Renderer resources', () => {
  it('releases every listener or timer across 320 visible/hidden cycles', () => {
    const listeners = new Set<() => void>()
    let peakResources = 0
    let setupCount = 0
    let cleanupCount = 0
    let deliveryCount = 0

    for (let cycle = 0; cycle < 320; cycle += 1) {
      const listener = () => {
        deliveryCount += 1
      }
      const releaseVisible = activateVisibilityOwnedResource(true, () => {
        setupCount += 1
        listeners.add(listener)
        peakResources = Math.max(peakResources, listeners.size)
        return () => {
          cleanupCount += 1
          listeners.delete(listener)
        }
      })

      expect(listeners.size).toBe(1)
      listeners.forEach((deliver) => deliver())
      releaseVisible()
      releaseVisible()
      expect(listeners.size).toBe(0)

      const releaseHidden = activateVisibilityOwnedResource(false, () => {
        throw new Error('hidden resources must not be registered')
      })
      releaseHidden()
    }

    expect({ setupCount, cleanupCount, peakResources, deliveryCount, liveResources: listeners.size }).toEqual({
      setupCount: 320,
      cleanupCount: 320,
      peakResources: 1,
      deliveryCount: 320,
      liveResources: 0,
    })
  })
})
