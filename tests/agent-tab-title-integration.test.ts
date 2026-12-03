import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const repoRoot = join(__dirname, '..')
const helperPath = join(repoRoot, 'scripts', 'agent-tab-title.mjs')

interface ScenarioOpts {
  myWork: Record<string, unknown>
  env: Record<string, string>
  stateFiles?: Record<string, unknown>[]
  cliResponses?: Record<string, Record<string, unknown>[]>
  weztermList?: unknown
  weztermListStatus?: number
  processTty?: string
  processStatus?: number
}

/**
 * Every wezterm invocation the helper made, in order. The stub used to overwrite its log, so a
 * caller could only ever see the LAST call — which silently became `set-window-title` once the
 * helper started writing both title fields (task 80964dfd).
 */
function readWeztermInvocations(logPath: string): string[][] {
  if (!existsSync(logPath)) return []
  const raw = readFileSync(logPath, 'utf-8').trim().split('\n')
  const invocations: string[][] = []
  let cursor = 0
  while (cursor < raw.length) {
    const count = Number(raw[cursor])
    if (!Number.isFinite(count)) break
    invocations.push(raw.slice(cursor + 1, cursor + 1 + count))
    cursor += count + 1
  }
  return invocations
}

function pickWeztermInvocation(invocations: string[][], subcommand: string): string[] | null {
  return invocations.find((argv) => argv[1] === subcommand) ?? null
}

