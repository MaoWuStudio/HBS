// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHarnessCore, type HarnessEvent, type JsonObject } from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../../workspace/files/workspace-filesystem-authority-composition'
import { createSession, getDb } from '../../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../../persistence/database/hbs-harness-storage'
import { getRuntimeEventLedgerStore } from '../../../harness/runtime-events/runtime-event-ledger-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../../../persistence/session-runtime-authority-lifecycle'
import { createHbsHarnessProgrammaticToolBinding, createHbsHarnessWorkspaceRuntimeToolBinding } from '../../../harness/chat/hbs-harness-workspace-runtime-tools'
import { configureProviderNeutralCommandTaskHistoryRoot, shutdownProviderNeutralCommandServices } from '../../runtime-command/provider-neutral-command-executor'
import { initializeRuntimeCommandControlPlane, shutdownRuntimeCommandControlPlane } from '../../runtime-command/runtime-command-control-plane'
import { createProductionRuntimeCommandBrokerPathResolver } from '../../runtime-command/runtime-command-broker-client'
import { createRuntimeCommandFactStore } from '../../runtime-command/runtime-command-fact-store'
import { createRuntimeCommandOutboxProjector } from '../../runtime-command/runtime-command-outbox-projector'
import { initializeRuntimeCommandFactSpine, shutdownRuntimeCommandFactSpine } from '../../runtime-command/runtime-command-fact-coordinator'
import { createHbsTurnPermissionState } from '../../permissions/turn-permission-state'
import { captureHbsSessionSecurityInstanceSnapshot } from '../../permissions/session-security-instance'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../../permissions/trusted-permission-profile-catalog'
import { resolveMainHbsWorkspaceBinding } from '../../permissions/main-workspace-binding'
import { installWorkspaceFilesystemAuthorityPort } from '../../../workspace/files/workspace-filesystem-authority-port'

/** Two real native process bodies must meet at a file barrier. A serial launch
 * fails its own command, so fast total runtime cannot manufacture a pass. */
