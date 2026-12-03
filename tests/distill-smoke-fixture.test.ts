import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { loadConfig } from '../src/config.js'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { listMarkdownMemoryDocs } from '../src/memory/files.js'

const __filename = fileURLToPath(import.meta.url)
const repoRoot = dirname(dirname(__filename))

const ENV_KEYS = [
  'CODORQ_DIR',
  'CODORQ_DB_ENGINE',
  'CODORQ_DISTILL_ENABLED',
  'CODORQ_DISTILL_COMMAND',
  'NODE_ENV'
]

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const original = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  try {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    return await fn()
  } finally {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of original.entries()) {
      if (value !== undefined) process.env[key] = value
    }
  }
}

async function withService<T>(fn: (input: {
  config: ReturnType<typeof loadConfig>
  db: MemoryDb
  service: MemoryService
}) => Promise<T>): Promise<T> {
  const config = loadConfig()
  const db = new MemoryDb(config)
  const service = new MemoryService(db, {
    redactSensitive: config.redactSensitive,
    dataDir: config.dataDir,
    namespace: config.namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    memoryDir: config.memoryDir,
    longTermMemoryPath: config.longTermMemoryPath,
    semantic: { enabled: false }
  } as any)
  await service.init()
  try {
    await service.syncMarkdownDocs(
      listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    )
    return await fn({ config, db, service })
  } finally {
    await db.close()
  }
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--import',
      'tsx',
      join(repoRoot, 'src/index.ts'),
      ...args
    ], {
      cwd: repoRoot,
      env
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

test('distill-run dry-run does not open the SQLite store while status initializes it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-distill-concurrent-'))
  const workspaceId = 'distill-concurrent-ws'
  try {
    await withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_DISTILL_ENABLED: 'true',
      CODORQ_DISTILL_COMMAND: 'echo distill',
      NODE_ENV: 'test'
    }, async () => {
      const [dryRun, status] = await Promise.all([
        runCli(['distill-run', '--workspace', workspaceId, '--scope', 'workspace', '--dry-run', '--force'], process.env),
        runCli(['distill-status', '--workspace', workspaceId, '--scope', 'workspace'], process.env)
      ])

      assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`)
      assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`)
      assert.equal(JSON.parse(dryRun.stdout).dryRun, true)
      assert.equal(JSON.parse(status.stdout).ok, true)
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('distill-run dry-run is safe while an isolated SQLite store is exclusively locked', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-distill-dry-run-lock-'))
  const workspaceId = 'distill-lock-ws'
  const db = new Database(join(dataDir, 'memory.db'))
  db.exec('CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER PRIMARY KEY)')
  db.exec('BEGIN EXCLUSIVE')
  try {
    await withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_DISTILL_ENABLED: 'true',
      CODORQ_DISTILL_COMMAND: 'echo distill',
      NODE_ENV: 'test'
    }, async () => {
      const dryRun = await runCli([
        'distill-run',
        '--workspace',
        workspaceId,
        '--scope',
        'workspace',
        '--dry-run',
        '--force'
      ], process.env)

      assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`)
      assert.equal(JSON.parse(dryRun.stdout).dryRun, true)
    })
  } finally {
    db.exec('ROLLBACK')
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('distill-run can execute an isolated smoke fixture that stages, reviews, applies, and retrieves candidates', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-distill-smoke-'))
  const workspaceId = 'distill-smoke-ws'
  const projectPath = join(dataDir, 'workspace')
  const siblingPath = join(dataDir, 'sibling')
  const command = [
    process.execPath,
    '--import',
    'tsx',
    join(repoRoot, 'src/index.ts'),
    'distill-smoke-fixture',
    '--workspace',
    workspaceId,
    '--project-path',
    projectPath,
    '--sibling-project-path',
    siblingPath
  ].join(' ')

  try {
    await withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_DISTILL_ENABLED: 'true',
      CODORQ_DISTILL_COMMAND: command,
      NODE_ENV: 'test'
    }, async () => {
      await withService(async ({ service }) => {
        await service.upsertWorkspaceAsync({
          id: workspaceId,
          title: 'Distill Smoke Workspace',
          paths: [projectPath],
          primaryPath: projectPath
        })
      })

      const run = spawnSync(process.execPath, [
        '--import',
        'tsx',
        join(repoRoot, 'src/index.ts'),
        'distill-run',
        '--workspace',
        workspaceId,
        '--scope',
        'workspace',
        '--force'
      ], {
        cwd: repoRoot,
        env: process.env,
        encoding: 'utf8'
      })

      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
      assert.match(run.stdout, /distill-run started/)
      assert.match(run.stdout, /distill-smoke-fixture/)
      assert.match(run.stdout, /"workspaceHit": true/)
      assert.match(run.stdout, /"siblingLeak": false/)
      const finalLine = run.stdout.trim().split(/\r?\n/).filter(Boolean).pop()
      assert.ok(finalLine)
      const runSummary = JSON.parse(finalLine)
      assert.equal(runSummary.outputCandidateCount, 2)
      assert.equal(runSummary.outputCandidateIds.length, 2)

      let lastRunId = ''
      let runCandidateIds: string[] = []
      await withService(async ({ service }) => {
        const lastRun = await service.getLastSuccessfulDistillRunAsync(workspaceId)
        assert.ok(lastRun)
        assert.equal(lastRun.workspaceId, workspaceId)
        assert.equal(lastRun.outputCandidateCount, 2)
        lastRunId = lastRun.id

        const runCandidates = await service.listMemoryCandidatesAsync({
          workspaceId,
          distillRunId: lastRun.id
        })
        assert.equal(runCandidates.length, 2)
        assert.ok(runCandidates.every((candidate) => candidate.distillRunId === lastRun.id))
        runCandidateIds = runCandidates.map((candidate) => candidate.id).sort()
        assert.deepEqual(runSummary.outputCandidateIds.sort(), runCandidateIds)

        const accepted = runCandidates.find((candidate) => candidate.status === 'accepted')
        const rejected = runCandidates.find((candidate) => candidate.status === 'rejected')
        assert.ok(accepted)
        assert.ok(rejected)
        assert.ok((accepted.appliedMemoryRefs || []).length > 0)
        assert.equal((accepted.metadata?.curatedApplied as any)?.scope, 'workspace')

        await service.syncMarkdownDocs(
          listMarkdownMemoryDocs(
            (service as any).options.dataDir,
            (service as any).options.memoryDir,
            (service as any).options.longTermMemoryPath
          )
        )

        const workspaceResults = await service.searchMemory('generated candidate isolated evidence', {
          projectPath,
          limit: 10
        })
        const siblingResults = await service.searchMemory('generated candidate isolated evidence', {
          projectPath: siblingPath,
          limit: 10
        })
        assert.ok(workspaceResults.some((result) => result.topic === 'distill-smoke'))
        assert.equal(siblingResults.some((result) => result.topic === 'distill-smoke'), false)
      })

      const status = spawnSync(process.execPath, [
        '--import',
        'tsx',
        join(repoRoot, 'src/index.ts'),
        'distill-status',
        '--workspace',
        workspaceId,
        '--scope',
        'workspace'
      ], {
        cwd: repoRoot,
        env: process.env,
        encoding: 'utf8'
      })

      assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`)
      const statusSummary = JSON.parse(status.stdout)
      assert.equal(statusSummary.activeRun, null)
      assert.equal(statusSummary.latestRun.id, lastRunId)
      assert.equal(statusSummary.latestRun.outputCandidateCount, 2)
      assert.equal(statusSummary.latestRun.stagedOutputCandidateCount, 2)
      assert.deepEqual(statusSummary.latestRun.stagedOutputCandidateIds.sort(), runCandidateIds)
      assert.equal(statusSummary.lastSuccessfulRun.id, lastRunId)
      assert.equal(statusSummary.stagedOutputCandidateCount, 2)
      assert.deepEqual(statusSummary.stagedOutputCandidateIds.sort(), runCandidateIds)
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
