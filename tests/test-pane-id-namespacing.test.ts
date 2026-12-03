import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// An isolated test database does not isolate tmux. `primaryPaneId` and `tmuxPane` are the two keys
// that reach binding materialization, and materialization resolves a pane id against the live tmux
// server whenever the service was constructed without a stubbed runner. A test passing '%9' therefore
// binds — and the MCP layer can retitle — whichever real operator pane answers to that id. That is
// incident 2 of task 7d605c63: running the suite renamed a live operator pane.
//
// The floor is unconditional rather than "…unless the file stubs tmuxRunner". Deciding whether a stub
// is actually injected on the relevant call cannot be read off the source text, and a guard that
// guesses is worse than no guard. A namespaced id is safe either way.
const NAMESPACED_PANE_ID_FLOOR = 90000
const PANE_KEY_LITERAL = /(primaryPaneId|currentTmuxPane|tmuxPane)['"`]?\s*[:=]\s*['"`]%(\d+)['"`]/g
// A pane id can also be *derived*: `primaryPaneId: \`%${tmux.pane}\`` in a test helper turned a
// coordinate pane index into the live pane id `%10`, which the literal rule above cannot see. The
// interpolation must add the namespace base, so require the offset to appear inside the braces.
const PANE_KEY_TEMPLATE = /(primaryPaneId|currentTmuxPane|tmuxPane)['"`]?\s*[:=]\s*`%\$\{([^}]*)\}`/g
const NAMESPACE_BASE_MARKERS = ['900000', 'NAMESPACED_PANE_ID_BASE']

// Session names need their own floor; the pane-id floor above does not imply it. The title-write
// path takes the coordinate pair (tmuxSessionName, tmuxWindowIndex, tmuxPaneIndex) FIRST
// (src/mcp/server.ts:150-175) and only falls back to primaryPaneId. More decisive:
// applySessionDisplayOptions(binding.tmuxSessionName) runs before the pane target is built and
// issues `set-option -t <sessionName> …` (src/terminal/tmux-orchestrator.ts:1174-1191) — it needs no
// pane index at all, so a namespaced pane index cannot stop it. A test naming session 'codorq'
// rewrites border options on the operator's live session.
//
// `tns-` is unreachable by both runtime generators: buildWorkspaceSessionName always emits
// `codorq-ws-…` and the session controller always emits `codorq-…`.
const NAMESPACED_SESSION_PREFIX = 'tns-'
// 'default' is the no-real-tmux-session sentinel, not a session name (isGenericTerminalSessionName,
// src/mcp/server.ts:454). It is asserted as rejected, so it never becomes a tmux target.
const SESSION_NAME_EXEMPT = new Set(['default'])
// Naming-semantics exemptions: the asserted value IS the generator's output, so namespacing it would
// assert a name the runtime never produces. Each entry must be inert — no tmux runner, no binding.
// Keyed `<file>:<value>`; the reason is the entry's justification, not decoration.
const SESSION_NAME_EXEMPT_SITES = new Map<string, string>([
  [
    'manual-launch-planner.test.ts:codorq-ws-demo-workspace',
    'buildWorkspaceSessionName output asserted on a plan object. buildManualLaunchPlan only returns ' +
    'command strings for the operator to run by hand — the file references no runner and no spawn, ' +
    'and the generator always emits codorq-ws-<slug>, so this name cannot carry the tns- prefix.'
  ],
  [
    'session-terminal-adapter.test.ts:codorq-ws1-abcd1234',
    'buildAttachRequestFromIds/planSessionAttachFromIds derive this name from workspaceSlug + short ' +
    'session id, so the assertion IS the canonical scheme. The file references no runner and the plan ' +
    'is a spawn descriptor that is never executed. Where the same file supplies a session name as ' +
    'input rather than asserting a derived one, it uses the tns- prefix.'
  ]
])
// Keys that carry a session name into a binding, a runtime session row, or a fake tmux pane list.
// Session names that only appear as a pure function's return value (buildWorkspaceSessionName),
// inside an argv array that is built but never executed (buildVisibleDistillTmuxCommand), or as
// parser input (parseTmuxPaneIndex) reach no tmux server and use none of these keys.
const SESSION_KEY_LITERAL = new RegExp(
  [
    String.raw`(tmuxSessionName|tmuxSession)['"\`]?\s*[:=,]+\s*'([^']+)'`,
    String.raw`(session)\s*:\s*'([^']+)'\s*,\s*window`,
    String.raw`(name)\s*:\s*'([^']+)'\s*,\s*win\b`
  ].join('|'),
  'gs'
)

const testsDir = path.dirname(fileURLToPath(import.meta.url))

test('no test passes a pane id that could collide with a real operator pane', () => {
  const offenders: string[] = []
  for (const entry of readdirSync(testsDir)) {
    if (!entry.endsWith('.test.ts')) continue
    const source = readFileSync(path.join(testsDir, entry), 'utf8')
    const lines = source.split('\n')
    lines.forEach((line, index) => {
      for (const match of line.matchAll(PANE_KEY_LITERAL)) {
        if (Number(match[2]) < NAMESPACED_PANE_ID_FLOOR) {
          offenders.push(`${entry}:${index + 1}: ${match[1]} '%${match[2]}'`)
        }
      }
      for (const match of line.matchAll(PANE_KEY_TEMPLATE)) {
        if (!NAMESPACE_BASE_MARKERS.some((marker) => match[2].includes(marker))) {
          offenders.push(`${entry}:${index + 1}: ${match[1]} \`%\${${match[2]}}\` derives a pane id without the namespace base`)
        }
      }
    })
  }

  assert.deepEqual(
    offenders,
    [],
    `pane ids below %${NAMESPACED_PANE_ID_FLOOR} can resolve against the operator's live tmux server. ` +
    `Use a namespaced id (%9xxxxx):\n${offenders.join('\n')}`
  )
})

test('no test names a tmux session that could collide with a real operator session', () => {
  const offenders: string[] = []
  for (const entry of readdirSync(testsDir)) {
    if (!entry.endsWith('.test.ts')) continue
    const source = readFileSync(path.join(testsDir, entry), 'utf8')
    for (const match of source.matchAll(SESSION_KEY_LITERAL)) {
      const key = match[1] ?? match[3] ?? match[5]
      const value = match[2] ?? match[4] ?? match[6]
      if (value.startsWith(NAMESPACED_SESSION_PREFIX) || SESSION_NAME_EXEMPT.has(value)) continue
      if (SESSION_NAME_EXEMPT_SITES.has(`${entry}:${value}`)) continue
      const line = source.slice(0, match.index).split('\n').length
      offenders.push(`${entry}:${line}: ${key} '${value}'`)
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `a test session name that matches a real tmux session lets the suite write to it ` +
    `(pane titles and set-option border state). Prefix it with '${NAMESPACED_SESSION_PREFIX}':\n${offenders.join('\n')}`
  )
})