export async function smokeProgrammaticCommands(directory: string, options: { historyRootDirectory?: string } = {}) {
  if (process.platform === 'win32') {
    const paths = createProductionRuntimeCommandBrokerPathResolver()
    await paths.prepareWorkerPath?.(paths.resolveWorkerPath())
  }
  configureProviderNeutralCommandTaskHistoryRoot(options.historyRootDirectory ?? path.join(directory, 'command-history'))
  const store = createRuntimeCommandFactStore(getDb())
  const initialized = process.platform === 'linux'
    ? initializeRuntimeCommandFactSpine({ store, projector: createRuntimeCommandOutboxProjector({ store, ledger: getRuntimeEventLedgerStore() }) })
    : await initializeRuntimeCommandControlPlane({ ledger: getRuntimeEventLedgerStore() })
  assert.equal(initialized.status, 'ready', JSON.stringify(initialized))
  const measurements = []
  try {
    for (const mode of process.platform === 'linux' ? ['direct', 'program', 'interactive', 'pty', 'cancelled', 'pty-cancelled'] : ['direct', 'program', 'interactive', 'cancelled']) {
      console.log(JSON.stringify({ nativeCommandCheck: mode, stage: 'starting' }))
      const program = mode !== 'direct', cancelled = mode.endsWith('cancelled'), interactive = mode === 'interactive' || mode === 'pty'
      const tty = mode === 'pty' || mode === 'pty-cancelled'
      const sessionId = `concurrent-command-${mode}`, workspaceId = `w-${sessionId}`, workspace = path.join(directory, sessionId)
      fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
      createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
      const entries = [{ id: workspaceId, name: workspaceId, path: workspace, branch: '', sessionId }]
      const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => entries }), release = installWorkspaceFilesystemAuthorityPort(authority)
      const executionContext = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => entries }, { workspaceId, sessionId, folderPath: workspace, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' })
      const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], registeredWorkspaces: entries, platform: process.platform }), instance = captureHbsSessionSecurityInstanceSnapshot(sessionId)
      if (selected.status !== 'ready' || instance.status !== 'ready') throw new Error('Command fixture admission unavailable')
      const node = process.env.npm_node_execpath
      assert.ok(node && fs.existsSync(node), 'The npm console Node executable is required for the native stdin probe')
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
      const commands = process.platform === 'linux'
        ? interactive ? [{ cmd: `${tty ? "stty -echo; printf 'ready\\n'; " : ''}for i in 1 2; do IFS= read -r line; printf 'ack:%s\\n' "$line"; done`, login: false, tty, yield_time_ms: 0 }]
          : ['one', 'two'].map((name, index) => ({ login: false, tty, cmd: `${quote(node)} -e ${quote(`
            const fs=require('node:fs'); const start=Date.now(); fs.writeFileSync('${name}.started','started');
            (async()=>{while(!fs.existsSync('${index===0?'two':'one'}.started')){if(Date.now()-start>3000)throw Error('The other command did not overlap');await new Promise(r=>setTimeout(r,20));}
            ${cancelled?'await new Promise(r=>setTimeout(r,120000));':''}
            console.log(JSON.stringify({name:'${name}',start,end:Date.now(),text:'青禾😀𠮷',piped:Buffer.from('青禾😀𠮷').toString('hex')}));})().catch(e=>{console.error(e);process.exitCode=1;});
          `)}` }))
        : interactive ? [{ cmd: "1..2 | ForEach-Object { [Console]::WriteLine('ack:' + [Console]::ReadLine()) }; exit 0", login: false, yield_time_ms: 0 }] : ['one', 'two'].map((name, index) => ({ cmd: `$start = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        [IO.File]::WriteAllText('${name}.started', 'started')
        $deadline = [DateTimeOffset]::UtcNow.AddSeconds(3)
        while (-not [IO.File]::Exists('${index === 0 ? 'two' : 'one'}.started')) {
          if ([DateTimeOffset]::UtcNow -gt $deadline) { throw 'The other command did not overlap' }; Start-Sleep -Milliseconds 20
        }
        ${cancelled ? 'Start-Sleep -Seconds 120' : ''}
        $piped = '青禾😀𠮷' | & '${node.replaceAll("'", "''")}' -e 'const chunks=[];process.stdin.on(''data'',b=>chunks.push(b));process.stdin.on(''end'',()=>console.log(Buffer.concat(chunks).toString(''hex'')))'
        @{name='${name}';start=$start;end=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();text='青禾😀𠮷';piped=$piped} | ConvertTo-Json -Compress`, login: false }))
      let requests = 0
      const events: HarnessEvent[] = []
      const core = createHarnessCore({ storage: createHbsHarnessStorage({ resolveDatabase: getDb }), resolveTools: context => {
        const permission = createHbsTurnPermissionState({ sessionId, turnId: context.turnId, workspaceBinding: selected.binding, sessionSecurityInstance: instance.snapshot, catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
          selection: { schemaVersion: 1, sessionId, profileId: ':danger-full-access', modeId: 'full_access', approvalPolicy: 'never', approvalReviewer: 'user', revision: 1, source: 'session-metadata' }, platform: process.platform, sourceEnvironment: process.env })
        if (permission.status !== 'ready') throw new Error(JSON.stringify(permission))
        const binding = createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId: context.turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: permission.state, executionContext, workspacePath: workspace,
          capabilityEntries: ['run_command', 'task_output'].map(name => createBuiltinCapability(name)), executableToolNames: ['run_command', 'task_output'], requestCommandApproval: async () => { throw new Error('Full access baseline must not require escalation') }, recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }) })
        return (program ? createHbsHarnessProgrammaticToolBinding(binding) : binding).resolveTools(context)
      }, model: { async *stream(request) {
        if (++requests === 1) {
          if (interactive) {
            yield { type: 'tool_call', call: { id: 'interactive-launch', name: 'exec_command', arguments: commands[0]!, argumentsJson: JSON.stringify(commands[0]) } }
          } else if (program) {
            const args: JsonObject = { code: `const spec = await tools.catalog.get({name:'exec_command'}); if (!spec.outputDescription.includes('data contains output')) throw new Error('Missing command output contract'); const results = await Promise.all(${JSON.stringify(commands)}.map(args => tools.hbs.exec_command(args))); return results.map(result => ({...JSON.parse(result.data.output),exit_code:result.data.exit_code}));` }
            yield { type: 'tool_call', call: { id: 'commands-program', name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else for (let index = 0; index < commands.length; index++) yield { type: 'tool_call', call: { id: `command-${index}`, name: 'exec_command', arguments: commands[index]!, argumentsJson: JSON.stringify(commands[index]) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (interactive && requests === 2) {
          const launch = request.messages.find(message => message.toolResult?.callId === 'interactive-launch')!
          const text = launch.content.find(part => part.type === 'text')!
          assert.ok(text.type === 'text')
          const data = JSON.parse(text.text).data as { session_id: number; output: string }
          assert.ok(Number.isSafeInteger(data.session_id), text.text)
          const args = { code: `const id = ${data.session_id};
            const initial = [${JSON.stringify(data.output)}];
            ${tty ? `for (let polls = 0; !initial.join('').includes('ready') && polls < 50; polls++) {
              const result = await tools.hbs.control_command({session_id:id,yield_time_ms:100}); initial.push(result.data.output);
            }
            if (!initial.join('').includes('ready')) throw new Error('PTY shell did not finish terminal initialization');` : ''}
            const writes = await Promise.all(['第一😀\\n', '第二𠮷\\n'].map(chars => tools.hbs.control_command({session_id:id,chars,yield_time_ms:0})));
            const outputs = writes.map(result => result.data.output); let last = writes.at(-1).data;
            const isSettled = data => data.process_complete === true && data.output_complete === true && data.has_more_output === false;
            for (let polls = 0; !isSettled(last) && last.session_id && polls < 50; polls++) {
              const result = await tools.hbs.control_command({session_id:id,yield_time_ms:100});
              last = result.data; outputs.push(last.output);
            }
            if (!isSettled(last)) throw new Error('Interactive command did not settle: ' + JSON.stringify({ last, output: outputs.join('') }));
            return {output:outputs.join(''),exit_code:last.exit_code};` }
          yield { type: 'tool_call', call: { id: 'interactive-input', name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else { yield { type: 'text_delta', delta: 'Both independent commands overlapped.' }; yield { type: 'done' } }
      } } })
      const stop = new AbortController()
      const watcher = cancelled ? fs.watch(workspace, () => {
        if (fs.existsSync(path.join(workspace, 'one.started')) && fs.existsSync(path.join(workspace, 'two.started'))) stop.abort('user stop after both native targets started')
      }) : undefined
      try {
        for await (const event of core.runTurn({ sessionId, signal: stop.signal, message: [{ type: 'text', text: 'Run two independent probes in parallel.' }] })) events.push(event)
        if (cancelled) {
          assert.equal(events.at(-1)?.type, 'turn_cancelled', JSON.stringify(events.at(-1)))
          assert.equal(requests, 1)
          assert.ok(fs.existsSync(path.join(workspace, 'one.started')) && fs.existsSync(path.join(workspace, 'two.started')))
          measurements.push({ mode, requests, stoppedAfterBothNativeTargets: true })
          continue
        }
        assert.equal(events.at(-1)?.type, 'turn_completed', JSON.stringify(events.at(-1)))
        if (interactive) {
          const parent = events.find(event => event.type === 'tool_result' && event.call.id === 'interactive-input')!
          assert.ok(parent?.type === 'tool_result'); assert.equal(parent.result.status, 'completed', JSON.stringify(parent))
          const text = parent.result.content[0]!; assert.ok(text.type === 'text')
          const value = JSON.parse(text.text).value as { output: string; exit_code: number }
          assert.equal(value.exit_code, 0, JSON.stringify(value))
          assert.deepEqual(value.output.trim().split(/\r?\n/u).filter(line => !tty || line.startsWith('ack:')), ['ack:第一😀', 'ack:第二𠮷'])
          assert.equal(requests, 3)
          measurements.push({ mode, requests, sameSessionStdinAndCursor: true, utf8: true })
          continue
        }
        const results = events.filter(event => event.type === 'tool_result' && event.call.name === 'exec_command')
        assert.equal(results.length, 2)
        const records = results.map(event => {
          assert.ok(event.type === 'tool_result'); assert.equal(event.result.status, 'completed', JSON.stringify(event))
          const data = event.result.metadata!.hbsProgramData as { output: string; exit_code: number }
          assert.equal(data.exit_code, 0, JSON.stringify(data))
          return JSON.parse(data.output) as { start: number; end: number; text: string; piped: string }
        })
        assert.ok(Math.max(...records.map(value => value.start)) <= Math.min(...records.map(value => value.end)), JSON.stringify(records))
        assert.ok(records.every(record => record.text === '青禾😀𠮷'))
        assert.ok(records.every(record => Buffer.from(record.piped, 'hex').toString('utf8').trim() === '青禾😀𠮷'))
        assert.equal(requests, 2)
        if (program) {
          const parent = events.find(event => event.type === 'tool_result' && event.call.id === 'commands-program')!
          assert.ok(parent.type === 'tool_result'); assert.equal(parent.result.status, 'completed', JSON.stringify(parent))
          assert.equal(JSON.parse((parent.result.content[0] as { text: string }).text).value.length, 2)
        }
        measurements.push({ mode, requests, nativeBodiesOverlap: true, utf8: true, records })
      console.log(JSON.stringify({ nativeCommandCheck: mode, stage: 'completed' }))
      } finally { stop.abort(); watcher?.close(); authority.releaseContext(executionContext); release() }
    }
  } finally { await shutdownProviderNeutralCommandServices(); shutdownRuntimeCommandControlPlane(); shutdownRuntimeCommandFactSpine() }
  const facts = createRuntimeCommandFactStore(getDb())
  assert.deepEqual(facts.listNonterminalAggregates(100), [])
  const stopped = facts.listRecentSessionAggregates?.('concurrent-command-cancelled', 10) ?? []
  assert.equal(stopped.length, 2)
  assert.ok(stopped.every(fact => fact.state === 'settled' && fact.finalStateKnown && fact.targetProcessSpawnState === 'started'), JSON.stringify(stopped))
  console.log(JSON.stringify({ concurrentNativeCommands: measurements, cancelledNativeTerminalFacts: stopped.length }))
}
