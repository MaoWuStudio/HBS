// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

export const scenarios = ['turn', 'chat', 'send', 'workbench']

export function workload(quick) {
  return {
    quick, samples: quick ? 3 : 30, warmup: quick ? 1 : 5,
    chatRounds: [32, 512], turnRounds: quick ? [16, 128] : [16, 128, 512],
    background: quick ? [1, 4] : [1, 4, 8], workbenchRounds: quick ? 32 : 128, cycles: quick ? 2 : 12,
  }
}

function distribution(values, count, key) {
  if (!count || values.length !== count || values.some(v => !Number.isFinite(v) || v < 0)) {
    throw new Error(`Missing or invalid samples for ${key} (expected ${count}, received ${values.length})`)
  }
  const sorted = values.toSorted((a, b) => a - b)
  const at = fraction => sorted[Math.ceil(count * fraction) - 1]
  return { count, p25: at(.25), p50: at(.5), p75: at(.75), p95: count >= 20 ? at(.95) : null, max: sorted.at(-1) }
}

function requireCases(rows, field, expected) {
  if (!isDeepStrictEqual(rows.map(row => row[field]), expected)) throw new Error(`Incomplete workload: ${field}`)
}

// Recompute from the raw samples. A broken counter or omitted stage must
// never turn into a 0 ms improvement. Work counts are independent of clocks.
export function measure(name, raw, plan) {
  const metrics = {}
  const record = (key, values, count = plan.samples) => { metrics[key] = distribution(values, count, key) }
  function action(prefix, group, kind, count = plan.samples) {
    const samples = group.samples.filter(sample => sample.action === kind)
    record(`${prefix}.${kind}.dispatchMs`, samples.map(s => s.dispatchMs), count)
    record(`${prefix}.${kind}.twoFramesMs`, samples.map(s => s.eventToTwoFramesMs), count)
    return samples
  }
  if (name === 'chat') {
    requireCases(raw.results, 'rounds', plan.chatRounds)
    for (const row of raw.results) {
      const prefix = `chat.${row.rounds}`
      for (const kind of ['idle-input', 'active-input', 'menu-open']) {
        const samples = action(prefix, row, kind)
        for (const key of ['UserMessageTemplate', 'AssistantMessageTemplate', 'buildReplyTimeline']) {
          if (!(row.before.work[key] > 0)) throw new Error(`Inactive probe: ${key}`)
          assert.ok(samples.every(s => !s.work[key]), `${kind} repeated ${key}`)
        }
      }
      action(prefix, row, 'stream', plan.samples * 2)
      assert.ok(row.before.messageRows > 0 && row.snapshot.messageRows > 0, 'No transcript mounted')
      record(prefix + '.mountedRows', [row.before.messageRows], 1)
      record(prefix + '.streamingRows', [row.snapshot.messageRows], 1)
    }
    for (const stage of ['before', 'snapshot']) {
      assert.ok(raw.results.at(-1)[stage].messageRows <= raw.results[0][stage].messageRows * 2, 'History grew with the conversation')
    }
    assert.ok(raw.viewport.expandedStateSurvivedUnmount)
  } else if (name === 'send') {
    for (const key of ['conversation', 'userMessage', 'firstModel', 'completed']) {
      record(`send.${key}Ms`, raw.results.map(s => s.marks[key]))
    }
    record('send.ipcCount', raw.results.map(s => s.ipc.length))
    record('send.workspaceAssetsMs', raw.results.map(s => s.host.spans.find(span => span.name === 'workspaceAssets')?.duration))
    // Very fast completions may occur between frames. The controlled hold is
    // the feedback assertion. Report the observed count without imputing 0 ms.
    record('send.feedbackObserved', [raw.results.filter(s => Number.isFinite(s.marks.feedback)).length], 1)
  } else if (name === 'workbench') {
    requireCases(raw.results, 'background', plan.background)
    for (const row of raw.results) {
      const prefix = `workbench.${row.background}`
      assert.equal(row.before.frames, row.tabs, 'Requested tabs did not mount')
      assert.equal(row.before.host.liveExtensionDocuments, row.tabs)
      action(prefix, row.visible, 'stream-input')
      action(prefix, row.visible, 'menu')
      action(prefix, row.switching, 'session-switch')
      action(prefix, row.switching, 'cold-session-switch')
      for (const key of ['visible', 'hidden']) {
        const batches = action(`${prefix}.${key}`, row[key], 'stream-batch')
        record(`${prefix}.${key}.notifications`, batches.map(s => s.notifications))
        record(`${prefix}.${key}.flushCount`, batches.map(s => s.work.streamFlush))
        if (batches.some(s => !s.work.streamFlush)) throw new Error('Inactive stream flush probe')
        assert.ok(batches.every(s => (s.work.pruneSessionMessageCache ?? 0) <= s.work.streamFlush), 'Repeated cache maintenance per flush')
        if (key === 'hidden') assert.ok(batches.every(s => !s.work.childProjection), 'Hidden side transcript projected')
        else if (!batches.some(s => s.work.childProjection)) throw new Error('No visible side transcript observed')
      }
      assert.ok(row.taskViewport.headingVisible && row.taskViewport.rows > 0 && row.taskViewport.rows < plan.workbenchRounds, 'Invalid task transcript viewport')
      for (const geometry of [row.taskGeometry, row.taskGeometryAfterEnvironment]) {
        assert.ok(geometry.rows[0]?.visibleAncestors && geometry.rows[0].visibleTextRects.length, 'Task text not visible')
      }
      assert.ok(row.environment.every(s => s.bodyStyleReads <= 1 && (s.changeTheme || !s.environmentMessages)), 'Redundant extension presentation updates')
    }
    assert.equal(raw.lifecycle.length, plan.cycles)
    assert.ok(raw.lifecycle.every(s => !s.frames && !s.host.liveExtensionDocuments), 'Extension resources survived close')
  } else if (name === 'live') {
    requireCases(raw.results, 'count', [64, 2048])
    for (const row of raw.results) {
      for (const stage of ['frameBindingMs', 'watchReportMs', 'receiptMs', 'observationTextMs', 'revokeMs']) {
        record(`live.${row.count}.${stage}`, row.samples.map(sample => sample[stage]))
      }
    }
  } else if (name === 'turn') {
    requireCases(raw.adapter, 'rounds', plan.turnRounds)
    requireCases(raw.runtime, 'rounds', plan.turnRounds)
    requireCases(raw.interleaved, 'sessions', plan.background)
    for (const row of raw.adapter) {
      assert.equal(row.retainedOriginalMessages, row.rounds * 2)
      const prefix = `storage.${row.rounds}`
      record(prefix + '.readMs', row.lifecycle.samples)
      for (const step of ['observation', 'toolCall', 'toolResult']) {
        record(`${prefix}.${step}.syncMs`, row[step].samples.map(s => s.syncMs))
        record(`${prefix}.${step}.changedRows`, row[step].samples.map(s => s.changedRows))
      }
    }
    for (const row of raw.runtime) {
      assert.equal(row.executions, plan.samples + plan.warmup)
      const prefix = `turn.${row.rounds}`
      record(prefix + '.loadForTurnMs', row.samples.map(s => s.loads.reduce((sum, load) => sum + load)))
      record(prefix + '.firstModelMs', row.samples.map(s => s.marks.model_started))
      record(prefix + '.maxSaveSyncMs', row.samples.map(s => Math.max(...s.saves.map(save => save.syncMs))))
      for (const key of ['totalMs', 'saveSyncMs', 'saveCount', 'changedRows']) record(`${prefix}.${key}`, row.samples.map(s => s[key]))
    }
    for (const row of raw.interleaved) {
      record(`storage.interleaved.${row.sessions}.batchMs`, row.samples.map(s => s.batchMs))
    }
  } else throw new Error(`Unknown scenario: ${name}`)
  return metrics
}

