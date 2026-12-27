// SPDX-License-Identifier: MPL-2.0
import { GPT_MODEL_PROMPTS } from './gptModelPrompts'

export const PROMPT_SCOPES = [
  'main', 'coding', 'frontend', 'research', 'browser-frontend', 'code-review',
  'frontend-reproduction', 'complex-planning', 'troubleshooting',
] as const
export type PromptScope = typeof PROMPT_SCOPES[number]

export interface ModelPromptSection {
  readonly id: string
  readonly source: string
  readonly content: string
  /** Host-written lead-in, kept separate from the verbatim excerpt. */
  readonly condition?: string
  readonly scope?: PromptScope
  readonly url?: string
}

export function renderModelPromptSection(part: ModelPromptSection): string {
  return (part.condition ?? '') + part.content
}

export function requiresBrowserControl(scope?: PromptScope | 'scoped'): scope is 'browser-frontend' | 'frontend-reproduction' {
  return scope === 'browser-frontend' || scope === 'frontend-reproduction'
}

// Verbatim excerpts retain upstream terms. See NOTICE for attribution and licenses.
// Labels and pinned source URLs are for inspection. Conditions go into the request.
export const OFFICIAL_MODEL_PROMPTS = [
  ...GPT_MODEL_PROMPTS,
  // Each Claude entry is a single excerpt from that model's API prompting guide.
  // The model switch controls the entire passage, including any scene condition.
  {
    id: 'claude', name: 'Claude', matchers: ['claude-opus-5-6'],
    topic: 'calculation',
    source: 'Anthropic API · Have the model work out calculations',
    url: 'https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#have-the-model-work-out-calculations',
    condition: 'When a task requires arithmetic, ',
    content: 'work the calculation out step by step, in your thinking or with a tool, even when the user asks for the number only.',
  },
  {
    id: 'claude', name: 'Claude', matchers: ['claude-sonnet-5-6'],
    topic: 'research', scope: 'research',
    source: 'Anthropic API · Limit long web research',
    url: 'https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6#limit-long-web-research',
    condition: 'When researching online, ',
    content: 'write your answer once each part of the question has a good source, instead of re-checking facts you already have.',
  },
  {
    id: 'claude', name: 'Claude', matchers: ['claude-haiku-5-5'],
    topic: 'verification', scope: 'coding',
    source: 'Anthropic API · Tell coding agents to verify their changes',
    url: 'https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-haiku-5-5#tell-coding-agents-to-verify-their-changes',
    condition: '[When verifying code changes]\n',
    content: 'A syntax-only check, or a check command that failed to start, does not count',
  },
  {
    id: 'gemini-workflows', family: 'gemini', name: 'Gemini', matchers: ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'],
    source: 'Google · Agentic workflows', url: 'https://ai.google.dev/gemini-api/docs/prompting-strategies#agentic-si-template',
    sections: [
      { id: 'dependencies', scope: 'complex-planning', source: 'Logical dependencies and constraints',
        condition: '[When planning interdependent steps]\n',
        content: 'Ensure taking an action does not prevent a subsequent necessary action.' },
      { id: 'hypotheses', scope: 'troubleshooting', source: 'Outcome evaluation and adaptability',
        condition: '[When troubleshooting]\n',
        content: 'If your initial hypotheses are disproven, actively generate new ones based on the gathered information.' },
    ],
  },
  {
    id: 'grok-web', family: 'grok', name: 'Grok', matchers: ['grok-4.7', 'grok-4.6', 'grok-4.3'],
    source: 'Grok Build', url: 'https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-agent/templates/prompt.md#L107-L119',
    sections: [
      { id: 'interaction', scope: 'browser-frontend', source: 'Grok Build · Browser verification',
        condition: '[After changing a web interface]\n',
        content: 'Exercise the feature you changed end to end, interacting with it the way a user would.' },
      { id: 'viewports', scope: 'browser-frontend', source: 'Grok Build · Browser verification',
        url: 'https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-agent/src/prompt/browser_verification.rs',
        condition: '[For web interfaces]\n',
        content: 'When layout or styling changed, check both desktop and mobile viewports.' },
    ],
  },
  {
    id: 'qwen4-max-style', family: 'qwen', name: 'Qwen4-Max', matchers: ['qwen4-max'],
    topic: 'plainLanguage', scope: 'main',
    source: 'Qwen Code', url: 'https://github.com/QwenLM/qwen-code/blob/d60c80ff3066fa8ec7dcce1366ecf94eaa7c2262/packages/core/src/core/prompts.ts#L24-L25',
    content: 'Replace figurative phrasing, personification, and invented labels with direct descriptions. Use metaphors and analogies only when the user asks for them or the requested genre calls for them.',
  },
  ...['glm-5.4', 'glm-5.3', 'glm-5.3-flash'].map(model => ({
    id: 'glm-code', family: 'glm', name: 'GLM', matchers: [model],
    source: 'ZCode', url: 'https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/context/dynamic-sections.ts#L5-L6',
    sections: [
      { id: 'conventions', scope: 'coding', source: 'ZCode',
        condition: '[When writing or editing code]\n',
        content: 'Write code that reads like the surrounding code: match its comment density, naming, and idiom.' },
      // The default review persona already asks for locations and triggering conditions.
      ...(model === 'glm-5.4' ? [{ id: 'reviewTests', scope: 'code-review', source: 'GLM-5.4 · 提交前审查',
        url: 'https://docs.bigmodel.cn/cn/coding-plan/learning-resources/flash-and-glm-5-4',
        condition: '审查代码改动时，',
        content: '按影响排序，给出建议补充的测试。' } as const] : []),
      ...(model === 'glm-5.3-flash' ? [{ id: 'reference', scope: 'frontend-reproduction', source: 'GLM-5.3-Flash · UI Coding',
        url: 'https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash',
        condition: '用户提供参考图并要求还原界面时，',
        content: '逐页截图与参考图对比，持续修正布局、字体、间距、颜色、图片裁切和交互差异，并说明已覆盖页面、运行方式和仍存在的差异。' } as const] : []),
    ],
  } as const)),
] as const
