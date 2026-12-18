// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

export type RuntimeExecutableResolution =
  | { readonly status: 'resolved'; readonly executablePath: string }
  | { readonly status: 'unavailable'; readonly reasonCode: 'runtime_executable_unavailable' }

/** Resolves the first executable file found on the Host PATH. */
export function resolveRuntimeExecutable(input: {
  readonly names: readonly string[]
  readonly pathValue?: string
}): RuntimeExecutableResolution {
  for (const entry of readPathEntries(input.pathValue ?? process.env.PATH ?? process.env.Path ?? '')) {
    const directory = safeRealpath(entry)
    if (!directory || !path.isAbsolute(directory)) continue
    for (const name of input.names) {
      const candidate = safeRealpath(path.join(directory, name))
      if (candidate && isExecutableFile(candidate)) {
        return { status: 'resolved', executablePath: candidate }
      }
    }
  }
  return { status: 'unavailable', reasonCode: 'runtime_executable_unavailable' }
}

function readPathEntries(value: string): string[] {
  return value.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean)
}

function safeRealpath(value: string): string | undefined {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return undefined
  }
}

function isExecutableFile(value: string): boolean {
  try {
    return fs.statSync(value).isFile()
  } catch {
    return false
  }
}
