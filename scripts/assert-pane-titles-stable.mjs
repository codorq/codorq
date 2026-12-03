#!/usr/bin/env node
// Proof for task 7d605c63 AC5: a suite run must provably touch no live pane, session, or pane title.
//
// The suite talks to the operator's real tmux server whenever a test resolves a pane id or session
// name through a service built without a stubbed runner. tests/test-pane-id-namespacing.test.ts keeps
// test pane ids and session names out of the ranges a real pane/session can occupy; this script is the
// empirical counterpart.
//
//   node scripts/assert-pane-titles-stable.mjs run           # the gate: npm run test:pane-safe
//   node scripts/assert-pane-titles-stable.mjs snapshot <f>   # capture titles only
//   node scripts/assert-pane-titles-stable.mjs verify <f>     # diff titles only (informational)
//
// `run` is authoritative because it attributes writes instead of inferring them. It puts a logging
// `tmux` shim on PATH for the suite's process tree, so every tmux invocation the suite makes is
// recorded with its arguments and then forwarded to the real binary unchanged.
//
// A write fails the gate when its target existed before the suite started, or when the suite has no
// claim on it. Panes and sessions the run created itself are not violations — the launch tests split
// real panes inside a session they just created and then title them, which is their whole point.
// The %90000 floor and the `tns-` prefix are the fallback criterion for a host where the live tmux
// state cannot be read; the static half of the rule lives in tests/test-pane-id-namespacing.test.ts.
//
// A before/after title diff cannot do that job on a developer machine: the live Codorq daemon and
// every other agent pane retitle themselves while the suite runs, so the diff reports their work as
// if the suite had done it: a lead pane picking up a task, or another agent's pane going stale and
// switching to an `unbound · run c / report identity` title, both show up as changes. The
// diff is still printed, because a title change the write log cannot explain is worth seeing — but
// only the write log decides the exit code.
//
// Both modes exit 0 when tmux is not reachable: on a machine with no tmux server there is no live
// pane to protect, and failing there would make the check unusable in CI.

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Kept in sync with tests/test-pane-id-namespacing.test.ts, which is the static half of the same rule.
const NAMESPACED_PANE_ID_FLOOR = 90000
const NAMESPACED_SESSION_PREFIX = 'tns-'
// The sentinel for "this agent has no real tmux session"; the runtime rejects it as a target.
const SESSION_SENTINEL = 'default'

// tmux subcommands that change the operator's terminal rather than read it. `send-keys` is here
// because injecting text into a live pane is the same class of damage as renaming one.
const WRITE_COMMANDS = new Set([
  'select-pane',
  'set-option',
  'setw',
  'set-window-option',
  'send-keys',
  'set-environment',
  'kill-pane',
  'kill-session',
  'respawn-pane',
  'rename-window',
  'rename-session'
])

// The panes and sessions that existed before the suite started. These — and only these — can belong
// to the operator: a pane the run created itself is the run's to title, resize, and send keys to.
// tests/launch-*.test.ts legitimately splits real panes inside a session it created, so the pane-id
// floor alone reports that as damage. Membership in this set is the damage criterion; the floor and
// the `tns-` prefix stay as the fallback for a host where the live state cannot be read at all.
function captureLiveState() {
  const panes = spawnSync('tmux', ['list-panes', '-a', '-F', '#{pane_id}'], { encoding: 'utf8' })
  const sessions = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' })
  if (panes.error || panes.status !== 0) return null
  const toSet = (result) =>
    new Set(
      (result.status === 0 ? result.stdout : '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    )
  return { paneIds: toSet(panes), sessionNames: toSet(sessions) }
}

function capturePaneTitles() {
  const result = spawnSync('tmux', ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_title}'], {
    encoding: 'utf8'
  })
  if (result.error || result.status !== 0) return null
  return result.stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .sort()
}

function diffTitles(beforeLines, afterLines) {
  const beforeMap = new Map(beforeLines.map((line) => line.split('\t')))
  const changed = []
  for (const line of afterLines) {
    const [paneId, title] = line.split('\t')
    const previous = beforeMap.get(paneId)
    // A pane that appeared or vanished during the run is the operator opening/closing a pane, not a
    // rename. Only a title that changed under a pane present in both snapshots is worth printing.
    if (previous !== undefined && previous !== title) {
      changed.push(`${paneId}: '${previous}' -> '${title}'`)
    }
  }
  return changed
}

// One logged tmux invocation, already split on the log's field separator.
function classifyInvocation(argv, createdSessions, live) {
  const command = argv.find((arg) => !arg.startsWith('-'))
  if (!command) return null
  if (command === 'kill-server') return 'kill-server takes down every session on the host'
  if (!WRITE_COMMANDS.has(command)) return null
  // `select-pane` without -T is navigation, not a title write, and cannot damage a title.
  if (command === 'select-pane' && !argv.includes('-T')) return null

  const targetIndex = argv.indexOf('-t')
  if (targetIndex < 0 || targetIndex + 1 >= argv.length) {
    // No -t means "the attached client's current pane/session" — the operator's own, by definition.
    return `${command} without an explicit -t target writes to the attached client`
  }
  const target = argv[targetIndex + 1]
  if (target.startsWith('%')) {
    if (live) {
      if (!live.paneIds.has(target)) return null
      return `${command} targets pane ${target}, which existed before the run started`
    }
    const paneId = Number(target.slice(1))
    if (Number.isFinite(paneId) && paneId < NAMESPACED_PANE_ID_FLOOR) {
      return `${command} targets pane ${target}, below the namespaced floor %${NAMESPACED_PANE_ID_FLOOR}`
    }
    return null
  }
  const sessionName = target.split(':')[0]
  if (!sessionName) return null
  if (sessionName === SESSION_SENTINEL) return null
  // A session the run created itself is its own to write to; tests/session-linkage.test.ts starts a
  // real one because listCodorqSessions discovers sessions by the `codorq-` prefix.
  if (createdSessions.has(sessionName)) return null
  if (live) {
    if (!live.sessionNames.has(sessionName)) return null
    return `${command} targets session '${sessionName}', which existed before the run started`
  }
  if (sessionName.startsWith(NAMESPACED_SESSION_PREFIX)) return null
  return `${command} targets session '${sessionName}', which is not namespaced with '${NAMESPACED_SESSION_PREFIX}'`
}

