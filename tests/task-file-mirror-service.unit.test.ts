import test from 'node:test'
import assert from 'node:assert/strict'
import {
  writeTaskDetailMirror as sync,
  writeTaskDetailMirrorAsync as asyncMirror,
  type TaskDetailMirrorPorts
} from '../src/core/task-file-mirror-service.js'
import type { TaskRecord, TaskGraphNode } from '../src/core/task-record-types.js'
import type { TaskMirrorInput } from '../src/core/task-file-mirror.js'
import type { SummaryTaskWorkflowRecord } from '../src/core/summary-workflow.js'

type Graph = Parameters<TaskDetailMirrorPorts['queue']>[2]
const task = (id = 't'): TaskRecord => ({
  id, listId: 'list', title: 'title', status: 'ready', priority: 2, complexity: 1,
  createdAt: 'created', updatedAt: 'updated', metadata: { workspaceId: 'w' }
})
const node = (id = 't'): TaskGraphNode => ({ ...task(id), dependsOn: [], blockedBy: [], isReady: true })
const workflow: SummaryTaskWorkflowRecord = {
  summaryTaskId: 't', workspaceId: 'w', workflow: 'delivery', phase: 'execution',
  planStatus: 'approved', executionReady: true, createdAt: 'created', updatedAt: 'updated'
}

function harness(options: { failAt?: string; failure?: unknown; absent?: boolean } = {}) {
  const events: string[] = []
  const diagnostics: unknown[] = []
  const writes: Array<{ base: string; input: TaskMirrorInput }> = []
  const queues: Array<{ workspaceId: string; time: string; graph: Graph }> = []
  const graph: Graph = { tasks: [node()] }
  const reads = { graph: 0, graphAsync: 0, workflow: 0, workflowAsync: 0 }
  const failure = 'failure' in options ? options.failure : new Error('failure')
  const effect = (name: string) => {
    events.push(name)
    if (name === options.failAt) throw failure
  }
  const ports: TaskDetailMirrorPorts = {
    generatedAt: () => { effect('clock'); return 'one-time' },
    baseDir: () => { effect('base'); return '/fake-base' },
    graph: workspaceId => { reads.graph++; effect('graph'); assert.equal(workspaceId, 'w'); return graph },
    graphAsync: async workspaceId => { reads.graphAsync++; effect('graph'); assert.equal(workspaceId, 'w'); return graph },
    workflow: input => { reads.workflow++; effect('workflow'); assert.equal(input.metadata?.workspaceId, 'w'); return workflow },
    workflowAsync: async input => { reads.workflowAsync++; effect('workflow'); assert.equal(input.metadata?.workspaceId, 'w'); return workflow },
    write: (base, input) => { effect('write'); writes.push({ base, input }) },
    queue: (workspaceId, time, input) => { effect('queue'); queues.push({ workspaceId, time, graph: input }) },
    debug: detail => {
      effect('debug')
      if (!options.absent) diagnostics.push(detail())
    }
  }
  return { ports, events, diagnostics, writes, queues, reads, graph }
}

