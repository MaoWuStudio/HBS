// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  AsyncJobQueue,
  DirectEditsStack,
  IntentCapsuleRepo,
  ProjectRepo,
  RATE_23_976,
  RATE_29_97,
  RATE_30,
  RATE_60,
  TurnSnapshotRepo,
  frameIndexToUs,
  openDatabase,
  parseCompiledTimeline,
  parseHbsMotionParamSchema,
  parseMotionCardInstance,
  parseNarrativeSpineSource,
  parseParamsPatch,
  parseShotSegment,
  parseSubject,
  secToUs,
  ticksToUs,
  usToAudioSampleSpan,
  usToNearestFrame,
  usToSec,
  usToTicks,
} from '../src/index.ts'

function databasePath(t: TestContext) {
  const root = fileURLToPath(new URL('../../../../../../.tmp/test-artifacts/', import.meta.url))
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'video-contracts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'project.sqlite')
}

describe('rational time and contract schemas', () => {
  for (const rate of [RATE_23_976, RATE_29_97]) {
    test(`1,000 consecutive boundaries at ${rate.num}/${rate.den} have zero sample drift`, () => {
      let sum = 0
      let startUs = 0
      for (let i = 1; i <= 1000; i++) {
        const endUs = frameIndexToUs(i, rate)
        assert.equal(usToNearestFrame(endUs, rate), i)
        sum += usToAudioSampleSpan(startUs, endUs, 48_000).sampleCount
        startUs = endUs
      }
      assert.equal(sum, usToAudioSampleSpan(0, startUs, 48_000).sampleCount)
      assert.equal(sum, Number((BigInt(startUs) * 48_000n) / 1_000_000n))
    })
  }

  test('four-hour timecode, NTSC rounding and large intermediate products', () => {
    const fourHours = secToUs(4 * 3600)
    assert.equal(fourHours, 14_400_000_000)
    assert.equal(usToSec(fourHours), 14_400)
    assert.equal(usToNearestFrame(fourHours, RATE_29_97), 431_568)
    assert.equal(usToAudioSampleSpan(0, fourHours, 48_000).endSample, 691_200_000)
    assert.equal(usToTicks(fourHours), 1_728_000_000n)
    assert.equal(ticksToUs(usToTicks(fourHours)), fourHours)
    assert.equal(frameIndexToUs(1, RATE_29_97), 33_367)
    assert.equal(usToNearestFrame(25_000, RATE_60), 2)
    assert.equal(frameIndexToUs(200_000_000_000, RATE_23_976), 8_341_666_666_666_667)
    assert.equal(usToAudioSampleSpan(999_999, 1_000_000, 48_000).sampleCount, 1)
    assert.equal(secToUs(0.0000005), 1)
  })

  test('invalid rates, unsafe results and reversed intervals are rejected', () => {
    for (const value of [-1, -0.0000001, NaN, Infinity, '1']) assert.throws(() => secToUs(value))
    assert.throws(() => ticksToUs(-1n))
    assert.throws(() => ticksToUs(2n ** 80n))
    assert.throws(() => usToNearestFrame(0, { num: 1, den: 0 }))
    assert.throws(() => frameIndexToUs(Number.MAX_SAFE_INTEGER, RATE_30))
    assert.throws(() => usToAudioSampleSpan(10, 9, 48_000))
    assert.throws(() => usToAudioSampleSpan(0, 1, 0))
    assert.throws(() => usToSec(1.2))
  })

  test('nested contracts for voice, motion cards and compiled timelines validate their fields', () => {
    const s = { sentenceId: '1', text: '你好', voiceProfileId: 'v', mediaAssetId: 'a', durationUs: 88, breathPauseUs: 4 }
    assert.doesNotThrow(() => parseNarrativeSpineSource({ kind: 'chunked_tts', sentences: [s] }))
    assert.throws(() => parseNarrativeSpineSource({ kind: 'chunked_tts', sentences: [{ ...s, durationUs: -1 }] }))
    assert.doesNotThrow(() => parseSubject({ kind: 'brand', id: 'b', name: '夜航', tokens: { accent: '#fff' } }))
    const voice = {
      kind: 'voice',
      id: 'v',
      name: '叙述人',
      voiceProfileId: 'v',
      consentVerified: false,
      referenceMediaPath: 'audio/ref.wav',
      referenceText: '你好',
      styles: [],
    }
    assert.deepEqual(parseSubject(voice), voice)
    assert.throws(() => parseSubject({ ...voice, consentVerified: 'true' }))
    const slider = { type: 'range', key: 'gap', label: '间距', min: 0, max: 10, default: 5 }
    const schema = {
      templateId: 'card',
      schemaVersion: 1,
      title: '标题',
      defaultDurationSec: 2,
      transparentBackground: true,
      fields: [slider],
    }
    assert.deepEqual(parseHbsMotionParamSchema(schema), schema)
    assert.throws(() => parseHbsMotionParamSchema({ ...schema, fields: [slider, slider] }))
    const card = {
      cardId: 'c',
      templateId: 'card',
      htmlPath: 'c.html',
      schema,
      params: { gap: 6 },
      boundSubjectId: null,
      tokenOverrides: {},
    }
    assert.deepEqual(parseMotionCardInstance(card), card)
    assert.throws(() => parseMotionCardInstance({ ...card, params: { gap: Infinity } }))
    const timeline = {
      projectId: 'p',
      intentRevision: 8,
      totalDurationUs: 100,
      fpsRate: RATE_30,
      sampleRate: 48_000,
      width: 1920,
      height: 1080,
      aspect: '16:9',
      videoSegments: [],
      audioSegments: [],
      subtitles: [],
      overlays: [],
      seams: [],
      warnings: [],
    }
    assert.deepEqual(parseCompiledTimeline(timeline), timeline)
    assert.throws(() => parseCompiledTimeline({ ...timeline, audioSegments: [{ startSample: 0 }] }))
  })

  test('parameter dictionaries keep user keys and nested results are immutable detached snapshots', () => {
    const original = { row: [1, 2] }
    const patch = parseParamsPatch(Object.fromEntries([['__proto__', original], ['constructor', '标题']]))
    original.row.push(3)
    assert.ok(Object.hasOwn(patch, '__proto__'))
    assert.deepEqual(patch['__proto__'], { row: [1, 2] })
    assert.equal(patch['constructor'], '标题')
    assert.ok(Object.isFrozen(patch['__proto__']))
    assert.throws(() => parseParamsPatch({ invalid: new Date() }))
    assert.throws(() => parseParamsPatch({ invalid: Array(2) }))
  })

  test('compiled cuts preserve per-clip word mappings, sample intervals and warning context', () => {
    const range = { outputStartUs: 0, outputEndUs: 1_000_000 }
    const segment = { ...range, segmentId: 'v1', clipId: 'c', assetId: 'a', sourceStartUs: 100, sourceEndUs: 1_000_100 }
    const video = { ...segment, sameRunWithPrev: false, trackIndex: 0, effects: { zoomScale: 1.1 } }
    const audio = {
      ...segment,
      segmentId: 'a1',
      startSample: 0,
      endSample: 48_000,
      fadeInUs: 3000,
      fadeOutUs: 3000,
      skipFadeIn: false,
      skipFadeOut: false,
      volumeDb: -3,
      muted: false,
      speed: 1,
      voiceDenoise: true,
      duckingKeyframes: [{ outputTimeUs: 0, gainDb: -12 }],
    }
    const subtitle = {
      ...range,
      cueId: 's1',
      clipId: 'c',
      wordIds: ['w'],
      text: '开始',
      styleId: 'clear',
      words: [{ ...range, wordId: 'w', text: '开始' }],
    }
    const timeline = {
      projectId: 'p',
      intentRevision: 1,
      totalDurationUs: range.outputEndUs,
      fpsRate: RATE_30,
      sampleRate: 48_000,
      width: 1920,
      height: 1080,
      aspect: '16:9',
      videoSegments: [video],
      audioSegments: [audio],
      subtitles: [subtitle],
      overlays: [],
      seams: [],
      warnings: [{ code: 'tight_speech_guard', seamId: 'seam', outputTimeUs: 0, actualMarginUs: 500 }],
    }
    assert.deepEqual(parseCompiledTimeline(timeline), timeline)
    assert.throws(() => parseCompiledTimeline({ ...timeline, audioSegments: [{ ...audio, startSample: audio.endSample + 1 }] }))
  })

  test('shot analysis enriches existing catalogs without requiring re-analysis', () => {
    const shot = { shotId: 'shot-1', startUs: 0, endUs: 1_000_000, semanticTags: [], defaultAudioMode: 'mute' }
    assert.deepEqual(parseShotSegment(shot), shot)
    const analyzed = { ...shot, avgMotion: 0.15, representativePtsUs: 500_000 }
    assert.deepEqual(parseShotSegment(analyzed), analyzed)
    assert.throws(() => parseShotSegment({ ...analyzed, avgMotion: 15 }))
  })
})

