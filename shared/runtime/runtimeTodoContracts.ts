// SPDX-License-Identifier: MPL-2.0
export const TODO_WRITE_TOOL_NAME = 'todo_write' as const

export const RUNTIME_TODO_WRITE_MODEL_DESCRIPTION = 'Optional session checklist for complex, multi-phase work. Skip on straightforward tasks; batch updates alongside substantive tool calls (no standalone or final todo-only turns). Pass the full todos[] list each time; keep at most one item in_progress and mark items completed only when verified.'

/** Canonical Provider/Core schema for the HBS-owned session todo capability. */
export function createRuntimeTodoWriteJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: {
              type: 'string',
              description: 'Imperative description of the task, for example "Fix the failing auth test".',
            },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
            },
            activeForm: {
              type: 'string',
              description: 'Present continuous form shown while this item is in_progress, for example "Fixing the failing auth test".',
            },
          },
          required: ['content', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['todos'],
    additionalProperties: false,
  }
}