// Each mode uses the same literal oracle; the implementation is never the expected-data source.
for (const [mode, invoke] of [['sync', sync], ['async', asyncMirror]] as const) {
  test(`${mode}: success order, payload identities, single matching reader and shared queue graph/time`, async () => {
    const h = harness()
    const input = task()
    const selected = h.graph.tasks[0]
    await invoke(input, h.ports)
    assert.deepEqual(h.events, ['clock', 'graph', 'base', 'workflow', 'write', 'queue'])
    assert.deepEqual(h.writes[0], { base: '/fake-base', input: {
      workspaceId: 'w', task: input, generatedAt: 'one-time', detail: selected, workflow
    } })
    assert.equal(h.writes[0].input.task, input)
    assert.equal(h.writes[0].input.detail, selected)
    assert.equal(h.writes[0].input.workflow, workflow)
    assert.equal(h.queues[0].graph, h.graph)
    assert.equal(h.queues[0].graph.tasks, h.graph.tasks)
    assert.deepEqual(h.queues, [{ workspaceId: 'w', time: 'one-time', graph: h.graph }])
    assert.deepEqual(h.reads, mode === 'sync'
      ? { graph: 1, graphAsync: 0, workflow: 1, workflowAsync: 0 }
      : { graph: 0, graphAsync: 1, workflow: 0, workflowAsync: 1 })
    assert.deepEqual(h.diagnostics, [])
  })

  test(`${mode}: absent/blank/nonstring workspace exits without effects`, async () => {
    for (const value of [undefined, null, '', '   ', 4, false, {}, []]) {
      const h = harness()
      const input = task()
      input.metadata = value === undefined ? undefined : { workspaceId: value }
      await invoke(input, h.ports)
      assert.deepEqual(h.events, [])
    }
  })

  test(`${mode}: valid whitespace is retained without trimming`, async () => {
    const h = harness()
    const input = task()
    input.metadata = { workspaceId: ' w ' }
    h.ports.graph = workspaceId => { assert.equal(workspaceId, ' w '); return h.graph }
    h.ports.graphAsync = async workspaceId => { assert.equal(workspaceId, ' w '); return h.graph }
    h.ports.workflow = () => null
    h.ports.workflowAsync = async () => null
    await invoke(input, h.ports)
    assert.equal(h.writes[0].input.workspaceId, ' w ')
    assert.equal(h.writes[0].input.workflow, null)
    assert.equal(h.queues[0].workspaceId, ' w ')
  })

  test(`${mode}: first duplicate detail wins; empty and unmatched graph yield undefined`, async () => {
    const h = harness()
    const first = node()
    const second = { ...node(), title: 'second' }
    h.graph.tasks = [node('other'), first, second]
    await invoke(task(), h.ports)
    assert.equal(h.writes[0].input.detail, first)
    for (const tasks of [[], [node('other')]]) {
      const empty = harness()
      empty.graph.tasks = tasks
      await invoke(task(), empty.ports)
      assert.equal(empty.writes[0].input.detail, undefined)
      assert.equal(empty.queues.length, 1)
    }
  })

  const failures = [
    ['clock', ['clock', 'debug']],
    ['graph', ['clock', 'graph', 'debug']],
    ['base', ['clock', 'graph', 'base', 'debug']],
    ['workflow', ['clock', 'graph', 'base', 'workflow', 'debug']],
    ['write', ['clock', 'graph', 'base', 'workflow', 'write', 'debug']],
    ['queue', ['clock', 'graph', 'base', 'workflow', 'write', 'queue', 'debug']]
  ] as const
  for (const [failAt, expected] of failures) {
    test(`${mode}: ${failAt} failure stops at exact prefix and materializes diagnostic`, async () => {
      const h = harness({ failAt, failure: new Error('literal-error') })
      await invoke(task(), h.ports)
      assert.deepEqual(h.events, [...expected])
      assert.deepEqual(h.diagnostics, [{ taskId: 't', error: 'literal-error' }])
      assert.equal(h.writes.length, failAt === 'queue' ? 1 : 0)
      assert.equal(h.queues.length, 0)
    })
  }

  test(`${mode}: graph tasks getter failure is caught before path/workflow`, async () => {
    const h = harness()
    Object.defineProperty(h.graph, 'tasks', { get: () => { h.events.push('find'); throw new Error('find-error') } })
    await invoke(task(), h.ports)
    assert.deepEqual(h.events, ['clock', 'graph', 'find', 'debug'])
    assert.deepEqual(h.diagnostics, [{ taskId: 't', error: 'find-error' }])
  })

  for (const kind of ['id', 'message', 'coercion'] as const) {
    test(`${mode}: absent logger skips ${kind} diagnostic getter/coercion`, async () => {
      const input = task()
      let touched = 0
      const fail = () => { touched++; throw new Error('must stay lazy') }
      let failure: unknown = new Error('graph-error')
      if (kind === 'id') Object.defineProperty(input, 'id', { get: fail })
      if (kind === 'message') Object.defineProperty(failure, 'message', { get: fail })
      if (kind === 'coercion') failure = { toString: fail }
      const h = harness({ failAt: 'graph', failure, absent: true })
      await invoke(input, h.ports)
      assert.equal(touched, 0)
      assert.deepEqual(h.events, ['clock', 'graph', 'debug'])
      assert.deepEqual(h.diagnostics, [])
    })
  }

  test(`${mode}: non-Error failures preserve String conversion including null`, async () => {
    for (const [failure, expected] of [[null, 'null'], ['raw', 'raw'], [7, '7']] as const) {
      const h = harness({ failAt: 'graph', failure })
      await invoke(task(), h.ports)
      assert.deepEqual(h.diagnostics, [{ taskId: 't', error: expected }])
    }
  })

  test(`${mode}: logger lookup precedes payload id/message evaluation`, async () => {
    const input = task()
    const failure = new Error('original')
    const h = harness({ failAt: 'graph', failure })
    Object.defineProperty(input, 'id', { get: () => { h.events.push('id'); return 't' } })
    Object.defineProperty(failure, 'message', { get: () => { h.events.push('message'); return 'literal' } })
    // Models the actual facade optional-call boundary; leaf-only tests do not execute the facade.
    const options = { get runtimeLogger() {
      h.events.push('logger')
      return { get debug() {
        h.events.push('method')
        return (_category: string, _event: string, detail: unknown) => { h.events.push('sink'); h.diagnostics.push(detail) }
      } }
    } }
    h.ports.debug = detail => options.runtimeLogger?.debug('memory-service', 'task-file-mirror-write-failed', detail())
    await invoke(input, h.ports)
    assert.deepEqual(h.events, ['clock', 'graph', 'logger', 'method', 'id', 'message', 'sink'])
    assert.deepEqual(h.diagnostics, [{ taskId: 't', error: 'literal' }])
  })

  for (const kind of ['logger', 'id', 'message', 'coercion'] as const) {
    test(`${mode}: present logger ${kind} error propagates exact object`, async () => {
      const expected = new Error('diagnostic-error')
      const input = task()
      let failure: unknown = new Error('graph-error')
      if (kind === 'id') Object.defineProperty(input, 'id', { get: () => { throw expected } })
      if (kind === 'message') Object.defineProperty(failure, 'message', { get: () => { throw expected } })
      if (kind === 'coercion') failure = { toString: () => { throw expected } }
      const h = harness({ failAt: 'graph', failure })
      if (kind === 'logger') h.ports.debug = () => { throw expected }
      if (mode === 'sync') assert.throws(() => sync(input, h.ports), error => error === expected)
      else await assert.rejects(asyncMirror(input, h.ports), error => error === expected)
      assert.equal(h.writes.length, 0)
      assert.equal(h.queues.length, 0)
    })
  }

  test(`${mode}: deeply frozen records/graph are unchanged`, async () => {
    const h = harness()
    const input = task()
    Object.freeze(input.metadata)
    Object.freeze(input)
    for (const entry of h.graph.tasks) {
      Object.freeze(entry.dependsOn); Object.freeze(entry.blockedBy); Object.freeze(entry.metadata); Object.freeze(entry)
    }
    Object.freeze(h.graph.tasks); Object.freeze(h.graph)
    const before = JSON.stringify({ input, graph: h.graph })
    await invoke(input, h.ports)
    assert.equal(JSON.stringify({ input, graph: h.graph }), before)
    assert.equal(h.writes[0].input.task, input)
    assert.equal(h.queues[0].graph, h.graph)
  })

  test(`${mode}: synchronous queue result is not assimilated or inspected`, async () => {
    const h = harness()
    let thenReads = 0
    h.ports.queue = () => {
      h.events.push('queue')
      return Object.defineProperty({}, 'then', { get: () => { thenReads++; throw new Error('not awaited') } })
    }
    await invoke(task(), h.ports)
    assert.deepEqual(h.events, ['clock', 'graph', 'base', 'workflow', 'write', 'queue'])
    assert.equal(thenReads, 0)
    assert.deepEqual(h.diagnostics, [])
  })
}

