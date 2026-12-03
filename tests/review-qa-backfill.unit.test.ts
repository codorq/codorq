import test from 'node:test'
import assert from 'node:assert/strict'
import {
  refreshReviewQaFileMirrorsForWorkspaceAsync as refreshWorkspace,
  refreshReviewQaFileMirrorsAsync as sweep,
  type ReviewQaWorkspaceBackfillPorts,
  type ReviewQaBackfillSweepPorts
} from '../src/core/review-qa-mirror-service.js'
import type { ReviewFindingRecord, QaResultRecord } from '../src/core/findings.js'

const finding = (taskId: string): ReviewFindingRecord => ({
  id: taskId, workspaceId: 'w', taskId, authorAgentId: 'reviewer', severity: 'low',
  category: 'docs', status: 'open', title: 'title', detail: 'detail', createdAt: 't', updatedAt: 't'
})
const result = (taskId: string): QaResultRecord => ({
  id: taskId, workspaceId: 'w', taskId, agentId: 'qa', outcome: 'pass', executedChecks: [], createdAt: 't'
})

function workspaceHarness(failAt?: string, failure: unknown = new Error('failed')) {
  const events: string[] = []
  const diagnostics: unknown[] = []
  const writes: Array<{ kind: string; path: string; input: unknown }> = []
  const allFindings = [finding('b'), finding('a'), finding('b')]
  const openFindings = [finding('open-other')]
  const recentResults = [result('c'), result('b'), result('c')]
  const findingsByTask = { b: [finding('b')], a: [finding('a')] }
  const resultsByTask = { c: [result('c')], b: [result('b')] }
  const observe = (event: string) => {
    events.push(event)
    if (event === failAt) throw failure
  }
  let paths = 0
  const ports: ReviewQaWorkspaceBackfillPorts = {
    generatedAt: () => { observe('clock'); return 'one timestamp' },
    baseDir: () => { observe('path'); return `/base-${++paths}` },
    listReviewFindingsAsync: async (workspaceId, options) => {
      assert.equal(workspaceId, 'w')
      assert.equal(options.scope, 'raw')
      if (options.taskId) {
        assert.deepEqual(options, { taskId: options.taskId, scope: 'raw' })
        observe(`findings:${options.taskId}`)
        return findingsByTask[options.taskId as keyof typeof findingsByTask]
      }
      assert.deepEqual(options, options.status ? { status: 'open', scope: 'raw' } : { scope: 'raw' })
      observe(options.status ? 'open' : 'all')
      return options.status ? openFindings : allFindings
    },
    listQaResultsAsync: async (workspaceId, options) => {
      assert.equal(workspaceId, 'w')
      assert.deepEqual(options, options.taskId ? { taskId: options.taskId, limit: 100 } : { limit: 100 })
      observe(options.taskId ? `qa:${options.taskId}` : 'recent')
      return options.taskId ? resultsByTask[options.taskId as keyof typeof resultsByTask] : recentResults
    },
    writeFindingMirrors: (path, input) => {
      observe(`write finding:${input.taskId}`)
      writes.push({ kind: 'finding', path, input })
    },
    writeQaMirrors: (path, input) => {
      observe(`write qa:${input.taskId}`)
      writes.push({ kind: 'qa', path, input })
    },
    debug: (event, detail) => { diagnostics.push([event, detail()]); observe('debug') }
  }
  return { ports, events, diagnostics, writes, allFindings, openFindings, recentResults, findingsByTask, resultsByTask }
}

const workspaceOrder = [
  'clock', 'all', 'open', 'recent',
  'path', 'findings:b', 'write finding:b', 'path', 'findings:a', 'write finding:a',
  'path', 'qa:c', 'write qa:c', 'path', 'qa:b', 'write qa:b'
]

