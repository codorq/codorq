import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasActiveClaudeTurnLease, hasClaudeTranscriptTurnEndedSince } from '../src/terminal/tmux-orchestrator.js'

// Task cd44eb68: a marker whose turn ended without a Stop hook (an API-error end, or a Stop hook cut
// short across a host sleep) is retired only on the session's own transcript evidence.

const SESSION = 'd3ac2d5f-a1fb-4273-953c-ac3cd23e6bb1'
const STARTED = '2026-10-10T03:08:22.679Z'

function withFixture(run: (fixture: { dataDir: string; transcript: (records: unknown[] | string) => void }) => void) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-turn-reconcile-'))
  const dataDir = join(root, 'data')
  const claudeDir = join(root, 'claude')
  const projectDir = join(claudeDir, 'projects', '-Users-someone-work-project')
  mkdirSync(join(dataDir, 'turn-activity'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(dataDir, 'turn-activity', 'pane-%9.json'), JSON.stringify({
    schemaVersion: 1, paneId: '%9', sessionId: SESSION, state: 'active', startedAt: STARTED
  }))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  try {
    run({
      dataDir,
      transcript: (records) => writeFileSync(
        join(projectDir, `${SESSION}.jsonl`),
        typeof records === 'string' ? records : records.map((record) => JSON.stringify(record)).join('\n') + '\n'
      )
    })
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const user = (timestamp: string) => ({ type: 'user', timestamp, message: { role: 'user', content: 'prompt' } })
const assistant = (timestamp: string) => ({ type: 'assistant', timestamp, message: { role: 'assistant', content: [] } })
const turnEnd = (timestamp: string) => ({ type: 'system', subtype: 'turn_duration', timestamp })

test('a turn that ended in an API error without a Stop hook no longer holds its pane busy', () => {
  withFixture(({ dataDir, transcript }) => {
    // The live %9 shape: the turn started at 03:08:22, slept, ended in an API error at 03:41:35,
    // and only untimed bookkeeping records follow. No stop_hook_summary was written.
    transcript([
      turnEnd('2026-10-10T03:08:22.611Z'),
      user('2026-10-10T03:08:22.646Z'),
      assistant('2026-10-10T03:08:26.485Z'),
      user('2026-10-10T03:08:26.911Z'),
      { type: 'attachment', timestamp: '2026-10-10T03:08:26.915Z' },
      { ...assistant('2026-10-10T03:41:35.350Z'), isApiErrorMessage: true },
      turnEnd('2026-10-10T03:41:35.370Z'),
      { type: 'last-prompt' },
      { type: 'frame-link', timestamp: '2026-10-10T03:41:35.593Z' }
    ])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), false)
  })
})

test('a long live turn stays busy however old its marker is', () => {
  withFixture(({ dataDir, transcript }) => {
    transcript([
      turnEnd('2026-10-10T03:08:22.611Z'),
      user('2026-10-10T03:08:22.646Z'),
      assistant('2026-10-10T09:00:00.000Z'),
      user('2026-10-10T09:00:01.000Z')
    ])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true)
  })
})

test('a turn end older than the marker belongs to the previous turn', () => {
  withFixture(({ dataDir, transcript }) => {
    transcript([user('2026-10-10T03:00:00.000Z'), turnEnd('2026-10-10T03:08:22.611Z')])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true)
  })
})

test('a turn end followed by later turn activity keeps the newer turn busy', () => {
  withFixture(({ dataDir, transcript }) => {
    transcript([turnEnd('2026-10-10T03:41:35.370Z'), user('2026-10-10T03:50:00.000Z')])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true)
  })
})

test('a missing, unreadable or unrecognised transcript leaves the marker busy', () => {
  withFixture(({ dataDir, transcript }) => {
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'no transcript')
    transcript('not json\n{"partial":')
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'unparseable transcript')
    transcript([{ type: 'system', subtype: 'turn_duration' }])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'turn end without a timestamp')
    transcript([{ type: 'summary', timestamp: '2026-10-10T04:00:00.000Z' }])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'no turn records')
  })
})

test('a malformed record after a newer turn end keeps the marker busy', () => {
  withFixture(({ dataDir, transcript }) => {
    // Review finding 0cd1afa7: a record still being written is unknown activity, not a reason to
    // look past it to an older turn end.
    const turnEndLine = JSON.stringify(turnEnd('2026-10-10T03:41:35.370Z'))
    transcript(`${turnEndLine}\n{"type":"user","timestamp":"2026-10-10T03:50:00.000Z","mess`)
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'truncated final line')
    transcript(`${turnEndLine}\nnot json\n\n`)
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, 'unparseable line before trailing blanks')
    transcript(`${turnEndLine}\n\n\n`)
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), false, 'blank lines are not records')
  })
})

test('only known idle bookkeeping may follow the turn end that retires a marker', () => {
  withFixture(({ dataDir, transcript }) => {
    // QA d534106c: a parseable record this does not recognise is unknown state, not bookkeeping.
    const end = turnEnd('2026-10-10T03:41:35.370Z')
    for (const [label, record] of [
      ['null', null],
      ['empty object', {}],
      ['array', []],
      ['unrecognised type', { type: 'future-activity', timestamp: '2026-10-10T03:42:00.000Z' }],
      ['queued prompt', { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-10T03:42:00.000Z' }],
      ['prompt attachment', { type: 'attachment', timestamp: '2026-10-10T03:42:00.000Z' }],
      ['local command', { type: 'system', subtype: 'local_command', timestamp: '2026-10-10T03:42:00.000Z' }],
      ['compaction', { type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-10T03:42:00.000Z' }],
      ['unrecognised system record', { type: 'system', subtype: 'future_subtype' }]
    ] as const) {
      transcript([end, record])
      assert.equal(hasActiveClaudeTurnLease('%9', dataDir), true, label)
    }

    transcript([
      end,
      { type: 'last-prompt' },
      { type: 'mode' },
      { type: 'permission-mode' },
      { type: 'file-history-snapshot' },
      { type: 'ai-title' },
      { type: 'cost-state' },
      { type: 'system', subtype: 'away_summary', timestamp: '2026-10-10T03:50:00.000Z' },
      { type: 'artifact-autoreact-ledger' },
      { type: 'bridge-session' }
    ])
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), false, 'idle bookkeeping after the turn end')
  })
})

test('only the tail of a large transcript is read, and its cut first line is ignored', () => {
  withFixture(({ dataDir, transcript }) => {
    const filler = JSON.stringify({ type: 'user', timestamp: '2026-10-10T03:10:00.000Z', message: { content: 'x'.repeat(4000) } })
    const body = Array.from({ length: 200 }, () => filler).join('\n')
    transcript(`${body}\n${JSON.stringify(turnEnd('2026-10-10T03:41:35.370Z'))}\n`)
    assert.equal(hasActiveClaudeTurnLease('%9', dataDir), false)
  })
})

test('transcript evidence requires a plain session id and a valid marker start', () => {
  withFixture(({ transcript }) => {
    transcript([turnEnd('2026-10-10T03:41:35.370Z')])
    assert.equal(hasClaudeTranscriptTurnEndedSince(SESSION, STARTED), true)
    assert.equal(hasClaudeTranscriptTurnEndedSince(`../${SESSION}`, STARTED), false)
    assert.equal(hasClaudeTranscriptTurnEndedSince(undefined, STARTED), false)
    assert.equal(hasClaudeTranscriptTurnEndedSince(SESSION, 'not a date'), false)
    assert.equal(hasClaudeTranscriptTurnEndedSince('another-session', STARTED), false)
  })
})
