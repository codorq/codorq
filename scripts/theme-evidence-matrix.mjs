/**
 * Rebuild the complete, isolated browser-evidence matrix for task a0744280.
 *
 * The output is staged outside the published evidence directory.  Only a fully validated
 * matrix replaces docs/evidence/a0744280/browser, so interrupted runs cannot leave a manifest
 * that mixes fresh records with screenshots from a prior run.
 */
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Avoid colliding with an operator's ad-hoc preview on the documented 4195 port. Callers may
// still pin a port when they need to inspect the run live.
const port = Number(process.env.CODORQ_THEME_EVIDENCE_PORT || 4300 + (process.pid % 1000))
const publishedDir = resolve(process.env.CODORQ_THEME_EVIDENCE_DIR || join(root, 'docs/evidence/a0744280/browser'))
const stagedDir = mkdtempSync(join(tmpdir(), 'codorq-theme-evidence-'))
const baseUrl = `http://127.0.0.1:${port}/app`
const command = 'npm run theme:evidence-matrix'
const variants = [
  { fixture: 'populated', variant: 'populated', count: 24 },
  { fixture: 'empty', variant: 'empty', count: 24 },
  { fixture: 'populated', variant: 'disabled', count: 24 },
  { fixture: 'populated', variant: 'readonly', count: 24 },
  { fixture: 'populated', variant: 'warning', count: 24 },
  { fixture: 'empty', variant: 'loading', count: 4 },
  { fixture: 'empty', variant: 'error', count: 4 }
]

function run(commandName, args, env = process.env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(commandName, args, { cwd: root, env, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun()
      else reject(new Error(`${commandName} ${args.join(' ')} exited ${code ?? signal}`))
    })
  })
}

async function waitForPreview() {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseUrl)
      if (response.ok) return
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 150))
  }
  throw new Error(`Theme evidence preview did not become ready at ${baseUrl}`)
}

async function withPreview(fixture, runAudit) {
  const preview = spawn(process.execPath, ['--import', 'tsx', 'scripts/theme-evidence-preview.ts', '--port', String(port), '--state', fixture], {
    cwd: root,
    env: process.env,
    stdio: 'inherit'
  })
  const exited = new Promise((resolveExit, rejectExit) => {
    preview.once('error', rejectExit)
    preview.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  try {
    await Promise.race([
      waitForPreview(),
      exited.then(({ code, signal }) => Promise.reject(new Error(`Theme evidence preview exited ${code ?? signal} before it became ready`)))
    ])
    await runAudit()
  } finally {
    preview.kill('SIGINT')
    await exited
  }
}

function validateMatrix() {
  const manifestPath = join(stagedDir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error('Matrix did not write a manifest')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.command !== command) throw new Error(`Unexpected manifest command: ${manifest.command}`)
  const expectedCaptures = variants.reduce((sum, entry) => sum + entry.count, 0)
  if (manifest.records.length !== expectedCaptures || manifest.totals.captures !== expectedCaptures) {
    throw new Error(`Expected ${expectedCaptures} captures, received ${manifest.records.length}`)
  }
  if (manifest.totals.contrastFailures !== 0) throw new Error(`Contrast failures: ${manifest.totals.contrastFailures}`)
  for (const entry of variants) {
    const records = manifest.records.filter((record) => record.state === `${entry.variant}+focus+hover`)
    if (records.length !== entry.count) throw new Error(`${entry.variant}: expected ${entry.count} records, received ${records.length}`)
    if (records.some((record) => !existsSync(join(stagedDir, record.screenshot)))) throw new Error(`${entry.variant}: missing screenshot`)
  }
  const boundaries = { disabled: 'disabledControls', readonly: 'readOnlyFields', warning: 'warningSignals', error: 'errorSignals' }
  for (const [variant, field] of Object.entries(boundaries)) {
    if (!manifest.records.some((record) => record.state.startsWith(`${variant}+`) && record.stateBoundary?.[field] > 0)) {
      throw new Error(`${variant}: rendered state boundary was not observed`)
    }
  }
}

function publishMatrix() {
  const previousDir = `${publishedDir}.previous-${process.pid}`
  if (existsSync(publishedDir)) renameSync(publishedDir, previousDir)
  try {
    renameSync(stagedDir, publishedDir)
  } catch (error) {
    if (existsSync(previousDir)) renameSync(previousDir, publishedDir)
    throw error
  }
  rmSync(previousDir, { recursive: true, force: true })
}

try {
  for (const [index, entry] of variants.entries()) {
    await withPreview(entry.fixture, () => run(process.execPath, ['scripts/theme-browser-audit.mjs'], {
      ...process.env,
      CODORQ_THEME_EVIDENCE_URL: baseUrl,
      CODORQ_THEME_EVIDENCE_DIR: stagedDir,
      CODORQ_THEME_EVIDENCE_STATE: entry.fixture,
      CODORQ_THEME_EVIDENCE_VARIANT: entry.variant,
      CODORQ_THEME_EVIDENCE_RESET: index === 0 ? '1' : '0',
      CODORQ_THEME_EVIDENCE_COMMAND: command
    }))
  }
  validateMatrix()
  publishMatrix()
  console.log('Theme evidence matrix: 128 captures, 0 contrast failures, atomically published.')
} catch (error) {
  rmSync(stagedDir, { recursive: true, force: true })
  throw error
}