describe('DirectEditsStack', () => {
  function edit(from: string, to: string, pathKey = 'clip.color') {
    return { pathKey, targetLabel: '片段', timecodeLabel: '00:01', fromLabel: from, toLabel: to, fromValue: from, toValue: to }
  }

  test('undoing the middle edit reconnects the next link and preserves the current canvas', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    new ProjectRepo(db).createProject({ projectId: 'p', title: '编辑测试' })
    const stack = new DirectEditsStack(db)
    const ids = ['AB', 'BC', 'CD', 'DE'].map(([from, to]) => stack.pushEdit('p', edit(from!, to!))!.editId)
    assert.deepEqual(stack.undoById('p', ids[1]), { restore: null })
    assert.deepEqual(stack.list('p').map(r => [r.fromLabel, r.fromValue, r.toValue]), [['A', 'A', 'B'], ['B', 'B', 'D'], ['D', 'D', 'E']])
    assert.deepEqual(stack.undoById('p', ids[3]), { restore: { pathKey: 'clip.color', value: 'D' } })
    assert.equal(stack.undoLatest('p').restore?.value, 'B')
    assert.equal(stack.undoLatest('p').restore?.value, 'A')
    assert.deepEqual(stack.undoLatest('p'), { restore: null })
  })

  test('every undo permutation returns to the initial value', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    new ProjectRepo(db).createProject({ projectId: 'p', title: '重接' })
    const stack = new DirectEditsStack(db)
    function check(prefix: number[], rest: number[]) {
      if (rest.length) {
        for (const n of rest) check([...prefix, n], rest.filter(x => x !== n))
        return
      }
      const ids = ['AB', 'BC', 'CD', 'DE'].map(([a, b]) => stack.pushEdit('p', edit(a!, b!))!.editId)
      let current: unknown = 'E'
      for (const index of prefix) {
        const { restore } = stack.undoById('p', ids[index])
        if (restore) current = restore.value
      }
      assert.equal(current, 'A')
    }
    check([], [0, 1, 2, 3])
  })

  test('coalescing, cancellation, undoAll and project isolation', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const projects = new ProjectRepo(db)
    for (const projectId of ['p', 'q']) projects.createProject({ projectId, title: projectId })
    const stack = new DirectEditsStack(db)
    const first = stack.pushEdit('p', edit('A', 'B'), 60_000)
    assert.equal(stack.pushEdit('p', edit('B', 'C'), 60_000)?.editId, first?.editId)
    assert.equal(stack.pushEdit('p', edit('C', 'A'), 60_000), null)
    assert.equal(stack.list('p').length, 0)
    stack.pushEdit('p', edit('A', 'B'))
    stack.pushEdit('p', edit('1', '2', 'level'))
    stack.pushEdit('p', edit('B', 'C'))
    stack.pushEdit('q', edit('M', 'N'))
    assert.deepEqual(stack.undoAll('p'), [{ pathKey: 'clip.color', value: 'A' }, { pathKey: 'level', value: '1' }])
    assert.equal(stack.list('q').length, 1)
    assert.throws(() => stack.pushEdit('q', { ...edit('A', 'B'), fromValue: [undefined] }))
    assert.equal(stack.list('q').length, 1)
  })
})

