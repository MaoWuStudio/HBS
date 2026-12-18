// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import assert from 'node:assert/strict'

const syncRoots = [
  'packages/ai/src/protocol.ts',
  'shared/contracts/agentManagement.ts',
  'shared/contracts/agentMessageEnvelope.ts',
  'shared/contracts/providerManagement.ts',
  'shared/contracts/localModelManagement.ts',
  'shared/contracts/pluginManagement.ts',
  'shared/contracts/skillManagement.ts',
  'shared/assets/skillToolContract.ts',
  'shared/contracts/serviceConnections.ts',
  'shared/links/hongbaoshuAddress.ts',
  'shared/tools/toolUserPresentation.ts',
  'shared/providers/openai-compatible/openai-compatible-continuation.ts',
  'shared/settings/settingsRegistry.ts',
  'shared/tools/builtinToolModelDefinitions.ts',
  'shared/providers/openai-compatible/openai-compatible-provider-turn.ts',
  'shared/providers/openai-compatible/openai-compatible-google-stream.ts',
  'shared/providers/openai-compatible/openai-compatible-error-body.ts',
  'shared/providers/openai-compatible/openai-compatible-tool-protocol.ts',
  'shared/providers/openai-compatible/openai-compatible-deepseek.ts',
  'shared/providers/openai-compatible/openai-compatible-provider-profile.ts',
  'shared/providers/provider-tool-transaction-preflight.ts',
  'shared/providers/provider-stream-idle-timeout.ts',
  'shared/providers/provider-context-window-error.ts',
  'shared/regex/index.ts',
]

export function inspectMobileSyncSource(fileName, sourceText, repositoryRoot) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true)
  assert.deepEqual([...source.referencedFiles, ...source.typeReferenceDirectives, ...source.libReferenceDirectives], [], fileName)
  if (!ts.isExternalModule(source)) {
    let declaration = source.statements.find(node => (
      ts.isVariableStatement(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
      || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node)
    ))
    // A script's var declarations also escape a top-level block or loop.
    function findHoistedVariable(node) {
      if (declaration || ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)) return
      if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
        declaration = node
        return
      }
      ts.forEachChild(node, findHoistedVariable)
    }
    findHoistedVariable(source)
    assert.ok(!declaration, `Global declaration in script ${fileName}; add an import or export to make it a module.`)
  }
  const dependencies = []
  function addDependency(node) {
    assert.ok(node && ts.isStringLiteral(node), `Static dependency required in ${fileName}`)
    const specifier = node.text
    assert.ok(specifier.startsWith('./') || specifier.startsWith('../'), `${fileName}: ${specifier}`)
    const base = path.resolve(path.dirname(fileName), specifier).replace(/\.js$/, '')
    const resolved = [base, `${base}.ts`, path.join(base, 'index.ts')].find(candidate => (
      fs.existsSync(candidate) && fs.statSync(candidate).isFile()
    ))
    assert.ok(resolved, `${fileName}: ${specifier}`)
    assert.match(path.relative(repositoryRoot, resolved).replaceAll('\\', '/'), /^(?:shared|packages\/ai\/src)\/.+\.ts$/)
    dependencies.push(resolved)
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) addDependency(node.moduleSpecifier)
    if (ts.isImportTypeNode(node)) addDependency(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined)
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) addDependency(node.moduleReference.expression)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) addDependency(node.arguments[0])
    if (ts.isModuleDeclaration(node)) {
      assert.equal(node.flags & ts.NodeFlags.GlobalAugmentation, 0, fileName)
      assert.equal(node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false, false, fileName)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return dependencies
}

function syncClosure(repositoryRoot) {
  const files = new Set()
  const pending = syncRoots.map(relativePath => path.join(repositoryRoot, relativePath))
  while (pending.length > 0) {
    const fileName = pending.pop()
    if (files.has(fileName)) continue
    files.add(fileName)
    pending.push(...inspectMobileSyncSource(fileName, fs.readFileSync(fileName, 'utf8'), repositoryRoot))
  }
  return [...files].sort()
}

/** The same compilation contract is used by the app regression and fast CLI check. */
export function compileMobileSyncFiles(files) {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts'],
    types: [],
    strict: true,
    exactOptionalPropertyTypes: true,
    verbatimModuleSyntax: true,
    noEmit: true,
    skipLibCheck: true,
  })
  const diagnostics = ts.getPreEmitDiagnostics(program).map(diagnostic => (
    `${diagnostic.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`
  ))
  assert.deepEqual(diagnostics, [], diagnostics.join('\n'))
}

export function checkMobileSyncContracts(repositoryRoot) {
  const files = syncClosure(repositoryRoot)
  const expectedFiles = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'scripts/checks/mobile-sync-files.json'), 'utf8'))
  assert.deepEqual(files.map(fileName => path.relative(repositoryRoot, fileName).replaceAll('\\', '/')), expectedFiles,
    'Mobile sync manifest must include the complete dependency closure.')
  compileMobileSyncFiles(files)
  return files
}