function auditWriteLog(logPath, live) {
  if (!existsSync(logPath)) {
    return { invocations: 0, violations: [], logged: false }
  }
  const lines = readFileSync(logPath, 'utf8').split('\n').filter((line) => line.length > 0)
  const createdSessions = new Set()
  for (const line of lines) {
    const argv = line.split('\u0001')
    if (!argv.includes('new-session')) continue
    const nameIndex = argv.indexOf('-s')
    if (nameIndex >= 0 && nameIndex + 1 < argv.length) createdSessions.add(argv[nameIndex + 1])
  }
  const violations = []
  for (const line of lines) {
    const argv = line.split('\u0001')
    const reason = classifyInvocation(argv, createdSessions, live)
    if (reason) violations.push(`${reason}\n      ${argv.join(' ')}`)
  }
  return { invocations: lines.length, violations, logged: true }
}

function makeTmuxShim(logPath) {
  const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' })
  const realPath = (realTmux.stdout || '').trim()
  if (!realPath) return null
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tmux-shim-'))
  const shim = join(dir, 'tmux')
  // Logging must never change what the suite observes: every argument is forwarded verbatim, and the
  // real binary replaces the shim process so exit status, stdout, and stderr pass through untouched.
  writeFileSync(
    shim,
    `#!/bin/sh
sep=$(printf '\\001')
line=""
for arg in "$@"; do
  if [ -z "$line" ]; then line="$arg"; else line="$line$sep$arg"; fi
done
printf '%s\\n' "$line" >> ${JSON.stringify(logPath)}
exec ${JSON.stringify(realPath)} "$@"
`
  )
  chmodSync(shim, 0o755)
  return { dir, realPath }
}

const [mode, file] = process.argv.slice(2)

if (mode === 'snapshot' || mode === 'verify') {
  if (!file) {
    console.error('usage: assert-pane-titles-stable.mjs <snapshot|verify> <file>')
    process.exit(2)
  }
  const titles = capturePaneTitles()
  if (mode === 'snapshot') {
    writeFileSync(file, titles ? titles.join('\n') : '')
    console.log(titles ? `pane titles: captured ${titles.length} panes` : 'pane titles: tmux unavailable, nothing to protect')
    process.exit(0)
  }
  const before = readFileSync(file, 'utf8')
  if (before === '' || !titles) {
    console.log('pane titles: no usable baseline (tmux unavailable), skipping')
    process.exit(0)
  }
  const changed = diffTitles(before.split('\n'), titles)
  if (changed.length === 0) {
    console.log(`pane titles: unchanged across the run (${titles.length} panes)`)
    process.exit(0)
  }
  console.log(`pane titles: ${changed.length} live pane title(s) changed during the run:`)
  for (const line of changed) console.log(`  ${line}`)
  console.log('pane titles: attribution needs the write log — run `npm run test:pane-safe`')
  process.exit(0)
}

if (mode !== 'run') {
  console.error(`unknown mode '${mode || ''}'`)
  process.exit(2)
}

const live = captureLiveState()
const before = capturePaneTitles()
const logPath = join(process.cwd(), '.tmux-writes.log')
rmSync(logPath, { force: true })
const shim = makeTmuxShim(logPath)
if (!shim) {
  console.log('pane titles: tmux not installed, nothing to protect')
  process.exit(0)
}

let suiteStatus = 1
try {
  const suite = spawnSync('npm', ['test'], {
    stdio: 'inherit',
    env: { ...process.env, PATH: `${shim.dir}:${process.env.PATH || ''}` }
  })
  suiteStatus = suite.status ?? 1
} finally {
  rmSync(shim.dir, { recursive: true, force: true })
}

const audit = auditWriteLog(logPath, live)
const after = capturePaneTitles()

if (!audit.logged) {
  console.log('tmux writes: the suite made no tmux call at all')
} else {
  const basis = live
    ? `${live.paneIds.size} pre-existing pane(s), ${live.sessionNames.size} pre-existing session(s)`
    : `no live tmux state readable, falling back to the %${NAMESPACED_PANE_ID_FLOOR}/'${NAMESPACED_SESSION_PREFIX}' rule`
  console.log(`tmux writes: ${audit.invocations} tmux invocation(s) from the suite, ${audit.violations.length} aimed at live state (${basis})`)
}

if (before && after) {
  const changed = diffTitles(before, after)
  if (changed.length === 0) {
    console.log(`pane titles: unchanged across the run (${after.length} panes)`)
  } else {
    console.log(`pane titles: ${changed.length} title(s) changed during the run (concurrent agents also retitle their own panes):`)
    for (const line of changed) console.log(`  ${line}`)
  }
}

if (audit.violations.length > 0) {
  console.error(`tmux writes: the suite wrote to live tmux state ${audit.violations.length} time(s):`)
  for (const line of audit.violations) console.error(`  - ${line}`)
  process.exit(1)
}

process.exit(suiteStatus === 0 ? 0 : suiteStatus)