function runHelper(opts: ScenarioOpts): { exitCode: number, wezArgs: string[] | null, wezInvocations: string[][], stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tab-title-'))
  try {
    const fakeDist = join(dir, 'fake-cli.mjs')
    writeFakeCli(fakeDist, opts.myWork, opts.cliResponses)

    const wezScript = join(dir, 'wezterm')
    const logPath = join(dir, 'wezterm-args.log')
    writeFileSync(
      wezScript,
      `#!/bin/sh\nif [ "$2" = "list" ]; then\n printf '%s' ${JSON.stringify(JSON.stringify(opts.weztermList ?? [{ pane_id: 42, tty_name: '/dev/ttys042' }]))}\n exit ${opts.weztermListStatus ?? 0}\nfi\nprintf '%s\\n' "$#" "$@" >> ${JSON.stringify(logPath)}\nexit 0\n`
    )
    chmodSync(wezScript, 0o755)

    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const stateFiles = opts.stateFiles ?? (opts.env.CODORQ_AGENT_ID && opts.env.CODORQ_WORKSPACE_ID ? [{ agentId: opts.env.CODORQ_AGENT_ID, workspaceId: opts.env.CODORQ_WORKSPACE_ID, agent: opts.env.CODORQ_AGENT_FAMILY, weztermPane: '42', watchPid: process.pid }] : [])
    if (stateFiles) {
      for (const [index, content] of stateFiles.entries()) {
        writeFileSync(join(stateDir, `state-${index}.json`), JSON.stringify(content))
      }
    }

    const psScript = join(dir, 'ps')
    writeFileSync(psScript, `#!/bin/sh\nprintf '%s' ${JSON.stringify(opts.processTty ?? 'ttys042')}\nexit ${opts.processStatus ?? 0}\n`)
    chmodSync(psScript, 0o755)
    const baseEnv = { ...process.env }
    delete baseEnv.TMUX
    delete baseEnv.TMUX_PANE
    delete baseEnv.WEZTERM_PANE
    delete baseEnv.CODORQ_WORKSPACE_ID
    delete baseEnv.CODORQ_WORKSPACE_DISPLAY_NAME
    delete baseEnv.CODORQ_AGENT_ID
    delete baseEnv.CODORQ_AGENT_FAMILY
    delete baseEnv.CODORQ_AGENT_MODEL
    delete baseEnv.CODORQ_AGENT_ROLES
    delete baseEnv.CODORQ_AGENT_DISPLAY_NAME
    const result = spawnSync(process.execPath, [helperPath, '--debug'], {
      encoding: 'utf-8',
      env: {
        ...baseEnv,
        CODORQ_AGENT_TAB_TITLE_DIST: fakeDist,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: wezScript,
        CODORQ_AGENT_TAB_TITLE_PS: psScript,
        WEZTERM_PANE: '42',
        CODORQ_CHANNEL_STATE_DIR: stateDir,
        ...opts.env
      }
    })

    const wezInvocations = readWeztermInvocations(logPath)
    const wezArgs = pickWeztermInvocation(wezInvocations, 'set-tab-title')

    return { exitCode: result.status ?? -1, wezArgs, wezInvocations, stderr: result.stderr ?? '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

interface TmuxScenarioOpts {
  myWork: Record<string, unknown>
  env: Record<string, string>
  tmuxPane?: string
  stateFiles?: Record<string, unknown>[]
  args?: string[]
  cliResponses?: Record<string, Record<string, unknown>[]>
  tmuxListPanes?: string
  tmuxClientTty?: string
  tmuxSessionId?: string
  tmuxSessionPanePaths?: string
  weztermList?: unknown
}

function runHelperTmux(opts: TmuxScenarioOpts): { exitCode: number, tmuxArgs: string[] | null, wezArgs: string[] | null, wezInvocations: string[][], stderr: string, stateFiles: string[], cliInvocations: string[][] } {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tab-title-tmux-'))
  try {
    const fakeDist = join(dir, 'fake-cli.mjs')
    writeFakeCli(fakeDist, opts.myWork, {
      'workspace-my-work': [opts.myWork],
      'pane-agent-resolve': [opts.env.CODORQ_AGENT_ID ? { ok: true, workspaceId: opts.env.CODORQ_WORKSPACE_ID, agentId: opts.env.CODORQ_AGENT_ID } : { ok: false, reason: 'no_matching_pane_evidence' }],
      ...opts.cliResponses
    })

    const tmuxScript = join(dir, 'tmux')
    const logPath = join(dir, 'tmux-args.log')
    writeFileSync(
      tmuxScript,
      `#!/bin/sh
printf '%s\\n' "$#" "$@" > ${JSON.stringify(logPath)}
if [ "$1" = "list-panes" ] && [ "$2" = "-s" ]; then
  printf '%b' ${JSON.stringify(opts.tmuxSessionPanePaths || '')}
elif [ "$1" = "list-panes" ]; then
  printf '%b' ${JSON.stringify(opts.tmuxListPanes || '')}
fi
if [ "$1" = "display-message" ]; then
  printf '%s' '${opts.tmuxSessionId || '$7'}'
fi
if [ "$1" = "list-clients" ]; then
  printf '%s' ${JSON.stringify(opts.tmuxClientTty || '/dev/ttys017')}
fi
exit 0
`
    )
    chmodSync(tmuxScript, 0o755)

    const psScript = join(dir, 'ps')
    const psLogPath = join(dir, 'ps-args.log')
    writeFileSync(
      psScript,
      `#!/bin/sh
printf '%s\\n' "$#" "$@" > ${JSON.stringify(psLogPath)}
printf '%s %s\\n' "$PPID" 1
printf '%s %s\\n' "$$" "$PPID"
exit 0
`
    )
    chmodSync(psScript, 0o755)

    const wezScript = join(dir, 'wezterm')
    const wezLogPath = join(dir, 'wezterm-args.log')
    writeFileSync(
      wezScript,
      `#!/bin/sh
if [ "$1" = "cli" ] && [ "$2" = "list" ]; then
  printf '%s' ${JSON.stringify(JSON.stringify(opts.weztermList ?? [
    { pane_id: 2, tty_name: '/dev/ttys017' },
    { pane_id: 42, tty_name: '/dev/ttys018' }
  ]))}
  exit 0
fi
printf '%s\\n' "$#" "$@" >> ${JSON.stringify(wezLogPath)}
exit 0
`
    )
    chmodSync(wezScript, 0o755)

    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    if (opts.stateFiles) {
      for (const [index, content] of opts.stateFiles.entries()) {
        writeFileSync(join(stateDir, `state-${index}.json`), JSON.stringify(content))
      }
    }

    const baseEnv = { ...process.env }
    delete baseEnv.TMUX
    delete baseEnv.TMUX_PANE
    delete baseEnv.WEZTERM_PANE
    delete baseEnv.CODORQ_WORKSPACE_ID
    delete baseEnv.CODORQ_WORKSPACE_DISPLAY_NAME
    delete baseEnv.CODORQ_AGENT_ID
    delete baseEnv.CODORQ_AGENT_FAMILY
    delete baseEnv.CODORQ_AGENT_MODEL
    delete baseEnv.CODORQ_AGENT_ROLES
    delete baseEnv.CODORQ_AGENT_DISPLAY_NAME
    const result = spawnSync(process.execPath, [helperPath, '--debug', ...(opts.args || [])], {
      encoding: 'utf-8',
      env: {
        ...baseEnv,
        CODORQ_AGENT_TAB_TITLE_DIST: fakeDist,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxScript,
        CODORQ_AGENT_TAB_TITLE_PS: psScript,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: wezScript,
        CODORQ_CHANNEL_STATE_DIR: stateDir,
        TMUX: '/tmp/fake-tmux-socket,1,0',
        ...(opts.tmuxPane ? { TMUX_PANE: opts.tmuxPane } : {}),
        ...opts.env
      }
    })

    let tmuxArgs: string[] | null = null
    if (existsSync(logPath)) {
      const raw = readFileSync(logPath, 'utf-8').trim().split('\n')
      const count = Number(raw[0])
      tmuxArgs = raw.slice(1, count + 1)
    }

    const wezInvocations = readWeztermInvocations(wezLogPath)
    const wezArgs = pickWeztermInvocation(wezInvocations, 'set-tab-title')

    const stateFiles = existsSync(stateDir) ? readdirSync(stateDir).sort() : []

    const cliInvocations = existsSync(`${fakeDist}.calls.jsonl`)
      ? readFileSync(`${fakeDist}.calls.jsonl`, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
      : []
    return { exitCode: result.status ?? -1, tmuxArgs, wezArgs, wezInvocations, stderr: result.stderr ?? '', stateFiles, cliInvocations }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeFakeCli(path: string, myWork: Record<string, unknown>, responses?: Record<string, Record<string, unknown>[]>) {
  const payload = responses || { 'workspace-my-work': [myWork] }
  const countsPath = `${path}.counts.json`
  writeFileSync(
    path,
    `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(`${path}.calls.jsonl`)}, JSON.stringify(process.argv.slice(2)) + '\\n')
const responses = ${JSON.stringify(payload)}
const countsPath = ${JSON.stringify(countsPath)}
const command = process.argv[2] || 'workspace-my-work'
const list = responses[command] || responses.default || [${JSON.stringify(myWork)}]
let indexByCommand = {}
try {
  indexByCommand = existsSync(countsPath) ? JSON.parse(readFileSync(countsPath, 'utf-8')) : {}
} catch {
  indexByCommand = {}
}
const index = indexByCommand[command] || 0
indexByCommand[command] = index + 1
writeFileSync(countsPath, JSON.stringify(indexByCommand))
let response = list[Math.min(index, list.length - 1)]
if (command === 'pane-agent-resolve' && responses['require-global-title-owner'] && (process.argv.includes('--workspace') || process.argv.includes('--family'))) response = { ok: false, reason: 'no_matching_pane_evidence' }
console.log(JSON.stringify(response))
process.exit(0)
`
  )
}

test('integration: helper sets title for in_progress task', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [
        { id: '5691defd-aaaa-bbbb-cccc-dddddddddddd', title: 'Auto-reset stale-blocked', status: 'in_progress' }
      ],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id', '42',
    'codorq-runtime · cl-o47-D-99 · [working] 5691defd Auto-reset stale-blocked'
  ])
})

test('integration: helper writes both title fields so focus discovery can read one (task 80964dfd)', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  // Focus discovery reads tab_title first and falls back to window_title. Writing only tab_title
  // made this helper the writer of a field no reader ever saw populated, which is why focusing a
  // tmux-hosted pane silently matched nothing.
  const expected = 'codorq-runtime \u00b7 cl-o47-D-99 \u00b7 [idle]'
  assert.deepEqual(
    result.wezInvocations.map((argv) => argv[1]),
    ['set-tab-title', 'set-window-title'],
    'both title fields must be written'
  )
  for (const argv of result.wezInvocations) {
    assert.equal(argv[argv.length - 1], expected, `${argv[1]} must carry the same label`)
  }
})

test('integration: helper sets idle title when nothing is happening', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezArgs, ['cli', 'set-tab-title', '--pane-id', '42', 'codorq-runtime · cl-o47-D-99 · [idle]'])
})

