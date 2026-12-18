// SPDX-License-Identifier: MPL-2.0

export {
  analyzeRegexSafety,
  compileSafeRegex,
  escapeRegexLiteral,
  parseRegexLiteralOrPattern,
  type CompileSafeRegexOptions,
  type RegexCompileFailure,
  type RegexCompileResult,
  type RegexCompileSuccess,
  type RegexSafetyViolationCode,
} from './safeRegex'

export {
  splitMarkdownCodeSegments,
  transformPreservingCodeBlocks,
  type TextCodeSegment,
} from './codeBlockSegments'

export {
  BUILTIN_REGEX_RULE_PACKS,
  REGEX_RULES_CHANNELS,
  REGEX_SCOPE_TIERS,
  REGEX_STAGES,
  type RegexAction,
  type RegexMatchMode,
  type RegexPackOverride,
  type RegexPackOverridePatch,
  type RegexRule,
  type RegexRulePack,
  type RegexRulePackContribution,
  type RegexRulePackSource,
  type RegexRulesDiagnostic,
  type RegexRulesImportResult,
  type RegexRulesSettings,
  type RegexRulesUpdate,
  type RegexRulesWorkbenchApi,
  type RegexScope,
  type RegexScopeTier,
  type RegexStage,
} from './regexRuleTypes'

export {
  createStreamingVaultRehydrator,
  extractPrivacySafeSkeleton,
  RegexSessionVault,
  type StreamingVaultRehydrator,
  type VaultLocalEntry,
  type VaultPublicEntry,
  type VaultRehydrationResult,
} from './regexSessionVault'

export {
  compileRulePattern,
  evaluateRegexPipeline,
  exportRegexRulesJson,
  matchesRegexScope,
  mergeRegexRulesUpdate,
  readRegexRulesSettings,
  resolveEffectiveRegexPacks,
  validateRegexRulesImport,
  type PluginContributedRegexPackInput,
  type RegexEvaluationContext,
  type RegexHighlightMatch,
  type RegexPipelineEvaluationInput,
  type RegexPipelineEvaluationResult,
} from './regexPipeline'
