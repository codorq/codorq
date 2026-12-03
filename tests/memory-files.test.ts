import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CuratedMemoryBudgetError,
  appendDailyMemoryEntry,
  ensureMemoryFiles,
  listMarkdownMemoryDocs,
  readCuratedMemoryLayer,
  readMemorySlice,
  upsertCuratedMemoryEntry
} from '../src/memory/files.js'

function isoDateNow(): string {
  return new Date().toISOString().slice(0, 10)
}

function withTempMemoryDir(run: (paths: {
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
}) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'memorybridge-files-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  try {
    ensureMemoryFiles(memoryDir, longTermMemoryPath)
    run({ dataDir, memoryDir, longTermMemoryPath })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('memory_get daily alias resolves to memory/task/<today>.md without creating a stub', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const today = isoDateNow()
    const target = join(memoryDir, 'task', `${today}.md`)
    assert.equal(existsSync(target), false)

    const out = readMemorySlice(
      dataDir,
      memoryDir,
      longTermMemoryPath,
      'daily.md'
    )
    assert.equal(out, null)
    assert.equal(existsSync(target), false)
  })
})

test('task memory appends create typed content and skip empty notes', () => {
  withTempMemoryDir(({ memoryDir }) => {
    const today = isoDateNow()
    const target = join(memoryDir, 'task', `${today}.md`)

    const skipped = appendDailyMemoryEntry(memoryDir, {
      scope: 'task',
      note: '   '
    })
    assert.equal(skipped.path, target)
    assert.equal(skipped.skipped, true)
    assert.equal(existsSync(target), false)

    const appended = appendDailyMemoryEntry(memoryDir, {
      scope: 'task',
      note: 'Implemented the writer guard.'
    })
    assert.equal(appended.path, target)

    const content = readFileSync(target, 'utf-8')
    assert.match(content, /scope=task/)
    assert.match(content, /memoryType=task/)
    assert.match(content, /Implemented the writer guard\./)
  })
})

test('collaboration status with projectPath writes and indexes a project-scoped doc', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const projectPath = '/tmp/codorq-project'
    const projectKey = Buffer.from(projectPath, 'utf-8').toString('base64url')
    const target = join(memoryDir, 'collaboration', `${projectKey}.md`)

    const appended = appendDailyMemoryEntry(memoryDir, {
      scope: 'collaboration',
      projectPath,
      note: 'cx checked in',
      type: 'status',
      memoryType: 'status'
    })
    assert.equal(appended.path, target)

    const content = readFileSync(target, 'utf-8')
    assert.match(content, /scope=collaboration/)
    assert.match(content, /project=\/tmp\/codorq-project/)
    assert.match(content, /memoryType=status/)

    const docs = listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath)
    const doc = docs.find((item) => item.path === `memory/collaboration/${projectKey}.md`)
    assert.ok(doc)
    assert.equal(doc.scope, 'collaboration')
    assert.equal(doc.projectPath, projectPath)

    const legacy = appendDailyMemoryEntry(memoryDir, {
      scope: 'collaboration',
      note: 'global collaboration status'
    })
    assert.equal(legacy.path, join(memoryDir, 'global', 'index.md'))
  })
})

test('compatibility scopes with projectPath write to project-scoped docs', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const projectPath = '/tmp/codorq-project'
    const projectKey = Buffer.from(projectPath, 'utf-8').toString('base64url')
    const scopes = ['repo', 'preferences', 'insights', 'lessons', 'session'] as const

    for (const scope of scopes) {
      const appended = appendDailyMemoryEntry(memoryDir, {
        scope,
        projectPath,
        note: `${scope} project scoped note`
      })
      assert.equal(appended.path, join(memoryDir, scope, `${projectKey}.md`))
    }

    const docs = listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath)
    for (const scope of scopes) {
      const doc = docs.find((item) => item.path === `memory/${scope}/${projectKey}.md`)
      assert.ok(doc, `${scope} doc should be indexed`)
      assert.equal(doc.scope, scope)
      assert.equal(doc.projectPath, projectPath)
    }
  })
})

