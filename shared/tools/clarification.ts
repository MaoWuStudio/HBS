// SPDX-License-Identifier: MPL-2.0
/**
 * 互动澄清卡片（clarification / choice card）核心纯逻辑。
 *
 * 设计边界（见净室报告）：
 * - 这是「收集一份结构化数据」的工具，不是权限审批；结果走 tool_result 数据通道，
 *   绝不授予任何命令 / 写入 authority，也不复用权限审批路径。
 * - 问题展示字段按现有长度约定处理，自由回答完整传递；日志脱敏由日志边界负责。
 * - 任何终态（提交 / 跳过 / 关闭 / 不可用）都产出一个明确结果，避免 agent 问完后空悬。
 *
 * 一次调用支持多个问题（questions[] + answers map）。
 * 本文件是纯函数（无 React / store / 网络依赖），便于单测。
 */

/** 澄清结果的终态。skipped/dismissed/unavailable 都是「明确的非提交结果」。 */
export type ClarificationStatus = 'submitted' | 'skipped' | 'dismissed' | 'unavailable'

/** 澄清来源场景，用于路由与分析，不影响安全语义。 */
export type ClarificationSource = 'plan' | 'manual-test-log' | 'clarify' | 'choice'

export interface ClarificationOption {
  /** 稳定标识（opt-0 / opt-1 …），用于回填与回放，不用 label 当主键。 */
  id: string
  label: string
  description?: string
}

export interface ClarificationQuestion {
  /** 稳定标识（q-0 / q-1 …），用于回填与回放，不用问题原文当主键。 */
  key: string
  /** 短标签（chip 用），已截断。 */
  title: string
  /** 完整问题。 */
  prompt: string
  /** 2–4 个选项（容忍 1 个，配合 allowOther 仍可作答）。 */
  options: ClarificationOption[]
  multiSelect: boolean
  allowOther: boolean
}

export interface ClarificationRequest {
  /** A pending question whose answer may arrive while the model does other work. */
  async?: boolean
  /** UI 侧稳定主键，用于配对结果 + 去重 + 防重复提交。 */
  id: string
  /**
   * Host await 桥实际等待的 requestId。仅当 Provider-local callId 需要由复合
   * identity 取代为 UI 主键时设置；普通 Host 请求省略并直接使用 id。
   */
  responseRequestId?: string
  source: ClarificationSource
  /** 1–4 个问题。 */
  questions: ClarificationQuestion[]
}

export interface ClarificationAnswer {
  optionIds: string[]
  /** 用户提交的完整自由文本。 */
  otherText?: string
}

export interface ClarificationResult {
  /** = request.id。 */
  id: string
  status: ClarificationStatus
  /** 按 question.key 索引的答案（submitted 才有内容）。 */
  answers: Record<string, ClarificationAnswer>
  /** 保留完整回答的模型可读文本（入上下文用）。 */
  projection: string
  decidedAt: number
}

export interface ClarificationResponsePayload {
  requestId: string
  status: ClarificationStatus
  /** 按 question.key 索引的作答（后端校验类型和问题身份）。 */
  answers?: Record<string, { optionIds?: string[]; otherText?: string }>
}

export interface ClarificationResponseAck {
  ok: boolean
  requestId: string
  status?: ClarificationStatus
  errorCode?: 'invalid_clarification_response'
}

/** 一次澄清的完整快照：请求 + 结果，便于折叠短行展开回放完整问答。 */
export interface ClarificationRecord {
  request: ClarificationRequest
  result: ClarificationResult
}

// ── 问题结构合同 ──────────────────────────────────────────
export const MAX_OPTIONS = 4
export const MAX_QUESTIONS = 4
export const CLARIFICATION_IDENTIFIER_MAX_LEN = 40

const CLARIFICATION_STATUSES: ReadonlySet<string> = new Set<ClarificationStatus>([
  'submitted',
  'skipped',
  'dismissed',
  'unavailable',
])

export function parseClarificationResponsePayload(
  value: unknown,
): ClarificationResponsePayload | null {
  try {
    return parseClarificationResponsePayloadUnchecked(value)
  } catch {
    return null
  }
}