test('integration: helper targets the current WezTerm pane when not inside tmux', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev',
      WEZTERM_PANE: '42'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezArgs, ['cli', 'set-tab-title', '--pane-id', '42', 'codorq-runtime · cl-o47-D-99 · [idle]'])
  assert.deepEqual(
    result.wezInvocations.map((argv) => argv[1]),
    ['set-tab-title', 'set-window-title'],
    'a direct WezTerm pane must receive each title field exactly once'
  )
  assert.ok(result.wezInvocations.every((argv) => argv.includes('--pane-id') && argv.includes('42')))
})

test('integration: helper sets assigned title for ready assignedToMe', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [
        { id: 'abcdef00-aaaa-bbbb-cccc-dddddddddddd', title: 'Do the thing', status: 'ready' }
      ],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id', '42',
    'codorq-runtime · cl-o47-D-99 · [assigned] abcdef00 Do the thing'
  ])
})

test('integration: helper sets waiting title for direct channel attention', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: [
        { topic: 'workspace/codorq-runtime/agent/claude-codorq-runtime-99', message: 'ping' }
      ]
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezArgs, ['cli', 'set-tab-title', '--pane-id', '42', 'codorq-runtime · cl-o47-D-99 · [waiting]'])
})

test('integration: helper renders lead/review label for lead in review_in_progress', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'lead,reviewer'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [
        { id: 'abcdef00-aaaa-bbbb-cccc-dddddddddddd', title: 'Review X', status: 'review_in_progress' }
      ],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id', '42',
    'codorq-runtime · cl-o47-LR-99 · [lead/review] abcdef00 Review X'
  ])
})

test('integration: helper routes through tmux when $TMUX is set', () => {
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.tmuxArgs, [
    'select-pane',
    '-t',
    '%900017',
    '-T',
    'cl-o47-D-99 dev o47 · idle'
  ])
})

