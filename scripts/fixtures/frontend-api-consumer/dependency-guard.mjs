// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const consumerDirectory = path.resolve(process.cwd())
const frontendApiDirectory = path.join(
  consumerDirectory,
  'node_modules',
  '@hongbaoshu',
  'frontend-api',
)
const reactDirectory = path.join(consumerDirectory, 'node_modules', 'react')

function isInsideDirectory(directory, url) {
  if (!url.startsWith('file:')) return false
  const relative = path.relative(directory, fileURLToPath(url))
  return relative === '' || (
    !path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
  )
}

export async function resolve(specifier, context, nextResolve) {
  const frontendApiParent = Boolean(
    context.parentURL && isInsideDirectory(frontendApiDirectory, context.parentURL),
  )
  const relativeImport = specifier.startsWith('./') || specifier.startsWith('../')
  const reactImport = specifier === 'react' || specifier.startsWith('react/')
  if (frontendApiParent && !relativeImport && !reactImport) {
    throw new Error(`Packed frontend API imported a non-React dependency at runtime: ${specifier}`)
  }

  const resolution = await nextResolve(specifier, context)
  if (frontendApiParent) {
    const expectedDirectory = reactImport ? reactDirectory : frontendApiDirectory
    if (!isInsideDirectory(expectedDirectory, resolution.url)) {
      throw new Error(
        `Packed frontend API import escaped its controlled closure: ${specifier} -> ${resolution.url}`,
      )
    }
  }
  if (!context.parentURL || !isInsideDirectory(consumerDirectory, context.parentURL)) {
    return resolution
  }
  if (resolution.url.startsWith('node:')) return resolution
  if (!isInsideDirectory(consumerDirectory, resolution.url)) {
    throw new Error(
      `Consumer dependency escaped its isolated node_modules: ${specifier} -> ${resolution.url}`,
    )
  }
  return resolution
}