function parseClarificationResponsePayloadUnchecked(
  value: unknown,
): ClarificationResponsePayload | null {
  if (!isPlainRecord(value)) return null
  if (hasUnsafeOwnKey(value)) return null
  const requestId = typeof value.requestId === 'string' ? value.requestId.trim() : ''
  if (!requestId || requestId.length > 256) return null
  if (typeof value.status !== 'string' || !CLARIFICATION_STATUSES.has(value.status)) return null
  if (value.answers == null) {
    return { requestId, status: value.status as ClarificationStatus }
  }
  if (!isPlainRecord(value.answers)) return null
  if (hasUnsafeOwnKey(value.answers)) return null
  const entries = Object.entries(value.answers)
  if (entries.length > MAX_QUESTIONS) return null

  const answers: NonNullable<ClarificationResponsePayload['answers']> = {}
  for (const [key, rawAnswer] of entries) {
    if (!isSafeClarificationIdentifier(key) || !isPlainRecord(rawAnswer)) return null
    if (hasUnsafeOwnKey(rawAnswer)) return null
    if (
      rawAnswer.optionIds != null
      && (!Array.isArray(rawAnswer.optionIds)
        || rawAnswer.optionIds.length > MAX_OPTIONS
        || rawAnswer.optionIds.some((optionId) => !isSafeClarificationIdentifier(optionId)))
    ) return null
    if (
      rawAnswer.otherText != null
      && typeof rawAnswer.otherText !== 'string'
    ) return null
    answers[key] = {
      ...(Array.isArray(rawAnswer.optionIds)
        ? { optionIds: rawAnswer.optionIds as string[] }
        : {}),
      ...(typeof rawAnswer.otherText === 'string' ? { otherText: rawAnswer.otherText } : {}),
    }
  }
  return {
    requestId,
    status: value.status as ClarificationStatus,
    answers,
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readArgString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

// ── 原生工具契约（model ↔ HBS runtime capability） ─────────
/** HBS 内部 capability/tool 名（模型侧规范 wire 名为 ask_user_question）。 */
export const CLARIFICATION_TOOL_NAME = 'ask_user_question'

/**
 * 绝对不接受的参数键。这些键暗示命令/路径/shell/调试/host 错误/原始负载等危险载荷，
 * 出现即 fail-closed，绝不投影、绝不下发给 renderer。
 */
export const CLARIFICATION_FORBIDDEN_ARG_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'prototype', 'constructor',
])

const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__', 'prototype', 'constructor',
])

function isSafeClarificationIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= CLARIFICATION_IDENTIFIER_MAX_LEN
    && /^[a-zA-Z0-9_-]+$/.test(value)
    && !UNSAFE_RECORD_KEYS.has(value.toLowerCase())
}

function hasUnsafeOwnKey(value: object): boolean {
  if (Object.getOwnPropertySymbols(value).length > 0) return true
  for (const key of Object.getOwnPropertyNames(value)) {
    if (UNSAFE_RECORD_KEYS.has(key.toLowerCase())) return true
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && (typeof descriptor.get === 'function' || typeof descriptor.set === 'function')) {
      return true
    }
  }
  return false
}

const CLARIFICATION_SOURCES: ReadonlySet<string> = new Set<ClarificationSource>([
  'plan', 'manual-test-log', 'clarify', 'choice',
])

export type ClarificationToolArgsResult =
  | { ok: true; request: ClarificationRequest }
  | { ok: false; reason: 'invalid_args' | 'forbidden_field' | 'no_prompt' | 'no_options' | 'too_many_questions' | 'too_many_options' }

/**
 * fail-closed：检测一个对象是否含危险/可疑 own 键。
 * - own symbol（可能 proxy/访问器藏值）。
 * - forbidden 名（含非 enumerable own 键）。
 * - getter 访问器（求值可能有副作用 / 藏值）。
 */
function hasForbiddenOwnKey(value: object): boolean {
  if (Object.getOwnPropertySymbols(value).length > 0) return true
  for (const key of Object.getOwnPropertyNames(value)) {
    if (CLARIFICATION_FORBIDDEN_ARG_KEYS.has(key.toLowerCase())) return true
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && typeof descriptor.get === 'function') return true
  }
  return false
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function buildQuestionFromRecord(
  source: Record<string, unknown>,
  index: number,
): ClarificationQuestion | { forbidden: true } | { tooManyOptions: true } | null {
  if (hasForbiddenOwnKey(source)) return { forbidden: true }

  const prompt = readArgString(source, 'prompt', 'question')
  if (!prompt.trim()) return null

  const rawOptions = Array.isArray(source.options) ? source.options : []
  if (rawOptions.length > MAX_OPTIONS) return { tooManyOptions: true }
  const seenIds = new Set<string>()
  const options: ClarificationOption[] = []
  for (const [optIndex, opt] of rawOptions.entries()) {
    if (!isPlainRecord(opt)) continue
    if (hasForbiddenOwnKey(opt)) return { forbidden: true }
    const label = readArgString(opt, 'label')
    if (!label.trim()) continue
    const rawId = readArgString(opt, 'id').trim()
    let id = rawId ? rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) : `opt-${optIndex}`
    if (!isSafeClarificationIdentifier(id) || seenIds.has(id)) id = `opt-${optIndex}`
    seenIds.add(id)
    const description = readArgString(opt, 'description')
    options.push({
      id,
      label,
      ...(description ? { description } : {}),
    })
  }

  const allowOther = source.allowOther === true || source.allow_other === true
    || (source.allowOther == null && source.allow_other == null)
  if (options.length === 0 && !allowOther) return null

  const rawKey = readArgString(source, 'key').trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
  const titleValue = readArgString(source, 'title')

  return {
    key: isSafeClarificationIdentifier(rawKey) ? rawKey : `q-${index}`,
    title: titleValue.trim() ? titleValue : prompt,
    prompt,
    options,
    multiSelect: source.multiSelect === true || source.multi_select === true,
    allowOther,
  }
}