describe('TurnSnapshotRepo, IntentCapsuleRepo and ProjectRepo', () => {
  const clip = {
    clipId: 'clip',
    assetId: 'a',
    sourceStartUs: 0,
    sourceEndUs: 1_000_000,
    speed: 1,
    volumeDb: 0,
    muted: false,
    voiceDenoise: false,
    lutId: null,
    lutIntensity: 0,
    exposure: 0,
    contrast: 0,
    temperature: 0,
    cameraPreset: 'none',
    zoomScale: 1,
    status: 'ready',
  }
  const intent = {
    projectId: 'p',
    revision: 0,
    recipeId: 'spoken',
    aspect: '16:9',
    boundSubjectIds: [],
    spineSource: { kind: 'video_audio', assetId: 'a', hasCameraTrack: true },
    removedWordIds: [],
    clips: Array.from({ length: 20 }, (_, i) => ({ ...clip, clipId: String(i) })),
    seams: [],
    overlays: [],
    bgmTracks: [],
    captionStyle: 'clear',
    loudnessTargetLufs: -16,
    bgmDuckingDb: -12,
    chapters: [],
  }

  test('twenty-clip round commits and rolls back atomically with a fresh revision', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const projects = new ProjectRepo(db)
    const turns = new TurnSnapshotRepo(db)
    projects.createProject({ projectId: 'p', title: '时间线' })
    const before = projects.saveEditIntent(intent)
    assert.equal(before.revision, 1)
    const after = turns.commitTurn('turn', '调整二十个片段', {
      ...before,
      clips: before.clips.map(c => ({ ...c, exposure: 0.5, speed: 2 })),
    })
    assert.equal(after.revision, 2)
    assert.deepEqual(turns.get('p', 'turn')?.afterIntent, after)
    assert.throws(() => projects.saveEditIntent(before))
    assert.throws(() => turns.commitTurn('turn', '重复', { ...after, captionStyle: 'doc' }))
    assert.deepEqual(projects.getEditIntent('p'), after)
    const restored = turns.rollbackTurn('p', 'turn')
    assert.deepEqual(restored, { ...before, revision: 3 })
    assert.deepEqual(projects.getEditIntent('p'), restored)
    assert.deepEqual(turns.rollbackTurn('p', 'turn'), restored)
    assert.equal(turns.get('p', 'turn')?.rolledBack, true)
    assert.equal(projects.getProject('p')?.revision, 3)
    assert.throws(() => projects.deleteEditIntent('p', 1))
    assert.deepEqual(projects.getEditIntent('p'), restored)
    assert.equal(projects.deleteEditIntent('p', 3), true)
    assert.equal(projects.getEditIntent('p'), null)
    assert.equal(projects.saveEditIntent({ ...before, revision: 4 }).revision, 5)
  })

  test('older snapshots preserve edits from later turns', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const projects = new ProjectRepo(db)
    projects.createProject({ projectId: 'p', title: '时间线' })
    const turns = new TurnSnapshotRepo(db)
    const first = projects.saveEditIntent(intent)
    const second = turns.commitTurn('a', '', { ...first, aspect: '9:16' })
    const third = turns.commitTurn('b', '', { ...second, aspect: '1:1' })
    assert.throws(() => turns.rollbackTurn('p', 'a'))
    assert.deepEqual(projects.getEditIntent('p'), third)
    turns.rollbackTurn('p', 'b')
    assert.deepEqual(turns.rollbackTurn('p', 'a'), { ...first, revision: 5 })
  })

  test('draft capsule numbers compact independently of sent history and other projects', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const projects = new ProjectRepo(db)
    const capsules = new IntentCapsuleRepo(db)
    for (const projectId of ['p', 'q']) projects.createProject({ projectId, title: projectId })
    const make = (projectId: string) =>
      capsules.add(projectId, {
        source: 'monitor',
        timeUs: 0,
        comment: '缩放',
        normRect: { x: 0.2, y: 0, w: 0.5, h: 1 },
      })
    make('p')
    make('p')
    capsules.markDraftsSent('p')
    make('q')
    const first = make('p')
    const middle = make('p')
    const last = make('p')
    assert.equal(last.seqNo, 3)
    assert.equal(capsules.remove('q', middle.capsuleId), false)
    assert.equal(capsules.remove('p', middle.capsuleId), true)
    assert.deepEqual(capsules.list('p', 'draft').map(c => [c.seqNo, c.capsuleId]), [[1, first.capsuleId], [2, last.capsuleId]])
    assert.deepEqual(capsules.list('p', 'sent').map(c => c.seqNo), [1, 2])
    assert.equal(make('p').seqNo, 3)
    assert.equal(capsules.list('q', 'draft').length, 1)
  })

  test('asset and fact CRUD honor project ownership and reject corrupted JSON', t => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const repo = new ProjectRepo(db)
    for (const projectId of ['p', 'q']) repo.createProject({ projectId, title: projectId })
    const media = {
      assetId: 'a',
      role: 'spine',
      sourcePath: 'a.mov',
      durationUs: 100,
      width: 1920,
      height: 1080,
      fpsRate: RATE_30,
      isVfr: true,
      rotationDeg: 0,
      sampleRate: 48_000,
      channels: 2,
    }
    const facts = {
      assetId: 'a',
      streams: [{ index: 0, codec: 'aac', kind: 'audio', timeBase: { num: 1, den: 48000 } }],
      keyframesUs: [0],
      signals: { channelPeaks: [[0], [0]], roiMotion: [], beatGridUs: [] },
      transcript: { verbatimWords: [], displayWords: [] },
      acousticEvents: [],
    }
    assert.throws(() => repo.saveFactIndex('p', facts))
    for (const project of ['p', 'q']) {
      repo.saveAsset(project, media)
      repo.saveFactIndex(project, facts)
    }
    repo.renameProject('p', '成片')
    assert.equal(repo.listProjects().length, 2)
    assert.equal(repo.getProject('p')?.title, '成片')
    repo.saveAsset('p', { ...media, proxyPath: 'proxy.mp4' })
    assert.equal(repo.listAssets('p')[0]?.proxyPath, 'proxy.mp4')
    assert.deepEqual(repo.listFactIndexes('p'), [facts])
    assert.equal(repo.deleteFactIndex('p', 'a'), true)
    repo.saveFactIndex('p', facts)
    assert.equal(repo.deleteAsset('p', 'a'), true)
    assert.equal(repo.getFactIndex('p', 'a'), null)
    assert.deepEqual(repo.getFactIndex('q', 'a'), facts)
    assert.throws(() => repo.saveFactIndex('q', { ...facts, keyframesUs: [-1] }))
    db.prepare('UPDATE fact_indexes SET data=? WHERE projectId=?').run('{"assetId":1}', 'q')
    assert.throws(() => repo.getFactIndex('q', 'a'))
    assert.equal(repo.deleteProject('q'), true)
    assert.equal(repo.getAsset('q', 'a'), null)
  })
})

