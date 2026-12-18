// SPDX-License-Identifier: MPL-2.0
export const repositoryPolicy = Object.freeze({
  sourceExtensions: Object.freeze(['.js', '.cjs', '.mjs', '.ts', '.mts', '.tsx']),
  checkedSourceRoots: Object.freeze([
    'src',
    'electron',
    'shared',
    'plugins',
    'extensions',
    'packages/ai/src',
    'packages/ai/test',
    'packages/frontend-api/src',
    'packages/harness-core/src',
    'packages/harness-core/test',
  ]),
  repositoryInstructions: Object.freeze({
    canonicalAgentFileName: 'AGENTS.md',
  }),
})
