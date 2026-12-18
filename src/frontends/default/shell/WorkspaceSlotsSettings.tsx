// SPDX-License-Identifier: MPL-2.0
import { Check } from 'lucide-react'
import { FieldInfo } from '@/components/ui/FieldInfo'
import type { WorkspaceSlot } from '@shared/workspace/workspaceCollections'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'

export function WorkspaceSlotsSettings({
  slots,
  selectedIds,
  busy,
  onChange,
}: {
  slots: readonly WorkspaceSlot[]
  selectedIds: readonly string[]
  busy: boolean
  onChange: (nextIds: string[]) => void
}) {
  const uiText = useAgentToolsText()
  const selected = new Set(selectedIds)

  const knownIds = new Set(slots.map((slot) => slot.id))
  const visibleSlots: WorkspaceSlot[] = [
    ...slots.filter((slot) => !slot.dead || selected.has(slot.id)),
    ...selectedIds
      .filter((id) => !knownIds.has(id))
      .map((id): WorkspaceSlot => ({
        id,
        name: id,
        ownerId: 'unknown',
        ownerName: id,
        dead: true,
      })),
  ]

  const toggle = (slotId: string) => {
    if (busy) return
    if (selected.has(slotId)) {
      onChange(selectedIds.filter((id) => id !== slotId))
    } else {
      onChange([...selectedIds, slotId])
    }
  }

  return (
    <section
      className="hbs-workspaceeditor-slots-section"
      aria-label={uiText('显示位置')}
      data-workspace-slots-settings="1"
    >
      <div className="hbs-workspaceeditor-slots-head">
        <span className="hbs-workspaceeditor-paths-label">{uiText('显示位置')}</span>
        <FieldInfo label={uiText('显示位置说明')} hint={uiText('在这些入口列出工作区。工具和技能单独设置。')} />
      </div>
      <div className="hbs-workspaceeditor-slots-list" role="group" aria-label={uiText('显示位置')}>
        {visibleSlots.map((slot) => {
          const active = selected.has(slot.id)
          return (
            <button
              key={slot.id}
              type="button"
              role="checkbox"
              aria-checked={active}
              disabled={busy}
              data-hbs-tooltip={slot.description || slot.name} aria-description={slot.description || slot.name}
              data-workspace-slot-id={slot.id}
              data-active={active ? '1' : undefined}
              data-dead={slot.dead ? '1' : undefined}
              className="hbs-workspaceeditor-slot-chip"
              onClick={() => toggle(slot.id)}
            >
              <span className="hbs-workspaceeditor-slot-check" aria-hidden="true">
                {active ? <Check size={11} strokeWidth={2.4} /> : null}
              </span>
              <span className="hbs-workspaceeditor-slot-label">{uiText(slot.name)}</span>
              {slot.dead && (
                <span className="hbs-workspaceeditor-slot-dead">{uiText('已停用')}</span>
              )}
            </button>
          )
        })}
      </div>
      {selectedIds.length === 0 && (
        <div className="hbs-workspaceeditor-slots-note">
          {uiText('仅在工作区设置中显示')}
        </div>
      )}
    </section>
  )
}