test('integration: helper targets current process pane when TMUX_PANE is absent and active pane differs', () => {
  const result = runHelperTmux({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    tmuxListPanes: `%900000\t999999\ttns-codorq\t1\t0\n%900002\t${process.pid}\ttns-codorq\t1\t2\n`,
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900002', '-T'])
  assert.equal(result.tmuxArgs!.includes('%900000'), false, 'helper must not target the active pane')
})

test('integration: helper prefers TMUX_PANE over a different focused pane', () => {
  const result = runHelperTmux({
    tmuxPane: '%900857',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-473',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    tmuxListPanes: `%900001\t999999\ttns-codorq\t1\t1\n%900857\t${process.pid}\ttns-codorq\t1\t3\n`,
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900857', '-T'])
  assert.equal(result.tmuxArgs!.includes('%900001'), false, 'helper must not retitle the focused active-client pane')
})

test('integration: in tmux, helper also clears the outer WezTerm tab to a workspace-level title (regression: 6a590c5e)', () => {
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [
        { id: '5691defd-aaaa-bbbb-cccc-dddddddddddd', title: 'Some agent task', status: 'in_progress' }
      ],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)

  assert.deepEqual(result.tmuxArgs, [
    'select-pane',
    '-t',
    '%900017',
    '-T',
    'cl-o47-D-99 dev o47 · Some agent task'
  ], 'tmux pane title omits pane id because the pane border renders it separately')

  assert.ok(result.wezArgs, 'wezterm CLI should be invoked even in tmux mode to clear stale tab title')
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id',
    '2',
    'codorq-runtime · [tmux]'
  ], 'WezTerm tab title must be workspace-level (no per-agent label) when inside tmux')
})

test('restored tmux clients refresh distinct outer titles without binding agent identities', () => {
  const windows = [
    { pane_id: 6, tab_id: 6, window_id: 5, tty_name: '/dev/ttys009', tab_title: 'orb2 · [tmux]', window_title: 'orb2 · [tmux]' },
    { pane_id: 4, tab_id: 4, window_id: 3, tty_name: '/dev/ttys025', tab_title: 'orb2 · [tmux]', window_title: 'orb2 · [tmux]' }
  ]
  const labels = () => windows.map(({ tab_title, window_title }) => [tab_title, window_title])
  const before = labels()
  function refresh(pane: string, session: string, panes: string[], workspace: string, tty: string, expectedOuterPane: string) {
    const project = `/projects/${workspace}`
    const result = runHelperTmux({
      myWork: { ok: false, errorCode: 'agent_not_found' },
      env: {
        CODORQ_WORKSPACE_ID: workspace === 'orb2' ? 'acme-ledger' : 'orb2',
        CODORQ_WORKSPACE_DISPLAY_NAME: 'restored stale label',
        WEZTERM_PANE: expectedOuterPane === '6' ? '4' : '6'
      },
      tmuxPane: pane,
      tmuxClientTty: tty,
      tmuxSessionId: session === 'orb1' ? '$4' : '$5',
      tmuxListPanes: panes.map(id => `${id}\t${id === pane ? process.pid : 999999}\t${session}\t0\t0`).join('\n'),
      tmuxSessionPanePaths: panes.map(id => `${id}\t${project}`).join('\n'),
      weztermList: windows,
      cliResponses: {
        'workspace-resolve': [{ ok: true, workspace: { id: workspace } }],
        'pane-agent-resolve': [{ ok: false, reason: 'no_matching_pane_evidence' }]
      }
    })
    assert.equal(result.exitCode, 0)
    assert.notEqual(result.tmuxArgs?.[0], 'select-pane')
    assert.equal(result.cliInvocations.some(call => call[0] === 'workspace-my-work'), false)
    assert.deepEqual(result.wezInvocations, [
      ['cli', 'set-tab-title', '--pane-id', expectedOuterPane, `${workspace} · [tmux]`],
      ['cli', 'set-window-title', '--pane-id', expectedOuterPane, `${workspace} · [tmux]`]
    ])
    assert.deepEqual(result.cliInvocations.filter(call => call[0] === 'workspace-resolve'), [
      ['workspace-resolve', '--project', project]
    ])
    for (const [, command, , target, title] of result.wezInvocations) {
      const window = windows.find(entry => String(entry.pane_id) === target)
      assert.ok(window)
      if (command === 'set-tab-title') window.tab_title = title
      if (command === 'set-window-title') window.window_title = title
    }
  }

  refresh('%900011', 'orb1', ['%900011', '%900012'], 'acme-ledger', '/dev/ttys009', '6')
  refresh('%900019', 'orb2', ['%900019'], 'orb2', '/dev/ttys025', '4')
  refresh('%900012', 'orb1', ['%900011', '%900012'], 'acme-ledger', '/dev/ttys009', '6')
  const after = labels()
  assert.deepEqual(before, [['orb2 · [tmux]', 'orb2 · [tmux]'], ['orb2 · [tmux]', 'orb2 · [tmux]']])
  assert.deepEqual(after, [['acme-ledger · [tmux]', 'acme-ledger · [tmux]'], ['orb2 · [tmux]', 'orb2 · [tmux]']])
  console.log(JSON.stringify({ before, after }))
})

test('conflicting registered projects leave the outer title alone while a verified agent can refresh its pane', () => {
  const pane = '%900011'
  const env = {
    CODORQ_WORKSPACE_ID: 'acme-ledger',
    CODORQ_AGENT_ID: 'claude-acme-ledger-1',
    CODORQ_AGENT_FAMILY: 'claude'
  }
  const result = runHelperTmux({
    env,
    tmuxPane: pane,
    tmuxListPanes: `${pane}\t${process.pid}\tmixed\t0\t0`,
    tmuxSessionPanePaths: `${pane}\t/projects/acme-ledger\n%900012\t/projects/orb2`,
    myWork: { ok: true, displayName: 'cl-acme-alpha', myInProgress: [], assignedToMe: [] },
    cliResponses: {
      'workspace-resolve': [
        { ok: true, workspace: { id: 'acme-ledger' } },
        { ok: true, workspace: { id: 'orb2' } }
      ]
    }
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezInvocations, [])
  assert.deepEqual(result.tmuxArgs?.slice(0, 4), ['select-pane', '-t', pane, '-T'])
  assert.match(result.tmuxArgs?.[4] || '', /cl-acme-alpha/)
})

test('integration: in tmux, helper scopes the outer tab title to WEZTERM_PANE', () => {
  const result = runHelperTmux({
    tmuxPane: '%900018',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev',
      WEZTERM_PANE: '42'
    },
    tmuxClientTty: '/dev/ttys018',
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id',
    '42',
    'codorq-runtime · [tmux]'
  ])
})

test('integration: in tmux, helper resolves the outer tab from the tmux client tty', () => {
  const result = runHelperTmux({
    tmuxPane: '%900019',
    tmuxClientTty: '/dev/ttys017',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id',
    '2',
    'codorq-runtime · [tmux]'
  ])
})

test('integration: in tmux, helper exits 0 when wezterm binary is missing (silent fallback)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tab-title-tmux-no-wez-'))
  try {
    const fakeDist = join(dir, 'fake-cli.mjs')
    writeFileSync(
      fakeDist,
      `console.log(${JSON.stringify(JSON.stringify({ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-99', myInProgress: [], assignedToMe: [], channelAttention: [] }))})\nprocess.exit(0)\n`
    )

    const tmuxScript = join(dir, 'tmux')
    const tmuxLog = join(dir, 'tmux-args.log')
    writeFileSync(
      tmuxScript,
      `#!/bin/sh\nprintf '%s\\n' "$#" "$@" > ${JSON.stringify(tmuxLog)}\nexit 0\n`
    )
    chmodSync(tmuxScript, 0o755)

    const baseEnv = { ...process.env }
    delete baseEnv.TMUX
    delete baseEnv.TMUX_PANE
    const result = spawnSync(process.execPath, [helperPath, '--debug'], {
      encoding: 'utf-8',
      env: {
        ...baseEnv,
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
        CODORQ_AGENT_FAMILY: 'claude',
        CODORQ_AGENT_ROLES: 'dev',
        CODORQ_AGENT_TAB_TITLE_DIST: fakeDist,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxScript,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(dir, 'no-such-wezterm'),
        TMUX: '/tmp/fake-tmux-socket,1,0',
        TMUX_PANE: '%900017'
      }
    })

    assert.equal(result.status ?? -1, 0, `helper should exit 0 when wezterm is missing inside tmux; stderr: ${result.stderr}`)

    const raw = readFileSync(tmuxLog, 'utf-8').trim().split('\n')
    const count = Number(raw[0])
    const tmuxArgs = raw.slice(1, count + 1)
    assert.deepEqual(tmuxArgs.slice(0, 4), ['select-pane', '-t', '%900017', '-T'], 'tmux pane title still applied when wezterm absent')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('integration: explicit TMUX_PANE is enough for tmux pane-title mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tab-title-explicit-pane-'))
  try {
    const fakeDist = join(dir, 'fake-cli.mjs')
    writeFakeCli(fakeDist, {
      ok: true,
      workspaceId: 'codorq-runtime',
      agentId: 'codex-codorq-runtime-138',
      displayName: 'cx-codorq-zeta',
      family: 'codex',
      model: 'gpt-5.5',
      roles: ['lead', 'dev', 'reviewer', 'qa']
    })

    const tmuxScript = join(dir, 'tmux')
    const tmuxLog = join(dir, 'tmux-args.log')
    writeFileSync(
      tmuxScript,
      `#!/bin/sh\nprintf '%s\\n' "$#" "$@" > ${JSON.stringify(tmuxLog)}\nexit 0\n`
    )
    chmodSync(tmuxScript, 0o755)

    const wezScript = join(dir, 'wezterm')
    const wezLog = join(dir, 'wezterm-args.log')
    writeFileSync(
      wezScript,
      `#!/bin/sh\nprintf '%s\\n' "$#" "$@" > ${JSON.stringify(wezLog)}\nexit 0\n`
    )
    chmodSync(wezScript, 0o755)

    const baseEnv = { ...process.env }
    delete baseEnv.TMUX
    delete baseEnv.TMUX_PANE
    const result = spawnSync(process.execPath, [helperPath, '--debug'], {
      encoding: 'utf-8',
      env: {
        ...baseEnv,
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ID: 'codex-codorq-runtime-138',
        CODORQ_AGENT_TAB_TITLE_DIST: fakeDist,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxScript,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: wezScript,
        TMUX_PANE: '%900002'
      }
    })

    assert.equal(result.status ?? -1, 0, `helper should treat TMUX_PANE as tmux mode; stderr: ${result.stderr}`)
    const raw = readFileSync(tmuxLog, 'utf-8').trim().split('\n')
    const count = Number(raw[0])
    const tmuxArgs = raw.slice(1, count + 1)
    assert.deepEqual(tmuxArgs.slice(0, 4), ['select-pane', '-t', '%900002', '-T'])
    assert.match(tmuxArgs[4], /cx-codorq-zeta LDRQ gpt-5\.5 · idle/)
    assert.equal(existsSync(wezLog), false, 'unresolved outer client must not write a default focused tab')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('integration: in tmux, helper resolves missing agent id from runtime pane evidence before marking unbound', () => {
  const result = runHelperTmux({
    tmuxPane: '%900002',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: '',
      CODORQ_AGENT_ROLES: ''
    },
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [
        {
          ok: true,
          workspaceId: 'codorq-runtime',
          agentId: 'codex-codorq-runtime-137',
          sessionId: 'codex-codorq-runtime-134',
          family: 'codex',
          displayName: 'cx-codorq-beta',
          evidence: ['runtime_session.primaryPaneId']
        }
      ],
      'workspace-my-work': [
        {
          ok: true,
          displayName: 'cx-codorq-beta',
          family: 'codex',
          model: 'gpt-5',
          roles: ['reviewer', 'qa'],
          assignedToMe: [],
          myInProgress: [],
          channelAttention: []
        }
      ]
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900002', '-T'])
  assert.match(result.tmuxArgs![4], /cx-codorq-beta RQ gpt5 · idle/)
  assert.doesNotMatch(result.tmuxArgs![4], /unbound/)
})

test('integration: in tmux, helper resolves missing workspace and agent id from runtime pane evidence before marking unbound', () => {
  const result = runHelperTmux({
    tmuxPane: '%900002',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: '',
      CODORQ_AGENT_ROLES: ''
    },
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [
        {
          ok: true,
          workspaceId: 'codorq-runtime',
          agentId: 'codex-codorq-runtime-137',
          sessionId: 'codex-codorq-runtime-134',
          family: 'codex',
          displayName: 'cx-codorq-beta',
          evidence: ['runtime_session.primaryPaneId']
        }
      ],
      'workspace-my-work': [
        {
          ok: true,
          displayName: 'cx-codorq-beta',
          family: 'codex',
          model: 'gpt-5',
          roles: ['reviewer', 'qa'],
          assignedToMe: [],
          myInProgress: [],
          channelAttention: []
        }
      ]
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900002', '-T'])
  assert.match(result.tmuxArgs![4], /cx-codorq-beta RQ gpt5 · idle/)
  assert.doesNotMatch(result.tmuxArgs![4], /unbound/)
})

test('integration: in tmux, helper refuses unsafe single-candidate channel-state inference without a pid match', () => {
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'qa',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    stateFiles: [
      {
        agent: 'claude',
        agentId: 'claude-codorq-runtime-268',
        workspaceId: 'codorq-runtime',
        watchPid: 9999994
      }
    ],
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'unverified/foreign identity leaves existing title untouched')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, helper ignores stale env agent id when family arg changes', () => {
  const result = runHelperTmux({
    tmuxPane: '%900017',
    args: ['--family', 'claude'],
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'antigravity-codorq-runtime-22',
      CODORQ_AGENT_FAMILY: 'antigravity',
      CODORQ_AGENT_MODEL: 'Gemini 3.5 Flash (High)',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'family mismatch leaves the physical owner title unchanged')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, helper refuses a cross-family label when the declared family disagrees with the resolved agent id (antigravity pane, foreign evidence)', () => {
  // Task 95924388: an antigravity `agy` pane that declares family=antigravity must not be
  // stamped with a cl-/cx- label when pane/channel-state evidence resolves a foreign-family
  // agent id (the observed `cx-codorq-epsilon` mislabel on agy pane %900686). The helper must
  // preserve the physical owner title and surface the refusal in stderr.
  const result = runHelperTmux({
    tmuxPane: '%900686',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_FAMILY: 'antigravity',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [
        {
          ok: true,
          workspaceId: 'codorq-runtime',
          agentId: 'claude-codorq-runtime-468',
          family: 'claude',
          displayName: 'cl-codorq-epsilon',
          evidence: ['runtime_session.primaryPaneId']
        }
      ],
      'workspace-my-work': [
        { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
      ]
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'cross-family refusal leaves the physical owner title unchanged')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, helper refuses to project an explicit env agent label onto a pane owned by another live agent', () => {
  // QA finding 8a482ea1: running `npm run agent:title` from a pane carrying a stale
  // CODORQ_AGENT_ID (e.g. the lead pane inheriting another agent's env) projected that
  // agent's label onto the pane. Pane evidence resolves the true live owner; when it
  // differs from the explicit env id, the helper must refuse and mark the pane unbound
  // instead of stamping the foreign label.
  const result = runHelperTmux({
    tmuxPane: '%900001',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-463',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: { ok: true, displayName: 'cl-codorq-beta', family: 'claude', model: 'opus-4.8', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [
        {
          ok: true,
          workspaceId: 'codorq-runtime',
          agentId: 'codex-codorq-runtime-123',
          family: 'codex',
          displayName: 'cx-codorq-delta',
          evidence: ['runtime_session.primaryPaneId']
        }
      ],
      'workspace-my-work': [
        { ok: true, displayName: 'cl-codorq-beta', family: 'claude', model: 'opus-4.8', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] }
      ]
    }
  })
  assert.equal(result.exitCode, 0)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'unverified/foreign identity leaves existing title untouched')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, helper still stamps the explicit env label when pane evidence confirms the same agent', () => {
  // Guard must not over-trigger: when pane evidence resolves the SAME agent as the env id,
  // the normal label is applied.
  const result = runHelperTmux({
    tmuxPane: '%900001',
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-463',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: { ok: true, displayName: 'cl-codorq-beta', family: 'claude', model: 'opus-4.8', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [
        { ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-463', family: 'claude', displayName: 'cl-codorq-beta', evidence: ['runtime_session.primaryPaneId'] }
      ],
      'workspace-my-work': [
        { ok: true, displayName: 'cl-codorq-beta', family: 'claude', model: 'opus-4.8', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] }
      ]
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900001', '-T'])
  assert.ok(
    !result.tmuxArgs![4].includes('unbound'),
    `same-agent pane evidence must keep the normal label; got: ${result.tmuxArgs![4]}`
  )
  assert.ok(
    result.tmuxArgs![4].includes('cl-codorq-beta'),
    `expected the agent label; got: ${result.tmuxArgs![4]}`
  )
})

test('integration: helper silently exits when env vars are missing', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: ''
    },
    myWork: { ok: true }
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.wezArgs, null, 'wezterm should not be invoked when env vars missing')
})