test('memory_get returns full relative path for nested session files', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const customDate = '2026-02-27'
    const target = join(memoryDir, 'task', `${customDate}.md`)
    writeFileSync(target, 'line one\nline two\n', 'utf-8')
    const out = readMemorySlice(
      dataDir,
      memoryDir,
      longTermMemoryPath,
      `memory/task/${customDate}.md`,
      1,
      2
    )
    assert.ok(out)
    assert.equal(out.path, `memory/task/${customDate}.md`)
    assert.equal(out.content, 'line one\nline two')
  })
})

test('memory_get rejects non-memory paths', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const out = readMemorySlice(
      dataDir,
      memoryDir,
      longTermMemoryPath,
      'channel-events/2026-03-02.jsonl'
    )
    assert.equal(out, null)
  })
})

test('curated memory writes enforce a hard budget with current-entry diagnostics', () => {
  withTempMemoryDir(({ memoryDir }) => {
    const layer = upsertCuratedMemoryEntry(memoryDir, {
      scope: 'global',
      budgetChars: 340,
      key: 'routing-rule',
      value: 'Keep coordination state in Codorq tasks.',
      topic: 'workflow',
      sourceRef: { kind: 'memory_candidate', id: 'candidate-1' }
    })

    assert.equal(layer.scope, 'global')
    assert.equal(layer.overBudget, false)
    assert.match(layer.content, /budgetChars=340/)
    assert.match(layer.content, /utilization=/)
    assert.match(layer.content, /## routing-rule/)

    assert.throws(
      () => upsertCuratedMemoryEntry(memoryDir, {
        scope: 'global',
        budgetChars: 340,
        key: 'large-rule',
        value: 'x'.repeat(200)
      }),
      (error) => {
        assert.ok(error instanceof CuratedMemoryBudgetError)
        assert.deepEqual(error.entryKeys, ['routing-rule'])
        assert.match(error.message, /Consolidate or replace existing entries/)
        return true
      }
    )
  })
})

test('curated memory budget accounts for injected utilization header', () => {
  withTempMemoryDir(({ memoryDir }) => {
    assert.throws(
      () => upsertCuratedMemoryEntry(memoryDir, {
        scope: 'global',
        budgetChars: 180,
        key: 'near-budget',
        value: 'x'.repeat(120)
      }),
      (error) => {
        assert.ok(error instanceof CuratedMemoryBudgetError)
        assert.equal(error.attemptedChars > error.budgetChars, true)
        return true
      }
    )

    const layer = upsertCuratedMemoryEntry(memoryDir, {
      scope: 'global',
      budgetChars: 340,
      key: 'fits-with-header',
      value: 'x'.repeat(100)
    })
    assert.equal(layer.overBudget, false)
    assert.equal(layer.content.length <= layer.budgetChars, true)
    assert.match(layer.content, /bodyChars=/)
  })
})

test('curated workspace index is injected without topic sub-documents', () => {
  withTempMemoryDir(({ dataDir, memoryDir, longTermMemoryPath }) => {
    const projectPath = '/tmp/project-a'
    const layer = upsertCuratedMemoryEntry(memoryDir, {
      scope: 'workspace',
      projectPath,
      budgetChars: 500,
      key: 'navigation',
      value: 'See memory/curated/workspace/topics/architecture.md for details.'
    })
    assert.match(layer.path, /^memory\/curated\/workspace\//)

    const topicPath = layer.path.replace(/index\.md$/, 'topics/architecture.md')
    const fullTopicPath = join(dataDir, topicPath)
    mkdirSync(dirname(fullTopicPath), { recursive: true })
    writeFileSync(fullTopicPath, '# Architecture\n\nLarge detail.', 'utf-8')

    const bootstrapLayer = readCuratedMemoryLayer(memoryDir, {
      scope: 'workspace',
      projectPath,
      budgetChars: 500
    })
    assert.ok(bootstrapLayer)
    assert.match(bootstrapLayer.content, /See memory\/curated\/workspace\/topics\/architecture\.md/)
    assert.doesNotMatch(bootstrapLayer.content, /Large detail/)

    const topic = readMemorySlice(dataDir, memoryDir, longTermMemoryPath, topicPath)
    assert.ok(topic)
    assert.match(topic.content, /Large detail/)

    const docs = listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath)
    const indexedLayer = docs.find((doc) => doc.path === layer.path)
    assert.ok(indexedLayer)
    assert.equal(indexedLayer.scope, 'workspace')
    assert.equal(indexedLayer.projectPath, projectPath)
  })
})
