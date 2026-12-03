import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureMemoryFiles } from '../src/memory/files.js'
import { syncClaudeMemoryMarkdown } from '../src/ingest/claude-memory.js'

function withTempDirs(run: (ctx: {
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
  projectPath: string
  claudeDir: string
}) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-claude-sync-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const projectPath = join(dataDir, 'workspace')
  const claudeDir = join(dataDir, 'claude-home')
  try {
    mkdirSync(projectPath, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })
    ensureMemoryFiles(memoryDir, longTermMemoryPath)
    run({ dataDir, memoryDir, longTermMemoryPath, projectPath, claudeDir })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('sync-claude-memory writes managed blocks for global and project docs', () => {
  withTempDirs(({ memoryDir, projectPath, claudeDir }) => {
    mkdirSync(join(claudeDir, 'rules'), { recursive: true })
    writeFileSync(
      join(claudeDir, 'CLAUDE.md'),
      '# global\n@./rules/base.md\n',
      'utf-8'
    )
    writeFileSync(join(claudeDir, 'rules', 'base.md'), 'Always run tests.\n', 'utf-8')

    mkdirSync(join(projectPath, '.claude', 'rules'), { recursive: true })
    writeFileSync(join(projectPath, 'CLAUDE.md'), '# project\nUse feature flags.\n', 'utf-8')
    writeFileSync(join(projectPath, '.claude', 'rules', 'review.md'), 'Review for regressions.\n', 'utf-8')

    const claudeProjectKey = projectPath.replaceAll('\\', '/').replaceAll('/', '-')
    const claudeProjectMemoryDir = join(claudeDir, 'projects', claudeProjectKey, 'memory')
    mkdirSync(claudeProjectMemoryDir, { recursive: true })
    writeFileSync(join(claudeProjectMemoryDir, 'MEMORY.md'), 'Local project memory.\n', 'utf-8')

    const result = syncClaudeMemoryMarkdown({
      memoryDir,
      projectPath,
      claudeDir
    })

    assert.ok(result.globalDoc)
    assert.ok(result.projectDoc)
    assert.equal(result.totals.resolvedImports, 1)
    assert.equal(result.totals.missingImports, 0)

    const globalDoc = readFileSync(join(memoryDir, 'global/index.md'), 'utf-8')
    assert.match(globalDoc, /codorq:claude-memory-sync-global:start/)
    assert.match(globalDoc, /Always run tests/)

    const repoFile = `${Buffer.from(projectPath, 'utf-8').toString('base64url')}.md`
    const repoDoc = readFileSync(join(memoryDir, 'workspace', repoFile), 'utf-8')
    assert.match(repoDoc, /codorq:claude-memory-sync-project:start/)
    assert.match(repoDoc, /Use feature flags/)
    assert.match(repoDoc, /Local project memory/)
  })
})

test('sync-claude-memory can skip user memory', () => {
  withTempDirs(({ memoryDir, projectPath, claudeDir }) => {
    writeFileSync(join(projectPath, 'CLAUDE.md'), 'Project only.\n', 'utf-8')
    writeFileSync(join(claudeDir, 'CLAUDE.md'), 'Should be skipped.\n', 'utf-8')

    const result = syncClaudeMemoryMarkdown({
      memoryDir,
      projectPath,
      claudeDir,
      includeUser: false
    })

    assert.equal(result.globalDoc, null)
    assert.ok(result.projectDoc)

    const globalDoc = readFileSync(join(memoryDir, 'global/index.md'), 'utf-8')
    assert.doesNotMatch(globalDoc, /claude-memory-sync-global:start/)
  })
})