test('metadata getter before try throws synchronously and rejects asynchronously without logging', async () => {
  const expected = new Error('metadata-error')
  const input = task()
  Object.defineProperty(input, 'metadata', { get: () => { throw expected } })
  const h = harness()
  assert.throws(() => sync(input, h.ports), error => error === expected)
  let result: Promise<void> | undefined
  assert.doesNotThrow(() => { result = asyncMirror(input, h.ports) })
  await assert.rejects(result!, error => error === expected)
  assert.deepEqual(h.events, [])
})

test('async graph then workflow resolve manually; base precedes workflow suspension and queue follows write', async () => {
  const h = harness()
  let releaseGraph!: (value: Graph) => void
  let releaseWorkflow!: (value: SummaryTaskWorkflowRecord) => void
  h.ports.graphAsync = () => { h.events.push('graph'); return new Promise(resolve => { releaseGraph = resolve }) }
  h.ports.workflowAsync = () => { h.events.push('workflow'); return new Promise(resolve => { releaseWorkflow = resolve }) }
  const pending = asyncMirror(task(), h.ports)
  assert.deepEqual(h.events, ['clock', 'graph'])
  releaseGraph(h.graph)
  await Promise.resolve()
  assert.deepEqual(h.events, ['clock', 'graph', 'base', 'workflow'])
  assert.equal(h.writes.length, 0)
  releaseWorkflow(workflow)
  await pending
  assert.deepEqual(h.events, ['clock', 'graph', 'base', 'workflow', 'write', 'queue'])
})

