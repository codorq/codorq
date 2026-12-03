import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The real hook runs against a fake capture CLI that replays a scripted sequence of pass results,
// so the catch-up loop is exercised without a store, a transcript reader or a native client.
type Step = { out?: Record<string, unknown>; stderr?: string; exit?: number; sleepMs?: number; phase?: string; partialWrite?: boolean }

function fixture(plan: Step[], budgetMs = 5000) {
  const root = mkdtempSync(join(tmpdir(), 'capture-catch-up-'))
  const repo = fileURLToPath(new URL('../', import.meta.url))
  for (const dir of ['scripts', 'dist', 'logs', 'state', 'home']) mkdirSync(join(root, dir))
  copyFileSync(join(repo, 'scripts/conversation-capture-hook.mjs'), join(root, 'scripts/conversation-capture-hook.mjs'))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan))
  writeFileSync(join(root, 'dist/index.js'), `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = ${JSON.stringify(root)}
const counter = join(root, 'count')
const index = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0
writeFileSync(counter, String(index + 1))
appendFileSync(join(root, 'calls.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n')
const plan = JSON.parse(readFileSync(join(root, 'plan.json'), 'utf8'))
const step = plan[Math.min(index, plan.length - 1)]
if (step.phase) process.stderr.write('codorq_capture_phase:' + step.phase + '\\n')
if (step.partialWrite) writeFileSync(join(root, 'partial-write'), 'stored before result')
setTimeout(() => {
  if (step.out) process.stdout.write(JSON.stringify(step.out, null, 2))
  if (step.stderr) process.stderr.write(step.stderr)
  process.exit(step.exit ?? 0)
}, step.sleepMs ?? 0)
`)
  const transcript = join(root, 'transcript.jsonl')
  writeFileSync(transcript, '')
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(root, 'home'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'),
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CONVERSATION_CAPTURE_TIMEOUT_MS: String(budgetMs) }
  const run = () => {
    const started = Date.now()
    const result = spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', 'claude'], {
      env, input: JSON.stringify({ session_id: 'native-session-1', transcript_path: transcript, cwd: root }), encoding: 'utf8', timeout: 30000 })
    return { status: result.status, elapsedMs: Date.now() - started }
  }
  const receipts = () => readdirSync(join(root, 'logs')).flatMap(name =>
    readFileSync(join(root, 'logs', name), 'utf8').trim().split('\n').map(line => JSON.parse(line))) as Array<Record<string, unknown>>
  const final = () => receipts().filter(r => r.status !== 'started')
  const calls = () => existsSync(join(root, 'calls.jsonl'))
    ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    : []
  return { run, final, calls, partialWrite: () => existsSync(join(root, 'partial-write')), close: () => rmSync(root, { recursive: true, force: true }) }
}

const pass = (inserted: number, bytesRead: number, hasMore: boolean): Step =>
  ({ out: { ok: true, scanned: inserted, inserted, truncationMarkers: 0, purged: 0, bytesRead, hasMore, restarted: false } })

test('a pass that reaches the end of the transcript runs once and reports caught up', () => {
  const s = fixture([pass(3, 1000, false)])
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.calls().length, 1)
    const [receipt] = s.final()
    assert.equal(s.final().length, 1)
    assert.equal(receipt.status, 'captured')
    assert.equal(receipt.reason, 'capture_stored')
    assert.equal(receipt.hasMore, false)
    assert.equal(receipt.passes, 1)
    assert.equal(receipt.inserted, 3)
    assert.equal(receipt.progressKnown, true)
    assert.equal(receipt.completedPasses, 1)
  } finally { s.close() }
})

test('unread data left by a pass is captured by further identical passes until caught up', () => {
  const s = fixture([pass(2, 8388608, true), pass(1, 8388608, true), pass(4, 2475650, false)])
  try {
    assert.equal(s.run().status, 0)
    const calls = s.calls()
    assert.equal(calls.length, 3)
    for (const args of calls) assert.deepEqual(args, calls[0], 'every pass resumes the same capture; nothing else changes')
    const [receipt] = s.final()
    assert.equal(s.final().length, 1, 'one outcome receipt per hook run')
    assert.equal(receipt.reason, 'capture_stored')
    assert.equal(receipt.hasMore, false)
    assert.equal(receipt.passes, 3)
    assert.equal(receipt.inserted, 7)
    assert.equal(receipt.bytesRead, 8388608 * 2 + 2475650)
  } finally { s.close() }
})

test('a backlog larger than the pass limit stops at the limit and records that data is still pending', () => {
  const s = fixture([pass(1, 8388608, true)])
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.calls().length, 4)
    const [receipt] = s.final()
    assert.equal(receipt.status, 'captured')
    assert.equal(receipt.reason, 'capture_stored_more_pending')
    assert.equal(receipt.hasMore, true)
    assert.equal(receipt.passes, 4)
  } finally { s.close() }
})

test('a pass that reports more data but read nothing stops instead of repeating', () => {
  const s = fixture([pass(0, 0, true)])
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.calls().length, 1)
    const [receipt] = s.final()
    assert.equal(receipt.reason, 'capture_no_progress')
    assert.equal(receipt.hasMore, true)
  } finally { s.close() }
})

