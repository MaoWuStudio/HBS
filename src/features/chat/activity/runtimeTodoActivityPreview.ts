// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import {
  applyRuntimeTodoUpdate,
  buildRuntimeTodoSnapshotModel,
  isRuntimeTodoUpdateToolName,
  normalizeRuntimeTodoUpdateToolInput,
  type RuntimeTodoProgressModel,
  type RuntimeTodoProgressRow,
  type RuntimeTodoStatus,
} from '@shared/runtime/runtimeTodos'

/**
 * 待办快照读的是调用参数（这次要把清单改成什么），旧前端一直是这么装配的，这里只是把它提出来给两套 UI 共用。
 * 调用还在生成参数时也能画出来，因此它表示的是「拟更新」，不是「已应用」。
 */
export function buildRuntimeTodoToolPreview(
  toolCall: Pick<ToolCall, 'name' | 'arguments'>,
  locale: string | undefined,
): RuntimeTodoProgressModel | null {
  if (!isRuntimeTodoUpdateToolName(toolCall.name)) {
    return null
  }
  const args = toolCall.arguments ?? {}
  const update = normalizeRuntimeTodoUpdateToolInput(toolCall.name, args)
  if (
    !Array.isArray(update.steps)
    && !Array.isArray(update.todos)
    && !Array.isArray(update.items)
  ) {
    return null
  }
  const list = applyRuntimeTodoUpdate(null, update, { now: '1970-01-01T00:00:00.000Z' })
  return buildRuntimeTodoSnapshotModel(list, { locale })
}

export type RuntimeTodoMark = {
  mark: string
  color: string
  /** 连标记一起划掉：完成靠变淡表达，划线只属于失败 / 受阻 / 跳过。 */
  struck: boolean
}

/** 六种状态各一份标记，全程不出颜色，也不出警告图标。 */
export const RUNTIME_TODO_MARKS: Record<RuntimeTodoStatus, RuntimeTodoMark> = {
  pending: { mark: '○', color: 'var(--text-tertiary)', struck: false },
  in_progress: { mark: '●', color: 'var(--text-secondary)', struck: false },
  completed: { mark: '✓', color: 'var(--text-faint)', struck: false },
  failed: { mark: '○', color: 'var(--text-faint)', struck: true },
  blocked: { mark: '○', color: 'var(--text-faint)', struck: true },
  skipped: { mark: '○', color: 'var(--text-faint)', struck: true },
}

/**
 * 短行上报的「现在做到哪一项」：先认正在做的，没有就认第一条还欠着的（失败 / 受阻 / 未开始同一档，按清单原顺序）。
 *
 * W14.2 把伴随预览整层删掉之后，这一项是清单细节唯一还能挤进短行的部分——只剩 X/N 就没有信息量了。
 * 失败与受阻不单独提前：它们和未开始一样都还没做完，谁写在前面就先报谁，别让排序替用户决定轻重。
 */
export function pickRuntimeTodoCurrentRow(rows: readonly RuntimeTodoProgressRow[]): RuntimeTodoProgressRow | null {
  return rows.find((row) => row.status === 'in_progress')
    ?? rows.find((row) => row.status === 'failed' || row.status === 'blocked' || row.status === 'pending')
    ?? null
}