test('workspace: first-seen unique task order, findings before QA, one timestamp and shared payloads', async () => {
  const h = workspaceHarness()
  assert.deepEqual(h.events, [])
  await refreshWorkspace(h.ports, 'w')
  assert.deepEqual(h.events, workspaceOrder)
  assert.deepEqual(h.writes.map((w) => [w.kind, w.path]), [
    ['finding', '/base-1'], ['finding', '/base-2'], ['qa', '/base-3'], ['qa', '/base-4']
  ])
  assert.deepEqual(h.writes.map((w) => w.input), [
    { workspaceId: 'w', taskId: 'b', generatedAt: 'one timestamp', taskFindings: h.findingsByTask.b, openFindings: h.openFindings },
    { workspaceId: 'w', taskId: 'a', generatedAt: 'one timestamp', taskFindings: h.findingsByTask.a, openFindings: h.openFindings },
    { workspaceId: 'w', taskId: 'c', generatedAt: 'one timestamp', taskResults: h.resultsByTask.c, recentResults: h.recentResults },
    { workspaceId: 'w', taskId: 'b', generatedAt: 'one timestamp', taskResults: h.resultsByTask.b, recentResults: h.recentResults }
  ])
  const first = h.writes[0].input as { taskFindings: ReviewFindingRecord[]; openFindings: ReviewFindingRecord[] }
  const third = h.writes[2].input as { recentResults: QaResultRecord[] }
  assert.equal(first.taskFindings, h.findingsByTask.b)
  assert.equal(first.openFindings, h.openFindings)
  assert.equal(third.recentResults, h.recentResults)
  assert.deepEqual(h.diagnostics, [])
})

test('workspace: all three reads start before settlement; writes wait for all and each task read', async () => {
  const h = workspaceHarness()
  const release: Array<() => void> = []
  let reached!: () => void
  const taskReadStarted = new Promise<void>((resolve) => { reached = resolve })
  const deferred = <T>(event: string, rows: T[]) => new Promise<T[]>((resolve) => {
    h.events.push(event)
    release.push(() => resolve(rows))
    if (event === 'findings:b') reached()
  })
  const originalFindings = h.ports.listReviewFindingsAsync
  h.ports.listReviewFindingsAsync = (id, options) => !options.taskId
    ? deferred(options.status ? 'open' : 'all', options.status ? h.openFindings : h.allFindings)
    : options.taskId === 'b' ? deferred('findings:b', h.findingsByTask.b) : originalFindings(id, options)
  const originalQa = h.ports.listQaResultsAsync
  h.ports.listQaResultsAsync = (id, options) => options.taskId
    ? originalQa(id, options) : deferred('recent', h.recentResults)
  const pending = refreshWorkspace(h.ports, 'w')
  assert.deepEqual(h.events, ['clock', 'all', 'open', 'recent'])
  release[2]()
  release[1]()
  await Promise.resolve()
  assert.equal(h.events.includes('path'), false)
  release[0]()
  await taskReadStarted
  assert.deepEqual(h.events, ['clock', 'all', 'open', 'recent', 'path', 'findings:b'])
  assert.deepEqual(h.writes, [])
  release[3]()
  await pending
  assert.deepEqual(h.events, workspaceOrder)
})

test('workspace: no records means no path/write effects, even with an open aggregate', async () => {
  const h = workspaceHarness()
  h.allFindings.length = 0
  h.recentResults.length = 0
  await refreshWorkspace(h.ports, 'w')
  assert.deepEqual(h.events, ['clock', 'all', 'open', 'recent'])
  assert.deepEqual(h.writes, [])
})

for (const stage of ['clock', 'all', 'open', 'recent', 'path', 'findings:b', 'write finding:b', 'findings:a', 'qa:c', 'write qa:c']) {
  test(`workspace: ${stage} failure stops remaining task projections without retry`, async () => {
    const h = workspaceHarness(stage)
    await refreshWorkspace(h.ports, 'w')
    const prefix = workspaceOrder.slice(0, workspaceOrder.indexOf(stage) + 1)
    if (stage === 'all') prefix.push('open', 'recent')
    if (stage === 'open') prefix.push('recent')
    assert.deepEqual(h.events, [...prefix, 'debug'])
    assert.deepEqual(h.diagnostics, [['review-qa-file-mirror-refresh-failed', { workspaceId: 'w', error: 'failed' }]])
  })
}