test('a refused later pass stops the run and keeps the earlier stored counts', () => {
  const s = fixture([pass(5, 8388608, true), { out: { ok: false, status: 'source_identity_mismatch' }, exit: 0 }])
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.calls().length, 2)
    const [receipt] = s.final()
    assert.equal(receipt.status, 'refused')
    assert.equal(receipt.reason, 'capture_source_session_mismatch')
    assert.equal(receipt.passes, 2)
    assert.equal(receipt.inserted, 5)
  } finally { s.close() }
})

test('a failing child is reported without exposing its output', () => {
  const s = fixture([{ out: { ok: false, private: 'never logged' }, exit: 1 }])
  try {
    assert.equal(s.run().status, 0)
    const [receipt] = s.final()
    assert.equal(receipt.status, 'refused')
    assert.equal(receipt.reason, 'capture_child_failed')
    assert.equal(JSON.stringify(s.final()).includes('never logged'), false)
  } finally { s.close() }
})

test('a Codex thread identity refusal records which predicate refused', () => {
  const s = fixture([{ out: { ok: false, status: 'identity_mismatch', reason: 'thread_session_not_live' }, exit: 0 }])
  try {
    assert.equal(s.run().status, 0)
    const [receipt] = s.final()
    assert.equal(receipt.status, 'refused')
    assert.equal(receipt.reason, 'capture_thread_session_not_live')
  } finally { s.close() }
})

test('an unknown identity refusal reason still collapses to child_failed', () => {
  const s = fixture([{ out: { ok: false, status: 'identity_mismatch', reason: 'private detail' }, exit: 0 }])
  try {
    assert.equal(s.run().status, 0)
    const [receipt] = s.final()
    assert.equal(receipt.reason, 'capture_child_failed')
    assert.equal(receipt.failure, undefined, 'a child that answered and exited 0 did not crash')
    assert.equal(JSON.stringify(s.final()).includes('private detail'), false)
  } finally { s.close() }
})

test('a child that dies at Postgres startup records only the fixed failure class', () => {
  const stderr = 'Error: Cannot reach Postgres at secret-host.example:6543 (database "private_db", ssl=true): ' +
    'the connection was refused; check that Postgres is running and listening on this port (ECONNREFUSED). Configure the connection via CODORQ_PG_URL\n'
  const s = fixture([{ stderr, exit: 1 }])
  try {
    assert.equal(s.run().status, 0)
    const [receipt] = s.final()
    assert.equal(receipt.reason, 'capture_child_failed')
    assert.deepEqual(receipt.failure, { exitStatus: 1, failureClass: 'postgres_unreachable', code: 'ECONNREFUSED' })
    assert.doesNotMatch(JSON.stringify(s.final()), /secret-host|6543|private_db|CODORQ_PG_URL/)
  } finally { s.close() }
})

test('a pass that outlives the shared budget is killed and the run ends as a timeout within the budget', () => {
  const s = fixture([pass(1, 8388608, true), { ...pass(1, 100, false), sleepMs: 20000 }], 1500)
  try {
    const { status, elapsedMs } = s.run()
    assert.equal(status, 0)
    assert.ok(elapsedMs < 8000, `hook returned after ${elapsedMs}ms`)
    const [receipt] = s.final()
    assert.equal(receipt.status, 'timeout')
    assert.equal(receipt.reason, 'capture_timeout')
    assert.equal(receipt.passes, 2)
    assert.equal(receipt.inserted, 1, 'the first stored pass is still counted')
    assert.equal(receipt.completedPasses, 1)
    assert.equal(receipt.progressKnown, false, 'the timed-out pass may have worked before its result was lost')
  } finally { s.close() }
})

test('timeout counters remain unknown when the child already performed a partial write', () => {
  const s = fixture([{ phase: 'store', partialWrite: true, sleepMs: 20000 }], 1500)
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.partialWrite(), true, 'fixture child wrote before being killed')
    const [receipt] = s.final()
    assert.equal(receipt.reason, 'capture_timeout')
    assert.equal(receipt.lastPhase, 'store')
    assert.equal(receipt.progressKnown, false)
    assert.equal(receipt.completedPasses, 0)
    assert.equal(receipt.inserted, 0, 'zero describes completed replies, not the actual store')
    assert.ok((receipt.phaseDurationsMs as Record<string, number>).store > 0)
  } finally { s.close() }
})

test('arbitrary child phase text is never copied to receipts', () => {
  const s = fixture([{ ...pass(1, 100, false), phase: 'secret-transcript-token-path' }])
  try {
    assert.equal(s.run().status, 0)
    const [receipt] = s.final()
    assert.equal(receipt.lastPhase, 'startup')
    assert.doesNotMatch(JSON.stringify(receipt), /secret-transcript-token-path/)
  } finally { s.close() }
})

test('no further pass starts when too little of the budget is left for it to finish', () => {
  const s = fixture([{ ...pass(1, 8388608, true), sleepMs: 700 }], 1500)
  try {
    assert.equal(s.run().status, 0)
    assert.equal(s.calls().length, 1)
    const [receipt] = s.final()
    assert.equal(receipt.reason, 'capture_stored_more_pending')
    assert.equal(receipt.passes, 1)
  } finally { s.close() }
})