test('integration: helper infers workspace and agent from channel state by watch pid', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: String(process.pid)
    },
    stateFiles: [
      {
        agent: 'claude',
        agentId: 'claude-codorq-runtime-99',
        workspaceId: 'codorq-runtime',
        watchPid: process.pid, weztermPane: '42'
      }
    ],
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.wezArgs, ['cli', 'set-tab-title', '--pane-id', '42', 'codorq-runtime · cl-o47-D-99 · [idle]'])
})

test('integration: in tmux, helper rehydrates identity from channel-state by matching tmux pane id after restart (027fb076)', () => {
  // Post-restart: env agent id is missing and the recorded watch pid no longer
  // matches (9999994 != 9999), but the channel-state entry recorded this pane id.
  // The pane-id match must rehydrate identity instead of leaving it unbound.
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'qa',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-268' }] },
    stateFiles: [
      {
        agent: 'claude',
        agentId: 'claude-codorq-runtime-268',
        workspaceId: 'codorq-runtime',
        tmuxPane: '%900017',
        watchPid: 9999994
      }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900017', '-T'])
  assert.notEqual(
    result.tmuxArgs![4],
    'unbound · run c / report identity',
    'pane identity must be rehydrated via pane-id match, not left unbound'
  )
  assert.ok(
    result.tmuxArgs![4].includes('268'),
    `rehydrated title should carry the recovered agent identity; got: ${result.tmuxArgs![4]}`
  )
})

test('integration: in tmux, helper retries stale channel-state identity through runtime pane evidence', () => {
  const result = runHelperTmux({
    tmuxPane: '%900003',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'reviewer',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    stateFiles: [
      {
        agent: 'claude',
        agentId: 'claude-codorq-runtime-330',
        workspaceId: 'codorq-runtime',
        tmuxPane: '%900003',
        watchPid: 9999994
      }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'workspace-my-work': [
        {
          ok: false,
          workspaceId: 'codorq-runtime',
          agentId: 'claude-codorq-runtime-330',
          reconnectRequired: true,
          errorCode: 'agent_not_active'
        },
        {
          ok: true,
          displayName: 'cl-codorq-gamma',
          assignedToMe: [],
          myInProgress: [],
          channelAttention: []
        }
      ],
      'pane-agent-resolve': [
        {
          ok: true,
          workspaceId: 'codorq-runtime',
          agentId: 'claude-codorq-runtime-331',
          family: 'claude',
          displayName: 'cl-codorq-gamma',
          evidence: ['runtime_session.primaryPaneId']
        }
      ]
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.tmuxArgs!.slice(0, 4), ['select-pane', '-t', '%900003', '-T'])
  assert.equal(result.tmuxArgs![4], 'cl-codorq-gamma reviewer o48 · idle')
})

test('integration: in tmux, pane-id match disambiguates the correct agent among multiple stale claude channel-state entries (027fb076)', () => {
  // The 02be62a8 finding: four live claude panes all show `unbound`. With pane ids
  // recorded in channel-state, each pane resolves to ITS OWN identity rather than
  // being rejected as an ambiguous multi-candidate set.
  const result = runHelperTmux({
    tmuxPane: '%900005',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_MODEL: 'opus-4.8',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-402' }] },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-401', workspaceId: 'codorq-runtime', tmuxPane: '%900003', watchPid: 9999991 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-402', workspaceId: 'codorq-runtime', tmuxPane: '%900005', watchPid: 9999992 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-403', workspaceId: 'codorq-runtime', tmuxPane: '%900007', watchPid: 9999993 }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.ok(
    result.tmuxArgs![4].includes('402'),
    `pane %900005 must resolve to agent 402; got: ${result.tmuxArgs![4]}`
  )
  assert.ok(
    !result.tmuxArgs![4].includes('401') && !result.tmuxArgs![4].includes('403'),
    `pane %900005 must not resolve to a different pane's agent; got: ${result.tmuxArgs![4]}`
  )
})

test('integration: in tmux, two distinct identities claiming the SAME pane are ambiguous — no identity is projected (8689d030)', () => {
  // Stale prior occupant: a pane (%900017) is claimed by both the previous occupant and
  // the current one. With no env identity and no current-pid disambiguation, the
  // helper must NOT project either identity onto the pane; it falls back to the
  // explicit unbound diagnostic instead of guessing the freshest.
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-330', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: 9999991 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-401', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: 9999992 }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'unverified/foreign identity leaves existing title untouched')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, current process pid disambiguates among same-pane claimants (8689d030)', () => {
  // Same reused pane (%900017) claimed by a stale prior occupant and the current agent,
  // but the current process pid matches exactly one claimant — that one is current.
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999992'
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-401' }] },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-330', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: 9999991 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-401', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: 9999992 }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.ok(
    result.tmuxArgs![4].includes('401') && !result.tmuxArgs![4].includes('330'),
    `current-pid claimant (401) must win; got: ${result.tmuxArgs![4]}`
  )
})

test('integration: in tmux, title recovery prunes a dead same-pane claimant and binds the live pane owner', () => {
  const result = runHelperTmux({
    tmuxPane: '%900017',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-401' }] },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-330', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: 9999991 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-401', workspaceId: 'codorq-runtime', tmuxPane: '%900017', watchPid: process.pid }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.ok(
    result.tmuxArgs![4].includes('401') && !result.tmuxArgs![4].includes('330'),
    `dead same-pane claimant must be pruned before retrying identity inference; got: ${result.tmuxArgs![4]}`
  )
  assert.deepEqual(result.stateFiles, ['state-1.json'], 'only the live claimant remains in channel-state')
})

test('integration: in tmux, the SAME identity claiming two distinct panes is not projected onto either (8689d030 / 99668235)', () => {
  // Duplicate-identity-across-panes: cl-341 recorded for both %900003 and %900005. Querying %900005
  // with no current-pid match must show the unbound diagnostic, not project cl-341
  // (the duplicate-title-across-panes bug from live validation).
  const result = runHelperTmux({
    tmuxPane: '%900005',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-341', workspaceId: 'codorq-runtime', tmuxPane: '%900003', watchPid: process.pid },
      { agent: 'claude', agentId: 'claude-codorq-runtime-341', workspaceId: 'codorq-runtime', tmuxPane: '%900005', watchPid: process.pid }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0)
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane', 'unverified/foreign identity leaves existing title untouched')
  assert.equal(result.wezInvocations.length, 0)
})

test('integration: in tmux, title recovery prunes a dead duplicate-across-panes claim and binds the surviving pane', () => {
  const result = runHelperTmux({
    tmuxPane: '%900005',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: '9999'
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-341' }] },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-341', workspaceId: 'codorq-runtime', tmuxPane: '%900003', watchPid: 9999991 },
      { agent: 'claude', agentId: 'claude-codorq-runtime-341', workspaceId: 'codorq-runtime', tmuxPane: '%900005', watchPid: process.pid }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.ok(
    result.tmuxArgs![4].includes('341') && !result.tmuxArgs![4].includes('unbound'),
    `dead duplicate-across-panes claim must be pruned and the live pane rebound; got: ${result.tmuxArgs![4]}`
  )
  assert.deepEqual(result.stateFiles, ['state-1.json'], 'only the surviving pane claim remains')
})

test('integration: in tmux, live pid match recovers a pane even when channel-state lacks a tmux pane id', () => {
  const result = runHelperTmux({
    tmuxPane: '%900709',
    env: {
      CODORQ_WORKSPACE_ID: '',
      CODORQ_AGENT_ID: '',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_WATCH_PID: String(process.pid)
    },
    cliResponses: { 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'claude-codorq-runtime-709' }] },
    stateFiles: [
      { agent: 'claude', agentId: 'claude-codorq-runtime-709', workspaceId: 'codorq-runtime', watchPid: process.pid }
    ],
    myWork: { ok: true, assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux select-pane should be invoked')
  assert.ok(
    result.tmuxArgs![4].includes('709') && !result.tmuxArgs![4].includes('unbound'),
    `live watchPid match must recover no_current_channel_state pane; got: ${result.tmuxArgs![4]}`
  )
})

test('integration: helper silently exits when wezterm binary is missing (ENOENT)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-tab-title-'))
  try {
    const fakeDist = join(dir, 'fake-cli.mjs')
    writeFileSync(
      fakeDist,
      `console.log(${JSON.stringify(JSON.stringify({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }))})\nprocess.exit(0)\n`
    )

    const baseEnv = { ...process.env }
    delete baseEnv.TMUX
    delete baseEnv.TMUX_PANE
    const result = spawnSync(process.execPath, [helperPath, '--debug'], {
      encoding: 'utf-8',
      env: {
        ...baseEnv,
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
        CODORQ_AGENT_FAMILY: 'claude',
        CODORQ_AGENT_ROLES: 'dev',
        CODORQ_AGENT_TAB_TITLE_DIST: fakeDist,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(dir, 'this-binary-does-not-exist')
      }
    })

    assert.equal(result.status ?? -1, 0, `helper should exit 0 when wezterm missing; stderr: ${result.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('integration: in tmux, helper refuses any title write when its own pane cannot be resolved (no active-pane fallback)', () => {
  const result = runHelperTmux({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    tmuxListPanes: '%900000\t999999\ttns-codorq\t1\t0\n',
    myWork: {
      ok: true,
      assignedToMe: [],
      myInProgress: [],
      channelAttention: []
    }
  })

  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.ok(result.tmuxArgs, 'tmux should be probed for panes')
  assert.notEqual(result.tmuxArgs![0], 'select-pane', 'helper must not issue any select-pane without a resolved pane target')
  assert.ok(
    result.stderr.includes('refusing to retitle'),
    `helper should report the refusal; stderr: ${result.stderr}`
  )
})

test('integration: helper falls back to workspace-bootstrap when workspace-my-work is not live', () => {
  const result = runHelper({
    env: {
      CODORQ_WORKSPACE_ID: 'codorq-runtime',
      CODORQ_AGENT_ID: 'claude-codorq-runtime-99',
      CODORQ_AGENT_FAMILY: 'claude',
      CODORQ_AGENT_MODEL: 'opus-4.7',
      CODORQ_AGENT_ROLES: 'dev'
    },
    myWork: { ok: false, errorCode: 'agent_not_live' },
    cliResponses: {
      'workspace-my-work': [{ ok: false, errorCode: 'agent_not_live' }],
      'workspace-bootstrap': [{
        ok: true,
        bootstrap: {
          me: {
            id: 'claude-codorq-runtime-99',
            displayName: 'cl-o47-D-99',
            family: 'claude',
            roles: ['dev'],
            model: 'opus-4.7',
            metadata: {}
          }
        }
      }]
    }
  })
  assert.equal(result.exitCode, 0, `helper exit non-zero; stderr: ${result.stderr}`)
  assert.deepEqual(result.wezArgs, [
    'cli',
    'set-tab-title',
    '--pane-id', '42',
    'codorq-runtime · cl-o47-D-99 · [idle]'
  ])
})

for (const reason of ['no_matching_pane_evidence', 'ambiguous_pane_evidence', 'process_table_unavailable']) {
  test(`integration: unresolved global title owner ${reason} leaves titles untouched`, () => {
    const result = runHelperTmux({ tmuxPane: '%900028', env: { CODORQ_WORKSPACE_ID: 'ws-takeo', CODORQ_AGENT_ID: 'claude-ws-takeo-1' }, myWork: { ok: true }, cliResponses: { 'pane-agent-resolve': [{ ok: false, reason }] } })
    assert.notEqual(result.tmuxArgs?.[0], 'select-pane')
    assert.equal(result.wezInvocations.length, 0)
  })
}
test('integration: global title check refuses Gamma owner across workspace and family', () => {
  const result = runHelperTmux({ tmuxPane: '%900028', env: { CODORQ_WORKSPACE_ID: 'ws-takeo', CODORQ_AGENT_ID: 'claude-ws-takeo-1', CODORQ_AGENT_FAMILY: 'claude' }, myWork: { ok: true }, cliResponses: { 'require-global-title-owner': [{}], 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'antigravity-codorq-runtime-178' }] } })
  assert.notEqual(result.tmuxArgs?.[0], 'select-pane')
  assert.match(result.stderr, /ownership unresolved or foreign/)
  assert.equal(result.wezInvocations.length, 0)
})
test('integration: global same-owner title check preserves title writes', () => {
  const result = runHelperTmux({ tmuxPane: '%900028', env: { CODORQ_WORKSPACE_ID: 'codorq-runtime', CODORQ_AGENT_ID: 'antigravity-codorq-runtime-178', CODORQ_AGENT_FAMILY: 'antigravity' }, myWork: { ok: true }, cliResponses: { 'require-global-title-owner': [{}], 'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'antigravity-codorq-runtime-178' }] } })
  assert.equal(result.tmuxArgs?.[0], 'select-pane')
  assert.equal(result.tmuxArgs?.[2], '%900028')
})

for (const scenario of ['foreign', 'foreign-workspace', 'missing-claim', 'dead-claim', 'ambiguous', 'missing-pane', 'list-error', 'process-error', 'different-tty', 'shared-tmux-tab', 'missing-pane-id'] as const) {
  test(`direct WezTerm title refuses unverified ownership: ${scenario}`, () => {
    const claim = { agent: 'claude', agentId: 'claude-ws-takeo-1', workspaceId: 'ws-takeo', weztermPane: '42', watchPid: process.pid }
    const states: Record<string, unknown>[] = scenario === 'missing-claim' ? [] : [
      { ...claim, ...(scenario === 'foreign' ? { agent: 'antigravity', agentId: 'antigravity-codorq-runtime-178', workspaceId: 'codorq-runtime' } : {}),
        ...(scenario === 'foreign-workspace' ? { workspaceId: 'codorq-runtime' } : {}),
        ...(scenario === 'dead-claim' ? { watchPid: 99999999 } : {}),
        ...(scenario === 'shared-tmux-tab' ? { tmuxPane: '%900028' } : {}) }
    ]
    if (scenario === 'ambiguous') states.push({ ...claim, agentId: 'antigravity-codorq-runtime-178', workspaceId: 'codorq-runtime' })
    const result = runHelper({
      env: { CODORQ_WORKSPACE_ID: 'ws-takeo', CODORQ_AGENT_ID: 'claude-ws-takeo-1', CODORQ_AGENT_FAMILY: 'claude', WEZTERM_PANE: scenario === 'missing-pane-id' ? '' : '42' },
      myWork: { ok: true }, stateFiles: states,
      weztermList: scenario === 'missing-pane' ? [] : [{ pane_id: 42, tty_name: '/dev/ttys042' }],
      weztermListStatus: scenario === 'list-error' ? 1 : 0,
      processStatus: scenario === 'process-error' ? 1 : 0,
      processTty: scenario === 'different-tty' ? 'ttys099' : 'ttys042'
    })
    assert.equal(result.exitCode, 0)
    assert.deepEqual(result.wezInvocations, [], 'neither tab nor window title may be written')
    assert.match(result.stderr, /ownership unresolved or foreign/)
  })
}

test('direct WezTerm owner lookup is global and permits a process-backed Gamma owner', () => {
  const result = runHelper({
    env: { CODORQ_WORKSPACE_ID: 'codorq-runtime', CODORQ_AGENT_ID: 'antigravity-codorq-runtime-178', CODORQ_AGENT_FAMILY: 'antigravity', WEZTERM_PANE: '42' },
    myWork: { ok: true }, stateFiles: [
      { agent: 'antigravity', agentId: 'antigravity-codorq-runtime-178', workspaceId: 'codorq-runtime', weztermPane: '42', watchPid: process.pid },
      { agent: 'claude', agentId: 'claude-ws-takeo-1', workspaceId: 'ws-takeo', weztermPane: '99', watchPid: process.pid }
    ]
  })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.wezInvocations.map((args) => args[1]), ['set-tab-title', 'set-window-title'])
  assert.ok(result.wezInvocations.every((args) => args.includes('--pane-id') && args.includes('42')))
  assert.match(result.wezArgs?.at(-1) || '', /antigravity|ag-/)
})

test('integration: stale workspace display hint cannot label a different bound workspace', () => {
  const result = runHelperTmux({
    tmuxPane: '%900030',
    args: ['--workspace', 'codorq-runtime'],
    env: { CODORQ_WORKSPACE_ID: 'foreign-workspace', CODORQ_WORKSPACE_DISPLAY_NAME: 'Foreign display', CODORQ_AGENT_ID: '' },
    myWork: { ok: true, displayName: 'cx-codorq-alpha', family: 'codex', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] },
    cliResponses: {
      'pane-agent-resolve': [{ ok: true, workspaceId: 'codorq-runtime', agentId: 'codex-codorq-runtime-388', family: 'codex', evidence: ['runtime_session.primaryPaneId'] }]
    }
  })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.ok(result.wezInvocations.length === 2, 'both title fields must be written to the resolved client')
  for (const args of result.wezInvocations) {
    assert.equal(args.at(-1), 'codorq-runtime · [tmux]')
    assert.deepEqual(args.slice(2, 4), ['--pane-id', '2'])
  }
})

test('integration: long workspace labels retain the marker needed by the native formatter', () => {
  const result = runHelperTmux({
    tmuxPane: '%900031',
    env: { CODORQ_WORKSPACE_ID: 'codorq-runtime', CODORQ_WORKSPACE_DISPLAY_NAME: 'Workspace'.repeat(40), CODORQ_AGENT_ID: 'codex-codorq-runtime-388' },
    myWork: { ok: true, displayName: 'cx-codorq-alpha', family: 'codex', roles: ['dev'], assignedToMe: [], myInProgress: [], channelAttention: [] }
  })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.wezInvocations.length, 2)
  for (const args of result.wezInvocations) assert.match(args.at(-1)!, /… · \[tmux\]$/)
})


for (const sameOwner of [true, false]) {
  test(`Codex title refresh requests native observation only with exact global owner: ${sameOwner}`, () => {
    const result = runHelperTmux({
      tmuxPane: '%900050',
      env: { CODORQ_WORKSPACE_ID: 'codorq-runtime', CODORQ_AGENT_ID: 'codex-codorq-runtime-99', CODORQ_AGENT_FAMILY: 'codex', CODORQ_AGENT_MODEL: 'gpt-6-luna-high' },
      myWork: { ok: true, family: 'codex', model: 'gpt-6-sol', effortLevel: 'medium', roles: ['dev'], displayName: 'cx-codorq-alpha', myInProgress: [], assignedToMe: [] },
      cliResponses: { 'pane-agent-resolve': [{ ok: true, agentId: sameOwner ? 'codex-codorq-runtime-99' : 'codex-codorq-runtime-100', workspaceId: 'codorq-runtime', family: 'codex' }] }
    })
    assert.equal(result.exitCode, 0, result.stderr)
    const read = result.cliInvocations.find(argv => argv[0] === 'workspace-my-work')!
    assert.equal(read.includes('--observe-model-pane'), sameOwner)
    if (sameOwner) {
      assert.equal(read[read.indexOf('--observe-model-pane') + 1], '%900050')
      assert.match(result.tmuxArgs?.at(-1) || '', /gpt-6-sol/)
      assert.doesNotMatch(result.tmuxArgs?.at(-1) || '', /luna|high/)
    } else assert.equal(result.tmuxArgs?.includes('select-pane') || false, false)
    assert.equal(result.cliInvocations.some(argv => argv[0] === 'agent-register'), false)
  })
}
