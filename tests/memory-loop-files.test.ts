import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryLoopFiles } from '../src/core/memory-loop-files.js'
import type { MemoryCandidateRecord } from '../src/core/memory-candidates.js'

test('explicit apply indexes complete owned corpus, retains provenance and refuses changed bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-loop-'))
  try {
    const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir)
    writeFileSync(join(memoryDir, 'existing.md'), 'preserve existing indexed memory')
    const c = { id: 'candidate', workspaceId: 'ws', distillRunId: 'run', metadata: { memoryLoop: { key: 'retry', summary: 'Use bounded retries.' } } } as unknown as MemoryCandidateRecord
    let corpus: any[] = []
    const io = memoryLoopFiles({ dataDir: dir, memoryDir, longTermMemoryPath: join(dir, 'MEMORY.md') }, 'work', async docs => { corpus = docs })
    const doc = await io.publish(c, '/project/ws')
    assert.equal(corpus.length, 2)
    assert.ok(corpus.find(d => d.path === 'memory/existing.md'))
    const published = corpus.find(d => d.path === doc.path)
    assert.match(published.content, /sourceType=memory_candidate/)
    assert.deepEqual(await io.readPublished(c, '/project/ws'), doc)
    assert.deepEqual(await io.publish(c, '/project/ws'), doc)
    const path = join(dir, doc.path)
    writeFileSync(path, 'changed')
    assert.equal(await io.readPublished(c, '/project/ws'), null)
    await assert.rejects(io.publish(c, '/project/ws'), /DOCUMENT_CONFLICT/)
    assert.equal(readFileSync(path, 'utf8'), 'changed')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('owned publishing directory never follows a substituted symlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-loop-link-'))
  try {
    mkdirSync(join(dir, 'memory')); mkdirSync(join(dir, 'outside'))
    symlinkSync(join(dir, 'outside'), join(dir, 'memory/loop'))
    const io = memoryLoopFiles({ dataDir: dir, memoryDir: join(dir, 'memory'), longTermMemoryPath: join(dir, 'MEMORY.md') }, 'work', async () => {})
    await assert.rejects(io.publish({ id: 'c', workspaceId: 'w', metadata: { memoryLoop: { key: 'k', summary: 's' } } } as any, '/project'), /SYMLINK/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