test('workspace: synchronous first reader throw prevents later initial reads', async () => {
  const h = workspaceHarness()
  h.ports.listReviewFindingsAsync = () => { h.events.push('sync throw'); throw 'plain failure' }
  await refreshWorkspace(h.ports, 'w')
  assert.deepEqual(h.events, ['clock', 'sync throw', 'debug'])
  assert.deepEqual(h.diagnostics, [['review-qa-file-mirror-refresh-failed', { workspaceId: 'w', error: 'plain failure' }]])
})

test('workspace: logger exception escapes the catch', async () => {
  const h = workspaceHarness('clock')
  const failure = new Error('logger')
  h.ports.debug = () => { throw failure }
  await assert.rejects(refreshWorkspace(h.ports, 'w'), (error) => error === failure)
})

function sweepHarness(states: Record<string, [boolean, boolean]>) {
  const events: string[] = []
  const diagnostics: unknown[] = []
  const ports: ReviewQaBackfillSweepPorts = {
    listWorkspacesAsync: async (options) => {
      assert.deepEqual(options, { includeArchived: false })
      events.push('list')
      return Object.keys(states).map((id) => ({ id }))
    },
    baseDir: () => { events.push('path'); return '/base' },
    findingsDirectory: (base, id) => { assert.equal(base, '/base'); events.push(`finding dir:${id}`); return `${id}/findings` },
    qaDirectory: (base, id) => { assert.equal(base, '/base'); events.push(`qa dir:${id}`); return `${id}/qa` },
    exists: (path) => {
      events.push(`exists:${path}`)
      const [id, kind] = path.split('/')
      return states[id][kind === 'findings' ? 0 : 1]
    },
    refreshWorkspace: async (id) => { events.push(`refresh:${id}`) },
    debug: (event, detail) => { events.push('debug'); diagnostics.push([event, detail()]) }
  }
  return { ports, events, diagnostics }
}

for (const state of [[true, true], [true, false], [false, true], [false, false]] as Array<[boolean, boolean]>) {
  test(`sweep: findings=${state[0]}, qa=${state[1]} preserves short circuit and skips only populated trees`, async () => {
    const h = sweepHarness({ w: state })
    assert.deepEqual(h.events, [])
    await sweep(h.ports)
    const expected = ['list', 'path', 'finding dir:w', 'qa dir:w', 'exists:w/findings']
    if (state[0]) expected.push('exists:w/qa')
    if (!(state[0] && state[1])) expected.push('refresh:w')
    assert.deepEqual(h.events, expected)
    assert.deepEqual(h.diagnostics, [])
  })
}

test('sweep: workspace refreshes await serially in list order', async () => {
  const h = sweepHarness({ b: [false, false], a: [false, false] })
  let release!: () => void
  const waiting = new Promise<void>((resolve) => { release = resolve })
  h.ports.refreshWorkspace = async (id) => { h.events.push(`refresh:${id}`); if (id === 'b') await waiting }
  const pending = sweep(h.ports)
  await Promise.resolve()
  assert.equal(h.events.includes('refresh:b'), true)
  assert.equal(h.events.includes('finding dir:a'), false)
  release()
  await pending
  assert.deepEqual(h.events.filter((e) => e.startsWith('refresh:')), ['refresh:b', 'refresh:a'])
})

for (const stage of ['list', 'path', 'finding dir', 'qa dir', 'exists', 'refresh']) {
  test(`sweep: ${stage} failure stops later workspaces and logs without workspace scope`, async () => {
    const h = sweepHarness({ b: [false, false], a: [false, false] })
    const fail = () => { throw 'plain failure' }
    if (stage === 'list') h.ports.listWorkspacesAsync = fail
    if (stage === 'path') h.ports.baseDir = fail
    if (stage === 'finding dir') h.ports.findingsDirectory = fail
    if (stage === 'qa dir') h.ports.qaDirectory = fail
    if (stage === 'exists') h.ports.exists = fail
    if (stage === 'refresh') h.ports.refreshWorkspace = fail
    await sweep(h.ports)
    assert.equal(h.events.includes('finding dir:a'), false)
    assert.deepEqual(h.diagnostics, [['review-qa-file-mirror-refresh-failed', { error: 'plain failure' }]])
  })
}

