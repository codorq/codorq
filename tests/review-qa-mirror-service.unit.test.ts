import test from 'node:test'
import assert from 'node:assert/strict'
import {
  writeFindingFileMirrorsForTask,
  writeFindingFileMirrorsForTaskAsync,
  writeQaFileMirrorsForTask,
  writeQaFileMirrorsForTaskAsync,
  type ReviewQaMirrorPorts
} from '../src/core/review-qa-mirror-service.js'
import type { ReviewFindingRecord, QaResultRecord } from '../src/core/findings.js'

const finding: ReviewFindingRecord = {
  id: 'finding', workspaceId: 'workspace', taskId: 'task', authorAgentId: 'reviewer',
  severity: 'low', category: 'docs', title: 'title', detail: 'detail', status: 'open',
  createdAt: 'created', updatedAt: 'updated'
}
const result: QaResultRecord = {
  id: 'result', workspaceId: 'workspace', taskId: 'task', agentId: 'qa',
  outcome: 'pass', executedChecks: ['check'], createdAt: 'created'
}
const variants = [
  { kind: 'finding', sync: writeFindingFileMirrorsForTask, async: writeFindingFileMirrorsForTaskAsync },
  { kind: 'qa', sync: writeQaFileMirrorsForTask, async: writeQaFileMirrorsForTaskAsync }
] as const

function harness(kind: 'finding' | 'qa', failAt?: string, failure: unknown = new Error('failed')) {
  const events: string[] = []
  const queries: unknown[] = []
  const writes: unknown[] = []
  const diagnostics: unknown[] = []
  const taskFindings = [finding]
  const openFindings = [{ ...finding, id: 'open', taskId: 'other' }]
  const taskResults = [result]
  const recentResults = [{ ...result, id: 'recent', taskId: 'other' }]
  const observe = (event: string) => {
    events.push(event)
    if (event === failAt) throw failure
  }
  let reads = 0
  const read = (workspaceId: string, options: { taskId?: string }) => {
    queries.push([workspaceId, options])
    observe(`read${++reads}`)
    return options.taskId ? 'task' : 'all'
  }
  const ports: ReviewQaMirrorPorts = {
    generatedAt: () => { observe('clock'); return 'timestamp' },
    baseDir: () => { observe('path'); return '/fake' },
    listReviewFindings: (workspaceId, options) => {
      assert.equal(kind, 'finding')
      return read(workspaceId, options) === 'task' ? taskFindings : openFindings
    },
    listReviewFindingsAsync: async (workspaceId, options) => ports.listReviewFindings(workspaceId, options),
    listQaResults: (workspaceId, options) => {
      assert.equal(kind, 'qa')
      return read(workspaceId, options) === 'task' ? taskResults : recentResults
    },
    listQaResultsAsync: async (workspaceId, options) => ports.listQaResults(workspaceId, options),
    writeFindingMirrors: (path, input) => { writes.push([path, input]); observe('write') },
    writeQaMirrors: (path, input) => { writes.push([path, input]); observe('write') },
    debug: (event, detail) => { diagnostics.push([event, detail]); observe('debug') }
  }
  return { ports, events, queries, writes, diagnostics, taskFindings, openFindings, taskResults, recentResults }
}

