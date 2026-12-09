import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import type { SearchResult } from '../src/core/memory-search.js'
import { appendDailyMemoryEntry, ensureMemoryFiles, listMarkdownMemoryDocs, readMemorySlice } from '../src/memory/files.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 7edcaa49: the documented handoff reference after memory_upsert (docs/user/TOOLS_REFERENCE.md).
// memory_upsert appends through appendDailyMemoryEntry, re-indexes listMarkdownMemoryDocs and returns
// { ok: true, path } with the appended file's path; these tests drive the same calls.
const projectPath = '/tmp/codorq-project'
const projectFile = `memory/preferences/${Buffer.from(projectPath, 'utf-8').toString('base64url')}.md`

interface Upsert { key: string, value: string, topic?: string }

async function withMemory(run: (memory: {
  dataDir: string
  upsert: (entry: Upsert) => Promise<string>
  search: (query: string, options?: { includeArchived?: boolean, policy?: 'wide' }) => Promise<SearchResult[]>
  get: (path: string) => ReturnType<typeof readMemorySlice>
}) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-upsert-ref-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  try {
    ensureMemoryFiles(memoryDir, longTermMemoryPath)
    const service = new MemoryService(await createTestMemoryDb(), {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
    })
    const upsert = async ({ key, value, topic }: Upsert) => {
      // Entries are ordered by their written timestamp; keep successive writes in distinct milliseconds.
      await new Promise(resolve => setTimeout(resolve, 5))
      const { path } = appendDailyMemoryEntry(memoryDir, {
        scope: 'preferences', projectPath, key, note: value, type: 'upsert', memoryType: 'preference', topic
      })
      await service.syncMarkdownDocs(listMarkdownMemoryDocs(dataDir, memoryDir, longTermMemoryPath))
      return path
    }
    await run({
      dataDir,
      upsert,
      search: (query, options = {}) => service.searchMemory(query, { scope: 'preferences', projectPath, ...options }),
      get: path => readMemorySlice(dataDir, memoryDir, longTermMemoryPath, path)
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// The documented selection rule: the result whose key equals the handed-over key and is not archived.
const handedOver = (results: SearchResult[], key: string) => results.filter(result => result.key === key && !result.archived)

// The documented file read: the last block whose meta line names the key holds its newest value.
function newestNoteInFile(content: string, key: string): string | undefined {
  const blocks = content.split(/\n(?=## )/).filter(block => block.includes(`key=${key} `) || block.includes(`key=${key}\n`))
  return blocks.at(-1)?.match(/^- note: (.*)$/m)?.[1]
}

test('the path memory_upsert returns names the shared scope file, not one entry', async () => {
  await withMemory(async ({ dataDir, upsert, get }) => {
    const first = await upsert({ key: 'review.handoff-format', value: 'findings first, then verdict' })
    const other = await upsert({ key: 'review.other', value: 'unrelated preference' })
    assert.equal(first, other, 'every entry of one scope and project shares the file')
    assert.equal(first, join(dataDir, projectFile), 'the returned path is absolute')
    assert.equal(get(first), null, 'memory_get refuses the absolute path as returned')
    assert.equal(get(projectFile)?.path, projectFile, 'memory_get reads the path relative to the data directory')
  })
})

test('search by key returns the newest value of that key, never an older one', async () => {
  await withMemory(async ({ upsert, search, get }) => {
    await upsert({ key: 'review.handoff-format', value: 'findings first, then verdict' })
    await upsert({ key: 'review.other', value: 'unrelated preference' })
    await upsert({ key: 'review.handoff-format', value: 'verdict first, then findings' })

    for (const options of [{}, { includeArchived: true }, { policy: 'wide' as const }]) {
      const results = await search('review.handoff-format', options)
      const hits = results.filter(result => result.key === 'review.handoff-format')
      assert.equal(hits.length, 1, `one result for the key with ${JSON.stringify(options)}`)
      assert.equal(hits[0].archived, false)
      assert.match(hits[0].snippet ?? '', /- note: verdict first, then findings/)
      assert.equal(hits[0].path, `${projectFile}#2`, 'the result names the file and the entry block')
    }

    const [hit] = handedOver(await search('review.handoff-format'), 'review.handoff-format')
    const file = get((hit.path ?? '').split('#')[0])
    assert.ok(file)
    assert.equal(newestNoteInFile(file.content, 'review.handoff-format'), 'verdict first, then findings')
    assert.equal(get(hit.path ?? ''), null, 'memory_get takes the file path without the #block suffix')
  })
})

test('search is full text: other keys can match, and the key-equality rule selects the entry', async () => {
  await withMemory(async ({ upsert, search }) => {
    await upsert({ key: 'review.handoff', value: 'short handoff notes' })
    await upsert({ key: 'review.handoff-format', value: 'verdict first, then findings' })
    await upsert({ key: 'team.notes', value: 'see review.handoff for the agreed handoff' })

    const results = await search('review.handoff')
    const otherKeys = results.map(result => result.key).filter(key => key !== 'review.handoff')
    assert.ok(otherKeys.length > 0, 'a prefix key or a note mentioning the key also matches')
    const hits = handedOver(results, 'review.handoff')
    assert.equal(hits.length, 1)
    assert.match(hits[0].snippet ?? '', /- note: short handoff notes/)
  })
})

test('a newer entry with the same type and topic hides the entry from search; the file still holds it', async () => {
  await withMemory(async ({ upsert, search, get }) => {
    await upsert({ key: 'review.handoff', value: 'short handoff notes' })
    await upsert({ key: 'review.handoff-format', value: 'verdict first, then findings', topic: 'review' })
    await upsert({ key: 'review.tone', value: 'review.handoff-format applies to every review', topic: 'review' })

    assert.equal(handedOver(await search('review.handoff-format'), 'review.handoff-format').length, 0)
    const file = get(projectFile)
    assert.ok(file)
    assert.equal(newestNoteInFile(file.content, 'review.handoff-format'), 'verdict first, then findings')
    assert.equal(newestNoteInFile(file.content, 'review.handoff'), 'short handoff notes', 'a later prefix-key block is not the key')
  })
})