/**
 * 把模型发来的原生工具参数 fail-closed 地规范化为多问题 ClarificationRequest。
 *
 * 兼容两种形态：`{ questions: [{...}] }`（首选，最多 4 个）或扁平单问题 `{ prompt, options }`。
 * fail-closed：顶层 / 每个 question / 每个 option 的 own 键命中 forbidden、含 symbol、含 getter → 拒绝下发。
 * 未知非危险键忽略（不下发）。
 */
export function buildClarificationRequestFromToolArgs(
  requestId: string,
  rawArgs: unknown,
  fallbackSource: ClarificationSource = 'clarify',
): ClarificationToolArgsResult {
  if (!isPlainRecord(rawArgs)) {
    return { ok: false, reason: 'invalid_args' }
  }
  if (hasForbiddenOwnKey(rawArgs)) {
    return { ok: false, reason: 'forbidden_field' }
  }

  const seenKeys = new Set<string>()
  if (Array.isArray(rawArgs.questions) && rawArgs.questions.length > MAX_QUESTIONS) {
    return { ok: false, reason: 'too_many_questions' }
  }
  const questionSources: Record<string, unknown>[] = Array.isArray(rawArgs.questions)
    ? rawArgs.questions.filter(isPlainRecord)
    : [rawArgs]

  const questions: ClarificationQuestion[] = []
  let sawPrompt = false
  for (const [index, source] of questionSources.entries()) {
    const built = buildQuestionFromRecord(source, index)
    if (built && 'forbidden' in built) {
      return { ok: false, reason: 'forbidden_field' }
    }
    if (built && 'tooManyOptions' in built) {
      return { ok: false, reason: 'too_many_options' }
    }
    if (!built) continue
    sawPrompt = true
    let key = built.key
    if (seenKeys.has(key)) key = `q-${index}`
    seenKeys.add(key)
    questions.push({ ...built, key })
  }

  if (questions.length === 0) {
    return { ok: false, reason: sawPrompt ? 'no_options' : 'no_prompt' }
  }

  const sourceValue = readArgString(rawArgs, 'source').trim()
  const source: ClarificationSource = CLARIFICATION_SOURCES.has(sourceValue)
    ? sourceValue as ClarificationSource
    : fallbackSource

  return { ok: true, request: { id: requestId, source, questions } }
}

/**
 * 旧 tool_call 路径的兼容入口：规范化为 ClarificationRequest，失败返回 null。
 */
export function normalizeClarificationRequest(
  callId: string,
  rawArgs: unknown,
  source: ClarificationSource = 'clarify',
): ClarificationRequest | null {
  const result = buildClarificationRequestFromToolArgs(callId, rawArgs, source)
  return result.ok ? result.request : null
}

/** Renderer UI identity 与 Host await requestId 分离时，解析真实响应目标。 */
export function clarificationResponseRequestId(request: ClarificationRequest): string {
  return request.responseRequestId ?? request.id
}

/** 把选中的 option id 映射回 label（用于 chip / 投影）。 */
export function selectedOptionLabels(
  question: ClarificationQuestion,
  optionIds: string[],
): string[] {
  return optionIds
    .map((id) => question.options.find((opt) => opt.id === id)?.label)
    .filter((label): label is string => typeof label === 'string' && label.length > 0)
}

/** submitted 且有真实作答的问题数。 */
export function answeredQuestionCount(record: ClarificationRecord): number {
  if (record.result.status !== 'submitted') return 0
  return record.request.questions.filter((question) => {
    const answer = record.result.answers[question.key]
    return Boolean(answer && (answer.optionIds.length > 0 || answer.otherText))
  }).length
}

