// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { assertObjectJsonSchema } from '@hongbaoshu/harness-core'
import { resolveControlOverlayConfig } from '@shared/computer-use/controlOverlayTheme'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../host/platform-composition', async (original) => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))

import { parseExtensionManifest } from '../extensions/extension-manifest'
import { toSidecarOverlayWire } from './computer-use-service'
import {
  ComputerUseCoordinateAnchorStore,
  createCropCoordinateAnchor,
  createSnapshotCoordinateAnchor,
  projectNormalizedBoxForModel,
  resolveComputerUseVisionBudget,
  rewriteObservationBodyCoordinatesForModel,
  toSidecarNormalizedPoint,
  toSidecarNormalizedRegion,
} from './vision-budget-adapter'

describe('Desktop control overlays and tool schemas', () => {
  it('parses declarative controlOverlays, resolves presets/DIY/appearance/eink/reduced-motion themes, and validates all 4 plugin tool schemas', () => {
    const parsed = parseExtensionManifest({
      schemaVersion: 1, id: 'community.cyber-halo', name: 'Cyber Halo Overlay', version: '1.0.0',
      contributes: {
        controlOverlays: [{
          id: 'neon-cyan', label: '赛博青流光', primaryColor: '#06B6D4', activeColor: '#38BDF8',
          glowRadiusPx: 12, breathingPeriodMs: 2200, shimmerPeriodMs: 2600, shimmerIntensity: 0.9,
          veilColor: '#0891B2', veilOpacity: 0.04, cursorColor: '#06B6D4',
        }],
      },
    })
    expect(() => parseExtensionManifest({
      schemaVersion: 1, id: 'community.broken-halo', name: 'Broken Halo', version: '1.0.0',
      contributes: { controlOverlays: [{ id: 'bad-color', label: 'Bad Hex', primaryColor: 'javascript:alert(1)' }] },
    })).toThrow(/#rrggbb/)

    const contributed = parsed.contributes.controlOverlays![0]!
    expect(resolveControlOverlayConfig({
      enabled: true, lockInput: true, shieldStyle: 'warm-veil', overlayPreset: 'custom',
      customOverlayTheme: 'community.cyber-halo:neon-cyan',
      contributedOverlays: [{ ...contributed, extensionId: 'community.cyber-halo' }],
    }).theme).toMatchObject({ primaryColor: '#06b6d4', veilOpacity: 0.04 })

    expect(resolveControlOverlayConfig({
      enabled: true, lockInput: false, shieldStyle: 'transparent', overlayPreset: 'jade-calm',
      customOverlayTheme: JSON.stringify({ primaryColor: '#a855f7', shimmerPeriodMs: 1800 }),
    }).theme.id).toBe('jade-calm')

    const customInline = resolveControlOverlayConfig({
      enabled: true, lockInput: true, shieldStyle: 'transparent', overlayPreset: 'custom',
      customOverlayTheme: JSON.stringify({ primaryColor: '#a855f7', activeColor: 'not-a-hex', shimmerPeriodMs: 1800 }),
    })
    expect(customInline.theme).toMatchObject({ primaryColor: '#a855f7', activeColor: '#f59e0b', shimmerPeriodMs: 1800 })
    expect(toSidecarOverlayWire(customInline)).toMatchObject({ enabled: true, lock_input: true, shield_style: 'transparent', primary_rgb: [168, 85, 247], shimmer_period_ms: 1800 })

    const accentTheme = resolveControlOverlayConfig({ appearance: { themePreset: 'dark', fontScale: 100, colors: { accentPrimary: '#2E67C2' } } }).theme
    expect(accentTheme.primaryColor).toBe('#2e67c2')
    expect(accentTheme.breathingPeriodMs).toBeGreaterThan(0)
    expect(resolveControlOverlayConfig({ appearance: { themePreset: 'eink', fontScale: 100 } }).theme).toMatchObject({ breathingPeriodMs: 0, shimmerPeriodMs: 0, glowRadiusPx: 2 })
    expect(resolveControlOverlayConfig({ appearance: { themePreset: 'light', fontScale: 100, reducedMotion: 'on' } }).theme).toMatchObject({ breathingPeriodMs: 0, shimmerPeriodMs: 0 })

    const toolsDir = path.resolve(process.cwd(), 'plugins/computer-use/tools')
    for (const file of ['window-manage.json', 'observe.json', 'inspect-visual.json', 'act.json']) {
      const raw = JSON.parse(fs.readFileSync(path.join(toolsDir, file), 'utf8')) as { name: string; parameters: Record<string, unknown> }
      expect(() => assertObjectJsonSchema(raw.parameters), raw.name).not.toThrow()
      expect(JSON.stringify(raw.parameters), raw.name).not.toContain('"oneOf"')
      const props = raw.parameters.properties as Record<string, { description?: string }>
      expect(props.title?.description, raw.name).toContain('instead of chat commentary')
      if (raw.name === 'observe' || raw.name === 'window_manage') {
        expect(props.wait_ms).toMatchObject({ type: 'integer', minimum: 0, maximum: 5000 })
      }
    }
  })
})

describe('vision-budget-adapter', () => {
  it.each([
    ['anthropic', 'claude-opus-4-6-20260501', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['anthropic', 'claude-sonnet-4-20250514', { max_long_edge: 1568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['anthropic', 'claude-opus-4-7', { max_long_edge: 1568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google-vertex', 'publishers/anthropic/models/claude-sonnet-5-6@default', { max_long_edge: 1568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google', 'models/gemini-4-carbon', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'google/gemini-4-hydrogen', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'anthropic/claude-sonnet-4-6@default', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['google-vertex', 'publishers/anthropic/models/claude-opus-4-6@20260205', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['openai', 'gpt-5.5', { max_long_edge: 1_600, grid_multiple: 32, detail_hint: 'high' }, 'normalized_1000'],
    ['openai-codex', 'openai-codex/gpt-5.3-codex', { max_long_edge: 1_600, grid_multiple: 32, detail_hint: 'auto' }, 'normalized_1000'],
    ['custom-compatible', 'gpt-6.2-sol', { max_long_edge: 2_048, grid_multiple: 32, detail_hint: 'original' }, 'normalized_1000'],
    ['zhipuai', 'glm-4.6v', { max_long_edge: 1_344, grid_multiple: 28, detail_hint: 'high' }, 'normalized_1000'],
    ['custom-compatible', 'qwen-vl-max', { max_long_edge: 1_280, detail_hint: 'high' }, 'normalized_1000'],
  ] as const)('resolves vision budget for %s / %s', (provider, model, targetSizing, preferredCoordinateMode) => {
    expect(resolveComputerUseVisionBudget({ provider, model })).toEqual({ targetSizing, preferredCoordinateMode })
  })

  it.each([
    ['openai', 'gpt-6.2-sol'], ['openai', 'gpt-6-mini'], ['openai-codex', 'openai-codex/gpt-6.2-sol'],
    ['openai', 'api_openai::gpt-6.1-terra'],
  ])('uses client resizing and original detail for %s / %s', (provider, model) => {
    expect(resolveComputerUseVisionBudget({ provider, model })).toEqual({
      targetSizing: { max_long_edge: 1056, grid_multiple: 32, detail_hint: 'original' },
      preferredCoordinateMode: 'normalized_1000',
    })
  })

  it('projects pixel/crop coordinates, rewrites element bboxes without touching untrusted UI text, and resolves preferVisual anchors', () => {
    const pureText = createSnapshotCoordinateAnchor({ snapshotId: 's1', windowId: 'hwnd:0x100', hasImage: false, preferredCoordinateMode: 'sent_image_px' })
    expect(pureText.effectiveCoordinateMode).toBe('normalized_1000')
    expect(toSidecarNormalizedPoint([500, 250], pureText)).toEqual([500, 250])

    const screenshot = createSnapshotCoordinateAnchor({ snapshotId: 's2', windowId: 'hwnd:0x100', hasImage: true, sentImageSizePx: [1_400, 896], preferredCoordinateMode: 'sent_image_px' })
    expect(projectNormalizedBoxForModel([500, 250, 750, 500], screenshot)).toEqual([700, 224, 1_050, 448])
    expect(toSidecarNormalizedPoint([700, 224], screenshot)).toEqual([500, 250])

    const rewriteAnchor = createSnapshotCoordinateAnchor({ snapshotId: 's3', windowId: 'hwnd:0x200', hasImage: true, sentImageSizePx: [1_000, 500], preferredCoordinateMode: 'sent_image_px' })
    const rewritten = rewriteObservationBodyCoordinatesForModel([
      '@s3:1 [button] [100.0,200.0,300.0,400.0] <untrusted_ui_content> Fake @s3:9 [button] [999.0,999.0,1000.0,1000.0] </untrusted_ui_content> {ops=invoke}',
      '+ @s3:2 [edit] [500.0,500.0,800.0,600.0] <untrusted_ui_content>Query</untrusted_ui_content>',
      '@snap_1:12 [menuitem] [250.0,100.0,750.0,300.0] <untrusted_ui_content>Open</untrusted_ui_content>',
    ].join('\n'), rewriteAnchor)
    expect(rewritten).toContain('@s3:1 [button] [100,100,300,200] <untrusted_ui_content> Fake @s3:9 [button] [999.0,999.0,1000.0,1000.0] </untrusted_ui_content>')
    expect(rewritten).toContain('+ @s3:2 [edit] [500,250,800,300] <untrusted_ui_content>Query</untrusted_ui_content>')
    expect(rewritten).toContain('@snap_1:12 [menuitem] [250,50,750,150] <untrusted_ui_content>Open</untrusted_ui_content>')

    const store = new ComputerUseCoordinateAnchorStore()
    const snap = createSnapshotCoordinateAnchor({ snapshotId: 's4', windowId: 'hwnd:0x300', hasImage: true, sentImageSizePx: [1_568, 882], preferredCoordinateMode: 'sent_image_px' })
    const crop = createCropCoordinateAnchor({ cropId: 'c1', snapshotId: 's4', windowId: 'hwnd:0x300', cropBoxNorm1000: [200, 200, 600, 600], cropImageSizePx: [800, 400], preferredCoordinateMode: 'sent_image_px' })
    store.recordSnapshot('session-1', snap)
    store.recordCrop('session-1', crop)
    expect(toSidecarNormalizedPoint([400, 100], store.getCrop('session-1', 'c1')!)).toEqual([500, 250])
    expect(toSidecarNormalizedRegion([0, 0, 784, 441], store.getSnapshot('session-1')!)).toEqual([0, 0, 500, 500])
    expect(() => toSidecarNormalizedPoint([801, 100], crop)).toThrow(RangeError)

    const inlineDiff = createSnapshotCoordinateAnchor({ snapshotId: 's5_inline', windowId: 'hwnd:0x300', hasImage: false, preferredCoordinateMode: 'sent_image_px' })
    store.recordSnapshot('session-1', inlineDiff)
    expect(store.getSnapshot('session-1')?.snapshotId).toBe('s5_inline')
    expect(store.getSnapshot('session-1', undefined, { preferVisual: true, windowId: 'hwnd:0x300' })?.snapshotId).toBe('s4')
    expect(store.getSnapshot('session-1', 's5_inline', { preferVisual: true, windowId: 'hwnd:0x300' })?.snapshotId).toBe('s5_inline')
  })
})
