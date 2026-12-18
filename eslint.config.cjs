// SPDX-License-Identifier: MPL-2.0
const { builtinModules } = require('node:module')
const tseslint = require('typescript-eslint')

module.exports = [
  {
    ignores: [
      'build/**',
      'dist/**',
      'dist-electron/**',
      'release/**',
      'node_modules/**',
      'native/runtime-command-broker/target/**',
      'native/computer-use-sidecar/target/**',
      '.git/**',
      '.claude/**',
      '.config/**',
    ],
  },
  {
    files: ['**/*.{js,cjs,mjs,ts,mts,tsx}'],
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    rules: {
      '@typescript-eslint/no-var-requires': 'error',
      'no-constant-binary-expression': 'error',
      'no-debugger': 'error',
      'no-loss-of-precision': 'error',
      'no-self-assign': 'error',
      'no-unsafe-finally': 'error',
      'no-unreachable': 'error',
      'no-useless-catch': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
    },
  },
  {
    files: ['**/*.cjs'],
    rules: {
      '@typescript-eslint/no-var-requires': 'off',
    },
  },
  {
    files: [
      'shared/**/*.ts',
      'electron/ipc/**/*.ts',
      'packages/ai/src/**/*.ts',
      'packages/frontend-api/src/**/*.{ts,tsx}',
      'packages/harness-core/src/**/*.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: ['packages/ai/src/**/*.ts', 'packages/harness-core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          ...builtinModules,
          ...builtinModules.map((name) => `node:${name}`),
          'electron',
          'react',
          'react-dom',
          'hongbaoshu-workbench',
        ],
        patterns: [
          'node:*',
          'electron/*',
          'react/*',
          'react-dom/*',
          '@/*',
          '@shared/*',
        ],
      }],
    },
  },
]
