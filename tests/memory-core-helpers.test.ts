import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildMemoryDigests,
  buildIndexableMemoryBlocks,
  buildMemorySourceRef,
  extractMemoryLinks,
  loadMemoryDocStats,
  parseMemoryDocMeta,
  splitIntoBlocks,
  toMemoryDocHierarchyRow
} from '../src/core/memory.js'
import type { MarkdownMemoryDoc } from '../src/memory/files.js'
import { partialRecord } from './support/partial-shape.js'
import { MemoryScopeInputSchema, normalizeMemoryScope } from '../src/memory/scopes.js'

test('memory helpers split timestamped docs and archive older keyed blocks', () => {
  const doc = partialRecord<MarkdownMemoryDoc>({
    path: 'memory/repo/example.md',
    scope: 'repo',
    projectPath: '/tmp/project',
    content: [
      '## 2026-05-21T00:00:00.000Z',
      '- scope=repo | key=sample | sensitivity=private | importance=2 | topic=agent%2Frouting',
      'Older note.',
      '## 2026-05-22T00:00:00.000Z',
      '- scope=repo | key=sample | sensitivity=public | importance=1',
      'Newer note.'
    ].join('\n'),
    updatedAt: '2026-05-22T00:00:00.000Z',
    sensitivity: 'public'
  })

  const blocks = splitIntoBlocks(doc)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].updatedAt, '2026-05-21T00:00:00.000Z')

  const indexable = buildIndexableMemoryBlocks([doc], new Map())
  assert.equal(indexable.length, 2)
  assert.equal(indexable[0].archived, true)
  assert.equal(indexable[1].archived, false)
  assert.equal(indexable[0].meta.topic, 'agent/routing')
  assert.equal(indexable[0].meta.sensitivity, 'private')
})

test('memory helpers map source metadata, links, stats, and hierarchy rows', () => {
  const meta = parseMemoryDocMeta(
    '- scope=repo | sourceType=task | sourceId=abc | sourcePath=src%2Fcore%2Fservice.ts | sourceLine=42 | confidence=high | evidence_refs=a,b'
  )
  assert.deepEqual(meta.sourceRef, {
    kind: 'task',
    id: 'abc',
    path: 'src/core/service.ts',
    line: 42
  })
  assert.equal(meta.confidence, 'high')
  assert.deepEqual(meta.evidenceRefs, ['a', 'b'])

  assert.deepEqual(buildMemorySourceRef('file', 'id-1', 'README.md', 7), {
    kind: 'file',
    id: 'id-1',
    path: 'README.md',
    line: 7
  })
  assert.deepEqual(extractMemoryLinks('See [[alpha]] and [[beta/topic]].'), ['alpha', 'beta/topic'])

  const stats = loadMemoryDocStats({
    prepare: () => ({
      all: () => [
        { path: 'memory/repo/example.md', accessCount: 3, lastAccessedAt: '2026-05-22T01:00:00.000Z', archived: 1 }
      ]
    })
  })
  assert.deepEqual(stats.get('memory/repo/example.md'), {
    accessCount: 3,
    lastAccessedAt: '2026-05-22T01:00:00.000Z',
    archived: true
  })

  const row = toMemoryDocHierarchyRow({
    id: 12,
    path: 'memory/repo/example.md',
    scope: 'repo',
    projectPath: '/tmp/project',
    sensitivity: 'private',
    importance: 2,
    memoryType: 'decision',
    topic: 'routing',
    content: 'Body'
  })
  assert.equal(row.id, 'doc:12')
  assert.equal(row.title, 'routing')
  assert.equal(row.category, 'decision')
  assert.equal(row.projectPath, '/tmp/project')
})

test('memory metadata parser infers memory type from legacy scope and type fields', () => {
  assert.equal(parseMemoryDocMeta('- scope=task').memoryType, 'task')
  assert.equal(parseMemoryDocMeta('- scope=workspace').memoryType, 'note')
  assert.equal(parseMemoryDocMeta('- scope=lessons').memoryType, 'lesson')
  assert.equal(parseMemoryDocMeta('- scope=preferences | type=upsert').memoryType, 'preference')
  assert.equal(parseMemoryDocMeta('- scope=collaboration | type=status').memoryType, 'status')
  assert.equal(parseMemoryDocMeta('- scope=repo | memoryType=decision | type=note').memoryType, 'decision')
})

test('memory scope aliases map user to preferences', () => {
  assert.equal(normalizeMemoryScope('user'), 'preferences')
  assert.equal(normalizeMemoryScope(' USER '), 'preferences')
  assert.equal(MemoryScopeInputSchema.parse('user'), 'preferences')
})

test('memory helpers build bounded categorized digests', () => {
  const digest = buildMemoryDigests(
    [
      {
        scope: 'preferences',
        key: 'editor',
        path: 'memory/preferences/editor.md',
        updatedAt: '2026-06-01T00:00:00.000Z',
        snippet: '- scope=preferences | key=editor\nPrefer title-first task reports.'
      },
      {
        scope: 'preferences',
        key: 'editor',
        path: 'memory/preferences/editor-older.md',
        updatedAt: '2026-05-31T00:00:00.000Z',
        snippet: 'Older duplicate should be ignored.'
      }
    ],
    [
      {
        scope: 'repo',
        topic: 'style',
        path: 'memory/repo/style.md',
        updatedAt: '2026-06-01T00:00:00.000Z',
        snippet: 'Keep service.ts split slices small and behavior-preserving.'
      },
      {
        scope: 'lessons',
        topic: 'session',
        path: 'memory/lessons/session.md',
        updatedAt: '2026-06-01T00:00:00.000Z',
        snippet: 'Check for concurrent editors before touching shared files.'
      },
      {
        scope: 'collaboration',
        topic: 'codorq',
        path: 'memory/collaboration/wake.md',
        updatedAt: '2026-06-01T00:00:00.000Z',
        snippet: 'Use MCP wake before direct tmux send.'
      }
    ],
    10_000
  )

  assert.deepEqual(digest.preferencesDigest, [
    {
      text: 'editor: Prefer title-first task reports.',
      ref: 'memory/preferences/editor.md'
    }
  ])
  assert.equal(digest.repoRulesDigest[0].text, 'style: Keep service.ts split slices small and behavior-preserving.')
  assert.equal(digest.recentLessonsDigest[0].text, 'session: Check for concurrent editors before touching shared files.')
  assert.equal(digest.workflowRulesDigest[0].text, 'codorq: Use MCP wake before direct tmux send.')
})