function checkMetric(metric, key) {
  const { count, p25, p50, p75, p95, max } = metric
  const values = count >= 20 ? [p25, p50, p75, p95, max] : [p25, p50, p75, max]
  if (!Number.isSafeInteger(count) || count <= 0 || (count < 20 && p95 !== null) ||
      values.some((v, i) => !Number.isFinite(v) || v < 0 || (i && v < values[i - 1]))) throw new Error(`Invalid metric: ${key}`)
}

// Timing comparisons are evidence for investigation, not a machine-specific
// pass/fail budget. Keep absolute deltas when the baseline is zero.
export function compare(before, after) {
  if (!before.ok || !after.ok || before.plan.quick || after.plan.quick ||
      !isDeepStrictEqual(before.plan, after.plan) || !isDeepStrictEqual(before.environment, after.environment) ||
      !isDeepStrictEqual(before.suite, after.suite) || !isDeepStrictEqual(before.displays, after.displays)) {
    throw new Error('Incompatible baseline: use complete, matching formal runs on the same machine and workload')
  }
  const keys = Object.keys(after.metrics).sort()
  if (!keys.length || !isDeepStrictEqual(Object.keys(before.metrics).sort(), keys)) throw new Error('Incompatible metric set')
  const changes = {}
  for (const key of keys) {
    const a = before.metrics[key], b = after.metrics[key]
    checkMetric(a, key)
    checkMetric(b, key)
    if (a.count !== b.count) throw new Error(`Incompatible sample count: ${key}`)
    changes[key] = {
      previousP50: a.p50, deltaP50: b.p50 - a.p50, percentP50: a.p50 ? 100 * (b.p50 - a.p50) / a.p50 : null,
      previousP95: a.p95, deltaP95: a.p95 === null ? null : b.p95 - a.p95,
      shiftedHigher: a.count >= 20 && b.p25 > a.p75,
    }
  }
  return changes
}
