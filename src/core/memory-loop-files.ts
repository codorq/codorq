import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryCandidateRecord } from './memory-candidates.js'
import { listMarkdownMemoryDocs } from '../memory/files.js'
import type { MarkdownMemoryDoc } from '../memory/files.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
/** Explicit apply only: immutable private artifact, then the existing complete markdown index sync. */
export function memoryLoopFiles(paths: { dataDir: string; memoryDir: string; longTermMemoryPath: string }, namespace: string,
  sync: (docs: MarkdownMemoryDoc[]) => Promise<unknown>) {
  function artifact(c: MemoryCandidateRecord, projectPath?: string) {
    const scopeId = hash(JSON.stringify([namespace, c.workspaceId]))
    const name = `${hash(c.id)}.md`
    const directory = join(paths.memoryDir, 'loop', scopeId)
    const path = `memory/loop/${scopeId}/${name}`
    const p = c.metadata?.memoryLoop as { key: string; summary: string }
    const content = `scope=workspace | projectPath=${encodeURIComponent(projectPath || '')} | sensitivity=private | memoryType=lesson | key=loop:${scopeId}:${p.key} | sourceType=memory_candidate | sourceId=${encodeURIComponent(c.id)} | distill_run_id=${c.distillRunId}\n\n${p.summary}\n`
    return { directory, file: join(directory, name), path, content, digest: hash(content) }
  }
  return {
    describe(c: MemoryCandidateRecord, projectPath: string) {
      const { path, content, digest } = artifact(c, projectPath)
      return { path, content, digest }
    },
    async publish(c: MemoryCandidateRecord, projectPath: string) {
      const a = artifact(c, projectPath)
      // No traversal through a substituted root or owned subdirectory.
      for (const directory of [paths.memoryDir, join(paths.memoryDir, 'loop'), a.directory]) {
        if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error('MEMORY_LOOP_SYMLINK')
        mkdirSync(directory, { recursive: true, mode: 0o700 })
      }
      if (existsSync(a.file)) {
        if (lstatSync(a.file).isSymbolicLink() || readFileSync(a.file, 'utf8') !== a.content) throw new Error('MEMORY_LOOP_DOCUMENT_CONFLICT')
      } else writeFileSync(a.file, a.content, { flag: 'wx', mode: 0o600 })
      // Preserve all other indexed files; syncMarkdownDocs replaces its input corpus.
      await sync(listMarkdownMemoryDocs(paths.dataDir, paths.memoryDir, paths.longTermMemoryPath))
      return { path: a.path, digest: a.digest }
    },
    async readPublished(c: MemoryCandidateRecord, projectPath: string) {
      const a = artifact(c, projectPath)
      for (const path of [paths.memoryDir, join(paths.memoryDir, 'loop'), a.directory, a.file]) {
        if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return null
      }
      return readFileSync(a.file, 'utf8') === a.content ? { path: a.path, digest: a.digest } : null
    }
  }
}
