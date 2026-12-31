// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { namedButtonRefs } from '../computer-use/desktop-control-evidence'
import { clickNamedButtons, spokenButtons } from './live-window-controls'

const windowId = 'hwnd:0x33'
const view = (n: number, ...buttons: string[]) => ({
  window_id: windowId, snapshot_id: 'snap_' + n, mode_used: 'skeleton',
  elements_text: buttons.map((b, i) => '@snap_' + n + ':' + (i + 1) + ' [button] [100,150,180,190] "' + b + '"').join('\n'),
})

describe('direct actions on a shared window', () => {
  it('matches a complete caller-specified sequence without treating discussion or negation as a request', () => {
    expect(spokenButtons('请点击“预览”按钮。')).toEqual({ names: ['预览'] })
    expect(spokenButtons('依次点击预览、下一页、返回按钮')).toEqual({ names: ['预览', '下一页', '返回'] })
    expect(spokenButtons('请按从小到大的顺序，把屏幕上从一到二十的数字各点一次。')).toBeUndefined()
    for (const s of ['点击下载按钮吗？', '不要点击继续按钮', '点击A、B按钮', '依次点击甲、甲按钮',
      '请按从小到大的顺序，把屏幕上从一到二十的数字各点一次，等等，改成从大到小',
      '如果出现就点击确认按钮', '点击预览然后点击发送按钮', '从二十到一的数字各点一次', '点击取消按钮，然后点击刷新按钮']) {
      expect(spokenButtons(s)).toBeUndefined()
    }
  })

  it('requires an exact, unique, usable native reference and a complete snapshot', () => {
    const first = view(1, 'Next')
    expect(namedButtonRefs(first, windowId).get('Next')).toBe('@snap_1:1')
    for (const data of [view(1, 'Next', 'Next'), view(1, 'Next page'), { ...first, window_id: 'elsewhere' },
      { ...first, next_cursor: 'more' }, { ...first, scope_ref: 'partial' }, { ...first, mode_used: 'diff' },
      { ...first, snapshot_id: 'snap_2' }, { ...first, popups_included: 1 }, { ...first, truncated: true },
      ...['secure', 'ocr', 'disabled', 'popup'].map(flag => ({ ...first, elements_text: first.elements_text + ' {' + flag + '}' }))]) {
      expect(namedButtonRefs(data, windowId).get('Next')).toBeFalsy()
    }
  })

  it('uses the new layout after every input and stops without replay on an ambiguous last step', async () => {
    const commands: unknown[] = []
    const result = await clickNamedButtons({ names: ['A', 'B', 'C'] }, windowId, {
      current: () => true, beforeInput: vi.fn(),
      execute: async (tool, data) => {
        if (tool === 'observe') return view(1, 'A')
        commands.push(data.target_ref)
        return { status: 'ok', post_observation: commands.length === 1 ? view(2, 'Back', 'B') : view(3, 'C', 'C') }
      },
    })
    expect(commands).toEqual(['@snap_1:1', '@snap_2:2'])
    expect(result).toEqual({ sent: 2, complete: false })
  })

  it('abandons a pending sequence if control is withdrawn during a speech hold', async () => {
    let active = true
    const beforeInput = vi.fn()
    const result = await clickNamedButtons({ names: ['A'] }, windowId, {
      current: () => active, beforeInput, execute: async () => view(1, 'A'),
      waitForSpeech: async () => { active = false },
    })
    expect(beforeInput).not.toHaveBeenCalled()
    expect(result).toEqual({ sent: 0, complete: false })
  })
})