for (const variant of variants) {
  for (const mode of ['sync', 'async'] as const) {
    test(`${variant.kind} ${mode}: timestamp, lazy path, raw/100 queries and payload identity`, async () => {
      const h = harness(variant.kind)
      assert.deepEqual(h.events, [])
      await variant[mode](h.ports, 'workspace', 'task')
      assert.deepEqual(h.events, mode === 'sync'
        ? ['clock', 'path', 'read1', 'read2', 'write']
        : ['clock', 'read1', 'read2', 'path', 'write'])
      assert.deepEqual(h.queries, variant.kind === 'finding'
        ? [['workspace', { taskId: 'task', scope: 'raw' }], ['workspace', { status: 'open', scope: 'raw' }]]
        : [['workspace', { taskId: 'task', limit: 100 }], ['workspace', { limit: 100 }]])
      assert.deepEqual(h.writes, [[ '/fake', variant.kind === 'finding'
        ? { workspaceId: 'workspace', taskId: 'task', generatedAt: 'timestamp', taskFindings: h.taskFindings, openFindings: h.openFindings }
        : { workspaceId: 'workspace', taskId: 'task', generatedAt: 'timestamp', taskResults: h.taskResults, recentResults: h.recentResults } ]])
      const payload = (h.writes[0] as [string, Record<string, unknown>])[1]
      assert.equal(payload[variant.kind === 'finding' ? 'taskFindings' : 'taskResults'], variant.kind === 'finding' ? h.taskFindings : h.taskResults)
      assert.deepEqual(h.diagnostics, [])
    })

    for (const stage of ['clock', 'path', 'read1', 'read2', 'write']) {
      test(`${variant.kind} ${mode}: ${stage} failure is swallowed, diagnosed once and never retried`, async () => {
        const h = harness(variant.kind, stage)
        await variant[mode](h.ports, 'workspace', 'task')
        assert.deepEqual(h.diagnostics, [[`${variant.kind}-file-mirror-write-failed`, {
          workspaceId: 'workspace', taskId: 'task', error: 'failed'
        }]])
        const successOrder = mode === 'sync'
          ? ['clock', 'path', 'read1', 'read2', 'write']
          : ['clock', 'read1', 'read2', 'path', 'write']
        const expected = successOrder.slice(0, successOrder.indexOf(stage) + 1)
        // Async reader rejection does not prevent starting its paired read.
        if (mode === 'async' && stage === 'read1') expected.push('read2')
        assert.deepEqual(h.events, [...expected, 'debug'])
        assert.equal(h.writes.length, stage === 'write' ? 1 : 0)
      })
    }

    test(`${variant.kind} ${mode}: non-Error values stringify and logger exceptions propagate`, async () => {
      const h = harness(variant.kind, 'clock', 'plain failure')
      const loggerFailure = new Error('logger failed')
      h.ports.debug = (event, detail) => {
        h.diagnostics.push([event, detail])
        throw loggerFailure
      }
      if (mode === 'sync') {
        assert.throws(() => variant.sync(h.ports, 'workspace', 'task'), (error) => error === loggerFailure)
      } else {
        await assert.rejects(variant.async(h.ports, 'workspace', 'task'), (error) => error === loggerFailure)
      }
      assert.deepEqual(h.diagnostics, [[`${variant.kind}-file-mirror-write-failed`, {
        workspaceId: 'workspace', taskId: 'task', error: 'plain failure'
      }]])
    })
  }

  test(`${variant.kind} async: synchronous first-reader throw prevents the paired call`, async () => {
    const h = harness(variant.kind)
    const fail = () => { h.events.push('throwing read'); throw new Error('sync read') }
    if (variant.kind === 'finding') h.ports.listReviewFindingsAsync = fail
    else h.ports.listQaResultsAsync = fail
    await variant.async(h.ports, 'workspace', 'task')
    assert.deepEqual(h.events, ['clock', 'throwing read', 'debug'])
    assert.deepEqual(h.writes, [])
    assert.deepEqual(h.diagnostics, [[`${variant.kind}-file-mirror-write-failed`, {
      workspaceId: 'workspace', taskId: 'task', error: 'sync read'
    }]])
  })

  test(`${variant.kind} async: both reads start before either settles, path/write wait for both`, async () => {
    const h = harness(variant.kind)
    const release: Array<() => void> = []
    const read = <T>(rows: T[], event: string) => new Promise<T[]>((resolve) => {
      h.events.push(event)
      release.push(() => resolve(rows))
    })
    if (variant.kind === 'finding') {
      h.ports.listReviewFindingsAsync = (_workspaceId, options) => options.taskId
        ? read(h.taskFindings, 'task read') : read(h.openFindings, 'all read')
    } else {
      h.ports.listQaResultsAsync = (_workspaceId, options) => options.taskId
        ? read(h.taskResults, 'task read') : read(h.recentResults, 'all read')
    }
    const pending = variant.async(h.ports, 'workspace', 'task')
    assert.deepEqual(h.events, ['clock', 'task read', 'all read'])
    release[1]()
    await Promise.resolve()
    assert.deepEqual(h.writes, [])
    assert.equal(h.events.includes('path'), false)
    release[0]()
    await pending
    assert.deepEqual(h.events, ['clock', 'task read', 'all read', 'path', 'write'])
    assert.equal(h.writes.length, 1)
  })
}
