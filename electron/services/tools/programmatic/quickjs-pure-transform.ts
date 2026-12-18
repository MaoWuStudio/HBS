// SPDX-License-Identifier: MPL-2.0
import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten-core'
import { pureTransformHooks, type PureTransformHook } from './programmatic-protocol'

/** One pure plugin context per HTTP exchange. Only JSON and script source enter the guest. */
export function openPureTransform(module: Pick<QuickJSWASMModule, 'newContext'>, source: string) {
  const vm = module.newContext()
  let invoke: QuickJSHandle | undefined
  let hooks: QuickJSHandle | undefined
  const dispose = () => { hooks?.dispose(); invoke?.dispose(); vm.dispose() }
  try {
    invoke = vm.unwrapResult(vm.evalCode(`
      globalThis.module = { exports: Object.create(null) };
      globalThis.exports = module.exports;
      ((parse, stringify) => (hook, input) => {
        const output = hook(parse(input));
        if (output && typeof output.then === 'function') throw new TypeError('Protocol transforms must return synchronous JSON.');
        const json = stringify(output);
        if (typeof json !== 'string') throw new TypeError('Protocol transform must return JSON.');
        return json;
      })(JSON.parse, JSON.stringify)`, 'protocol-bootstrap.js', { type: 'global' }))
    vm.unwrapResult(vm.evalCode(source, 'protocol-adapter.js', { type: 'global' })).dispose()
    const properties = pureTransformHooks.map(name => `${name}: module.exports?.${name} ?? (typeof ${name} === 'undefined' ? undefined : ${name})`)
    hooks = vm.unwrapResult(vm.evalCode(`({${properties.join(',')}})`, 'protocol-hooks.js', { type: 'global' }))
    const availableHooks = pureTransformHooks.filter(name => {
      const hook = vm.getProp(hooks!, name)
      try {
        const type = vm.typeof(hook)
        if (type !== 'undefined' && type !== 'function') throw new TypeError(name + ' must be a function.')
        return type === 'function'
      } finally { hook.dispose() }
    })
    return {
      availableHooks,
      invoke(name: PureTransformHook, inputJson: string): string | null {
        const hook = vm.getProp(hooks!, name)
        try {
          if (vm.typeof(hook) === 'undefined') return null
          const input = vm.newString(inputJson)
          try {
            const result = vm.unwrapResult(vm.callFunction(invoke!, vm.undefined, hook, input))
            try { return vm.getString(result) } finally { result.dispose() }
          } finally { input.dispose() }
        } finally { hook.dispose() }
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