test('sweep: workspace-local swallowed failures allow the next workspace; outer logger throws propagate', async () => {
  const h = sweepHarness({ b: [false, false], a: [false, false] })
  const inner = workspaceHarness('clock')
  h.ports.refreshWorkspace = async (id) => { h.events.push(`refresh:${id}`); await refreshWorkspace(inner.ports, id) }
  await sweep(h.ports)
  assert.deepEqual(h.events.filter((e) => e.startsWith('refresh:')), ['refresh:b', 'refresh:a'])
  assert.deepEqual(inner.diagnostics, [
    ['review-qa-file-mirror-refresh-failed', { workspaceId: 'b', error: 'failed' }],
    ['review-qa-file-mirror-refresh-failed', { workspaceId: 'a', error: 'failed' }]
  ])
  assert.deepEqual(h.diagnostics, [])
  const failure = new Error('outer logger')
  h.ports.listWorkspacesAsync = () => { throw new Error('list') }
  h.ports.debug = () => { throw failure }
  await assert.rejects(sweep(h.ports), (error) => error === failure)
})

test('sweep: empty workspace list has no path/probe/refresh effects', async () => {
  const h = sweepHarness({})
  await sweep(h.ports)
  assert.deepEqual(h.events, ['list'])
  assert.deepEqual(h.diagnostics, [])
})

for (const only of ['findings', 'qa'] as const) {
  test(`workspace: ${only}-only data does not synthesize other projections`, async () => {
    const h = workspaceHarness()
    if (only === 'findings') h.recentResults.length = 0
    else h.allFindings.length = 0
    await refreshWorkspace(h.ports, 'w')
    assert.deepEqual(h.writes.map((w) => w.kind), only === 'findings' ? ['finding', 'finding'] : ['qa', 'qa'])
    assert.equal(h.events.filter((e) => e === 'clock').length, 1)
  })
}

for (const helper of ['workspace', 'sweep'] as const) {
  for (const thrownKind of ['object', 'Error'] as const) {
    for (const loggerPresent of [false, true]) {
      test(`${helper}: ${thrownKind} error formatting is skipped without logger and propagates with logger`, async () => {
        let coercions = 0
        let debugCalls = 0
        const conversionFailure = new Error('conversion failed')
        const format = () => { coercions++; throw conversionFailure }
        const thrown = thrownKind === 'object'
          ? { toString: format }
          : Object.defineProperty(new Error('original'), 'message', { get: format })
        const h = workspaceHarness('clock', thrown)
        const outer = sweepHarness({ w: [false, false] })
        outer.ports.listWorkspacesAsync = () => { throw thrown }
        const debug = (_event: string, detail: () => { error: string }) => {
          debugCalls++
          if (loggerPresent) detail()
        }
        h.ports.debug = debug
        outer.ports.debug = debug
        const run = helper === 'workspace' ? () => refreshWorkspace(h.ports, 'w') : () => sweep(outer.ports)
        if (loggerPresent) await assert.rejects(run(), (error) => error === conversionFailure)
        else await run()
        assert.equal(debugCalls, 1)
        assert.equal(coercions, loggerPresent ? 1 : 0)
      })
    }
  }
}

test('absent logger: unformattable workspace error stays best-effort and next workspace proceeds', async () => {
  let coercions = 0
  const thrown = { toString: () => { coercions++; throw new Error('must not format') } }
  const inner = workspaceHarness('clock', thrown)
  inner.ports.debug = () => {}
  const outer = sweepHarness({ b: [false, false], a: [false, false] })
  outer.ports.refreshWorkspace = async (id) => { outer.events.push(`refresh:${id}`); await refreshWorkspace(inner.ports, id) }
  await sweep(outer.ports)
  assert.deepEqual(outer.events.filter((e) => e.startsWith('refresh:')), ['refresh:b', 'refresh:a'])
  assert.deepEqual(outer.diagnostics, [])
  assert.equal(coercions, 0)
})