describe('AsyncJobQueue', () => {
  const seed = { projectId: 'p', kind: 'proxy', payload: { assetId: 'a' } }

  test('WAL survives a real worker exit and only interrupted jobs are recovered', t => {
    const path = databasePath(t)
    const first = openDatabase(path)
    try {
      assert.equal(first.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
      assert.equal(first.prepare('PRAGMA busy_timeout').get()?.timeout, 5000)
      assert.equal(first.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
      new ProjectRepo(first).createProject({ projectId: 'p', title: '恢复' })
    } finally {
      first.close()
    }
    const entry = new URL('../src/index.ts', import.meta.url).href
    const worker = `
      const { openDatabase, AsyncJobQueue } = await import(process.argv[1]);
      const db = openDatabase(process.argv[2]);
      const q = new AsyncJobQueue(db);
      const j = q.enqueue({projectId:'p', kind:'proxy', payload:{assetId:'a'}});
      q.start(j.jobId);
      q.updateProgress(j.jobId, 42, '编码');
      process.exit(17);
    `
    const child = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', worker, entry, path],
      { encoding: 'utf8' },
    )
    assert.equal(child.status, 17, child.stderr)
    const reopened = openDatabase(path)
    try {
      const q = new AsyncJobQueue(reopened)
      const queued = q.enqueue(seed)
      assert.equal(q.recoverOrphanRunningJobs(), 1)
      assert.equal(q.recoverOrphanRunningJobs(), 0)
      const recovered = q.list('p').find(j => j.status === 'interrupted_recoverable')
      assert.ok(recovered)
      assert.deepEqual(recovered.payload, seed.payload)
      assert.equal(recovered.progressPct, 42)
      assert.equal(q.get(queued.jobId)?.status, 'queued')
      q.start(recovered.jobId)
      assert.deepEqual(q.complete(recovered.jobId, { output: 'p.mp4' }).result, { output: 'p.mp4' })
    } finally {
      reopened.close()
    }
  })

  test('two connections interleave 200 progress updates and cancel requests without losing cancellation', t => {
    const path = databasePath(t)
    const db = openDatabase(path)
    const observer = openDatabase(path)
    try {
      new ProjectRepo(db).createProject({ projectId: 'p', title: '任务' })
      const q = new AsyncJobQueue(db)
      const client = new AsyncJobQueue(observer)
      const { jobId } = q.enqueue(seed)
      q.start(jobId)
      assert.throws(() => client.start(jobId))
      assert.equal(client.recoverOrphanRunningJobs(), 0)
      assert.throws(() => client.complete(jobId, '错误的写入者'))
      for (let i = 1; i <= 200; i++) {
        const update = q.updateProgress(jobId, i / 2, String(i))
        if (i > 1) assert.equal(update.cancelRequested, true)
        assert.equal(client.requestCancel(jobId).cancelRequested, true)
      }
      assert.equal(client.get(jobId)?.stageText, '200')
      assert.equal(q.complete(jobId, null).status, 'cancelled')
      assert.throws(() => q.updateProgress(jobId, 12, '迟到的进度'))
      const pending = q.enqueue(seed)
      assert.equal(client.requestCancel(pending.jobId).status, 'cancelled')
      assert.throws(() => q.start(pending.jobId))
      const failed = q.enqueue(seed)
      q.start(failed.jobId)
      assert.equal(q.fail(failed.jobId, '编码失败').errorMessage, '编码失败')
      assert.equal(client.requestCancel(failed.jobId).status, 'failed')
      assert.throws(() => q.enqueue({ ...seed, payload: { invalid: BigInt(1) } }))
    } finally {
      observer.close()
      db.close()
    }
  })

  test('closing and reopening a connection in the same process recovers its unfinished work', t => {
    const path = databasePath(t)
    const db = openDatabase(path)
    try {
      new ProjectRepo(db).createProject({ projectId: 'p', title: '重开' })
      const q = new AsyncJobQueue(db)
      q.start(q.enqueue(seed).jobId)
    } finally {
      db.close()
    }
    const reopened = openDatabase(path)
    try {
      const q = new AsyncJobQueue(reopened)
      assert.equal(q.recoverOrphanRunningJobs(), 1)
      assert.equal(q.list('p')[0]?.status, 'interrupted_recoverable')
    } finally {
      reopened.close()
    }
  })
})
