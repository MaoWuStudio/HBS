// SPDX-License-Identifier: MPL-2.0
const { parentPort, workerData } = require('node:worker_threads')
const { createHash } = require('node:crypto')

async function inspect() {
  const { body, generationConfig, native, paths } = workerData
  const hash = createHash('sha256')
  for await (const chunk of body.stream()) hash.update(chunk)
  const value = native ? { generationConfig } : JSON.parse(await body.text())
  const parameters = {}
  for (const [name, path] of Object.entries(paths)) {
    const setting = path.reduce((node, key) => node?.[key], value)
    if (['string', 'number', 'boolean'].includes(typeof setting)) parameters[name.replace(/^generationConfig\./u, '')] = setting
  }
  parentPort.postMessage({ hash: hash.digest('hex'), parameters })
}
void inspect()
