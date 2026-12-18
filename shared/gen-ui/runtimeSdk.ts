// SPDX-License-Identifier: MPL-2.0
import { runtimeActions } from './runtimePreview'
/** Offline script added to the bundled UI kit. Also runs in a standalone web page. */
export const GEN_UI_RUNTIME_SDK = /* js */ `
  const runtime = (() => {
    let current = null;
    // Pointer state does not necessarily propagate from an out-of-process iframe.
    let awake = false, idle;
    function activity() {
      if (!current || !readyReceived) return;
      if (!awake) {
        awake = true;
        post('runtime-preview:interaction', { active: true });
      }
      clearTimeout(idle);
      idle = setTimeout(() => {
        awake = false;
        post('runtime-preview:interaction', { active: false });
      }, 2800);
    }
    window.addEventListener('pointermove', activity, {passive:true});
    window.addEventListener('pointerdown', activity, {passive:true});
    window.addEventListener('pagehide', () => { if (current) current.close(); });
    const supported = ${JSON.stringify(runtimeActions)};
    function announce() {
      if (current && readyReceived) post('runtime-preview:update', { value: current.state });
    }
    async function run(command) {
      const bound = current;
      if (!bound || !bound.state.actions.includes(command.action)) throw new Error('runtime_unsupported');
      const result = await bound.handlers[command.action](command.args || {});
      if (bound !== current) throw new Error('runtime_retired');
      if (command.action === 'pause' || command.action === 'resume') {
        bound.update({phase: command.action === 'pause' ? 'paused' : 'running'});
      }
      if (command.action === 'checkpoint') {
        bound.update({checkpoints: Array.from(new Set([...(bound.state.checkpoints || []),command.args.name]))});
      }
      return result === undefined ? null : result;
    }
    window.addEventListener('message', async event => {
      if (event.source !== window.parent || !event.data || event.data.channel !== 'hbs:runtime-command') return;
      const command = event.data.value;
      if (!command || typeof command.id !== 'string') return;
      try {
        post('runtime-preview:reply', { id: command.id, value: await run(command) });
      } catch (error) { post('runtime-preview:reply', { id: command.id, error: String(error) }); }
    });
    function register(config) {
      if (!config || typeof config !== 'object') throw new Error('runtime_invalid');
      if (current) current.close();
      const handlers = Object.create(null);
      for (const name of supported) if (typeof config[name] === 'function') handlers[name] = config[name].bind(config);
      const entry = {
        handlers,
        state: { title: config.title || document.title || 'Preview', phase: config.phase || 'ready', actions: Object.keys(handlers),
          scenes: config.scenes || [], checkpoints: config.checkpoints || [] },
        update(patch) {
          if (current !== entry) return;
          for (const k of ['title','phase','detail','preview','progress','scenes','checkpoints']) {
            if (Object.prototype.hasOwnProperty.call(patch,k)) {
              if (patch[k] === undefined) delete entry.state[k]; else entry.state[k] = patch[k];
            }
          }
          announce();
        },
        close() {
          if (current !== entry) return;
          current = null;
          clearTimeout(idle);
          awake = false;
          post('runtime-preview:close', {});
        },
      };
      current = entry;
      entry.update(config);
      return Object.freeze({ update: entry.update, close: entry.close });
    }
    return Object.freeze({ register, announce, run });
  })();
`
