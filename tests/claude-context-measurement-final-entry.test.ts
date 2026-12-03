import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contextResetUsageIsFresh } from '../src/core/context-policy.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'

const repo = fileURLToPath(new URL('../', import.meta.url))

// Task e8cfee56. Live shape of cl-codorq-theta's checkpoint turn on 2026-12-03: the capture_checkpoint
// call entry is stamped 60 ms before the checkpoint write, and the turn's final text entry reached the
// transcript only after the Stop hook had sampled. The CLI double records, per measure-context call,
// the timestamp of the last usage entry the transcript holds at that moment.
const usage = { input_tokens: 2, cache_read_input_tokens: 760_000, cache_creation_input_tokens: 3_000, output_tokens: 90 }
const CHECKPOINT_CALL = { type: 'assistant', timestamp: '2026-12-03T05:48:52.702Z',
  message: { role: 'assistant', usage, content: [{ type: 'tool_use', name: 'mcp__codorq__capture_checkpoint', input: {} }] } }
const TOOL_RESULT = { type: 'user', timestamp: '2026-12-03T05:48:52.774Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }
const FINAL_TEXT = { type: 'assistant', timestamp: '2026-12-03T05:48:55.167Z',
  message: { role: 'assistant', usage: { ...usage, cache_read_input_tokens: 763_000 }, content: [{ type: 'text', text: 'Checkpoint written.' }] } }
const CHECKPOINT_AT = '2026-12-03T05:48:52.762Z'

async function runStop(initial: object[], late?: { entry: object, afterMs: number }, readDelayMs = 0) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-claude-final-entry-'))
  try {
    for (const dir of ['scripts', 'dist', 'state', 'logs']) mkdirSync(join(root, dir), { recursive: true })
    copyFileSync(join(repo, 'scripts/context-measurement-heartbeat.mjs'), join(root, 'scripts/context-measurement-heartbeat.mjs'))
    cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
    writeFileSync(join(root, 'state', 'claude-sess-new.json'), JSON.stringify({ agentId: 'claude-live', sessionId: 'sess-new' }))
    writeFileSync(join(root, 'dist/index.js'), `
const fs = require('node:fs')
const args = process.argv.slice(2)
const path = args[args.indexOf('--transcript-path') + 1]
const last = fs.readFileSync(path, 'utf8').trim().split('\\n').map(line => JSON.parse(line)).filter(row => row.message && row.message.usage).pop()
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify({ command: args[0], sourceEventAt: last && last.timestamp }) + '\\n')
console.log(JSON.stringify({ ok: true, sent: true, status: 'measured' }))
setTimeout(() => {}, ${readDelayMs})
`)
    const transcript = join(root, 'transcript.jsonl')
    writeFileSync(transcript, initial.map(row => JSON.stringify(row)).join('\n') + '\n')
    const started = Date.now()
    const child = spawn(process.execPath, [join(root, 'scripts/context-measurement-heartbeat.mjs'), '--agent', 'claude'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, TMUX_PANE: '%900001', CODORQ_AGENT_ID: '', CODORQ_SESSION_ID: '',
        CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'), TEST_CALLS: join(root, 'calls.jsonl') }
    })
    child.stdin.end(JSON.stringify({ session_id: 'sess-new', transcript_path: transcript, hook_event_name: 'Stop' }))
    const timer = late ? setTimeout(() => appendFileSync(transcript, JSON.stringify(late.entry) + '\n'), late.afterMs) : undefined
    const status = await new Promise<number | null>(resolve => child.on('exit', resolve))
    if (timer) clearTimeout(timer)
    const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { command: string, sourceEventAt?: string })
    return { status, calls, elapsedMs: Date.now() - started }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('a Stop sample taken before the final entry is flushed is followed by one sample of the final entry', async () => {
  const { status, calls } = await runStop([CHECKPOINT_CALL, TOOL_RESULT], { entry: FINAL_TEXT, afterMs: 600 })
  assert.equal(status, 0)
  assert.deepEqual(calls.map(call => call.command), ['measure-context', 'measure-context'])
  assert.equal(calls[0].sourceEventAt, CHECKPOINT_CALL.timestamp, 'the first sample sees only the checkpoint call')
  assert.equal(calls[1].sourceEventAt, FINAL_TEXT.timestamp)
})

test('a final entry landing after the first child reads the transcript but before it exits still triggers remeasurement', async () => {
  const { status, calls } = await runStop([CHECKPOINT_CALL, TOOL_RESULT], { entry: FINAL_TEXT, afterMs: 120 }, 350)
  assert.equal(status, 0)
  assert.deepEqual(calls.map(call => call.command), ['measure-context', 'measure-context'])
  assert.equal(calls[0].sourceEventAt, CHECKPOINT_CALL.timestamp)
  assert.equal(calls[1].sourceEventAt, FINAL_TEXT.timestamp)
})

test('a transcript that already holds the final entry is sampled once, without waiting', async () => {
  const { calls, elapsedMs } = await runStop([CHECKPOINT_CALL, TOOL_RESULT, FINAL_TEXT])
  assert.deepEqual(calls.map(call => call.sourceEventAt), [FINAL_TEXT.timestamp])
  assert.ok(elapsedMs < 5_000, `no settle wait (${elapsedMs} ms)`)
})

test('the reset fence refuses the pre-flush sample and admits the final-entry sample of the same turn', () => {
  const sample = (sourceEventAt: string, measuredAt: string) => ({ pct: 76.53, usedTokens: 765_300, windowTokens: 1_000_000,
    source: 'claude-transcript' as const, calibrated: true, sourceEventAt, measuredAt })
  const issuing = sample('2026-12-03T05:43:19.252Z', '2026-12-03T05:43:20.000Z')
  const baseline = buildUsageBaseline(issuing, 'claude-opus-5-5')
  const fresh = (candidate: ReturnType<typeof sample>) => contextResetUsageIsFresh({ sample: candidate, model: 'claude-opus-5-5',
    nowMs: Date.parse('2026-12-03T05:50:46.000Z'), baseline, checkpointAt: CHECKPOINT_AT })
  // Measured 6 s after the checkpoint, but its event predates it: the live deferral.
  assert.equal(fresh(sample(CHECKPOINT_CALL.timestamp, '2026-12-03T05:48:58.404Z')), false)
  assert.equal(fresh(sample(FINAL_TEXT.timestamp, '2026-12-03T05:49:00.000Z')), true)
  // The fence itself is unchanged: a re-read of an old event, a stale sample or another window still refuses.
  assert.equal(fresh(sample(FINAL_TEXT.timestamp, '2026-12-03T05:48:50.000Z')), false)
  assert.equal(contextResetUsageIsFresh({ sample: sample(FINAL_TEXT.timestamp, '2026-12-03T05:49:00.000Z'), model: 'claude-opus-5-5',
    nowMs: Date.parse('2026-12-03T05:55:01.000Z'), baseline, checkpointAt: CHECKPOINT_AT }), false)
  assert.equal(fresh({ ...sample(FINAL_TEXT.timestamp, '2026-12-03T05:49:00.000Z'), windowTokens: 200_000 }), false)
})