/**
 * 单个问题的答案显示文本。submitted 才有内容。
 */
function questionAnswerText(
  question: ClarificationQuestion,
  answer: ClarificationAnswer | undefined,
): string {
  if (!answer) return ''
  const parts = [...selectedOptionLabels(question, answer.optionIds)]
  if (answer.otherText) parts.push(answer.otherText)
  return parts.join('、')
}

function buildProjection(
  request: ClarificationRequest,
  status: ClarificationStatus,
  answers: Record<string, ClarificationAnswer>,
): string {
  let text: string
  if (status === 'submitted') {
    const lines = request.questions.map((question) => {
      const summary = questionAnswerText(question, answers[question.key])
      return `「${question.title}」：${summary || '（未选择具体选项）'}`
    })
    text = request.questions.length === 1
      ? `用户已回答你的问题 ${lines[0]}。你可以带着这个选择继续。`
      : `用户已回答你的 ${request.questions.length} 个问题：${lines.join('；')}。你可以带着这些选择继续。`
  } else if (status === 'skipped') {
    text = `用户选择跳过${request.questions.length > 1 ? '这些问题' : `问题「${request.questions[0]?.title ?? ''}」`}，未作选择。请基于合理默认继续，必要时再询问。`
  } else if (status === 'dismissed') {
    text = `提问已被关闭且未获答复。请基于合理默认继续，不要在此停住。`
  } else {
    text = `当前会话无法进行互动澄清。请在回复中直接说明你的假设并继续，不要等待选择。`
  }
  return text
}

export interface BuildClarificationResultInput {
  request: ClarificationRequest
  status: ClarificationStatus
  /** 按 question.key 索引的原始作答。 */
  answers?: Record<string, { optionIds?: string[]; otherText?: string }>
  now?: number
}

/**
 * 由请求 + 用户决定构造 ClarificationResult。
 * - otherText 保留完整内容；纯空白不算作答。
 * - 只保留请求中真实存在的 optionId。
 * - projection 保留完整的模型可读回答。
 */
export function buildClarificationResult(
  input: BuildClarificationResultInput,
): ClarificationResult {
  const { request, status } = input
  const now = input.now ?? Date.now()
  const answers: Record<string, ClarificationAnswer> = {}

  if (status === 'submitted') {
    for (const question of request.questions) {
      const raw = input.answers?.[question.key]
      const validIds = new Set(question.options.map((opt) => opt.id))
      const optionIds = (raw?.optionIds ?? []).filter((id) => validIds.has(id))
      const otherText = question.allowOther
        ? raw?.otherText ?? ''
        : ''
      if (optionIds.length > 0 || otherText.trim()) {
        answers[question.key] = {
          optionIds,
          ...(otherText.trim() ? { otherText } : {}),
        }
      }
    }
  }

  return {
    id: request.id,
    status,
    answers,
    projection: buildProjection(request, status, answers),
    decidedAt: now,
  }
}

/** 模型侧 JSON schema（多问题）。不含任何 command/path/shell/raw 字段。 */
const CLARIFICATION_QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    key: { type: 'string', description: 'Optional question id.' },
    title: { type: 'string', description: 'Optional short chip label.' },
    prompt: { type: 'string', description: 'Full question text.' },
    options: {
      type: 'array',
      minItems: 0,
      maxItems: 4,
      description: 'Up to 4 choices (omit for free-text).',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string', description: 'Choice label.' },
          description: { type: 'string', description: 'Optional explanation.' },
        },
        required: ['label'],
        additionalProperties: false,
      },
    },
    multiSelect: { type: 'boolean', description: 'Allow multiple selections (default false).' },
    allowOther: { type: 'boolean', description: 'Include free-text "Other" (default true).' },
  },
  required: ['prompt'],
  additionalProperties: false,
} as const

export function createClarificationToolParameters(options?: Readonly<{ includeTaskHandle?: boolean }>): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      ...(options?.includeTaskHandle ? {
        task_handle: { type: 'string', description: 'Unique async handle. Continue independent work until the answer is needed.' },
      } : {}),
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        description: '1–4 questions presented in one card.',
        items: CLARIFICATION_QUESTION_SCHEMA,
      },
      source: { type: 'string', enum: ['plan', 'manual-test-log', 'clarify', 'choice'] },
    },
    required: ['questions'],
    additionalProperties: false,
  }
}

export const CLARIFICATION_TOOL_PARAMETERS = createClarificationToolParameters()