for (const [mode, invoke] of [['sync', sync], ['async', asyncMirror]] as const) {
  test(`${mode}: facade-style closures resolve methods before argument getters`, async () => {
    const h = harness()
    const input = task()
    const tasks: TaskGraphNode[] = []
    Object.defineProperty(input, 'id', { get: () => { h.events.push('id'); return 't' } })
    Object.defineProperty(input, 'metadata', { get: () => { h.events.push('metadata'); return { workspaceId: 'w' } } })
    Object.defineProperty(h.graph, 'tasks', { get: () => { h.events.push('tasks'); return tasks } })
    const host = {
      get workflow() {
        h.events.push('workflowMethod')
        return (id: string, metadata?: Record<string, unknown>) => {
          h.events.push('workflowCall')
          assert.equal(id, 't'); assert.equal(metadata?.workspaceId, 'w')
          return workflow
        }
      },
      get queue() {
        h.events.push('queueMethod')
        return (workspaceId: string, time: string, inputTasks: TaskRecord[]) => {
          h.events.push('queueCall')
          assert.equal(workspaceId, 'w'); assert.equal(time, 'one-time'); assert.equal(inputTasks, tasks)
        }
      }
    }
    h.ports.workflow = inputTask => host.workflow(inputTask.id, inputTask.metadata)
    h.ports.workflowAsync = async inputTask => host.workflow(inputTask.id, inputTask.metadata)
    h.ports.queue = (workspaceId, time, graph) => host.queue(workspaceId, time, graph.tasks)
    await invoke(input, h.ports)
    assert.deepEqual(h.events, ['metadata', 'clock', 'graph', 'tasks', 'base',
      'workflowMethod', 'id', 'metadata', 'workflowCall', 'write', 'queueMethod', 'tasks', 'queueCall'])
  })

  test(`${mode}: optional logger getter absence suppresses thunk; getter failure propagates first`, async () => {
    const h = harness({ failAt: 'graph' })
    const input = task()
    const expected = new Error('logger-getter')
    Object.defineProperty(input, 'id', { get: () => { throw new Error('payload must stay lazy') } })
    const absent: { readonly logger?: { debug(value: unknown): void } } = {
      get logger() { h.events.push('logger'); return undefined }
    }
    h.ports.debug = detail => absent.logger?.debug(detail())
    await invoke(input, h.ports)
    assert.deepEqual(h.events, ['clock', 'graph', 'logger'])
    const throws: { readonly logger?: { debug(value: unknown): void } } = {
      get logger(): never { throw expected }
    }
    h.ports.debug = detail => throws.logger?.debug(detail())
    if (mode === 'sync') assert.throws(() => sync(input, h.ports), error => error === expected)
    else await assert.rejects(asyncMirror(input, h.ports), error => error === expected)
  })
}
