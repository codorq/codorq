import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FOCUS_PANE_ID_PLACEHOLDER,
  TerminalAttachRequest,
  WezTermAttachProvider
} from '../src/execution/terminal-provider.js'

const linuxHome = ['', 'home', 'user'].join('/')

function request(overrides: Partial<TerminalAttachRequest> = {}): TerminalAttachRequest {
  return {
    tmuxSessionName: 'tns-codorq-ws123-abcd1234',
    host: { hostId: 'host-a', kind: 'local' },
    workspaceCwd: '/tmp/ws123',
    windowLabel: 'codorq · ws123 · agent-1',
    preferExisting: false,
    ...overrides
  }
}

test('WezTermAttachProvider exposes its name', () => {
  const provider = new WezTermAttachProvider()
  assert.equal(provider.name, 'wezterm')
})

test('local host with preferExisting=false emits only spawn', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(request())

  assert.equal(plan.provider, 'wezterm')
  assert.equal(plan.discovery, undefined)
  assert.equal(plan.matchPolicy, undefined)
  assert.equal(plan.focus, undefined)

  assert.equal(plan.spawn.command, 'wezterm')
  assert.ok(plan.spawn.args.includes('cli'))
  assert.ok(plan.spawn.args.includes('spawn'))
  assert.ok(plan.spawn.args.includes('--new-window'))

  const titleIdx = plan.spawn.args.indexOf('--window-title')
  assert.ok(titleIdx >= 0, '--window-title flag must be present')
  assert.equal(plan.spawn.args[titleIdx + 1], 'codorq · ws123 · agent-1')

  const sepIdx = plan.spawn.args.indexOf('--')
  assert.ok(sepIdx > titleIdx, '-- separator must follow the title')

  const shellArgv = plan.spawn.args.slice(sepIdx + 1)
  assert.equal(shellArgv[0], 'bash')
  assert.equal(shellArgv[1], '-lc')
  assert.ok(shellArgv[2].includes(`tmux attach -t 'tns-codorq-ws123-abcd1234'`))
  assert.ok(shellArgv[2].includes(`cd '/tmp/ws123'`))

  assert.equal(plan.spawn.cwd, '/tmp/ws123')
})

test('WSL host wraps attach argv in wsl -d <distro> -- bash -lc', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(
    request({
      host: { hostId: 'host-w', kind: 'wsl', wslDistro: 'Ubuntu-22.04' },
      workspaceCwd: `${linuxHome}/ws123`
    })
  )

  const sepIdx = plan.spawn.args.indexOf('--')
  const shellArgv = plan.spawn.args.slice(sepIdx + 1)
  assert.equal(shellArgv[0], 'wsl')
  assert.equal(shellArgv[1], '-d')
  assert.equal(shellArgv[2], 'Ubuntu-22.04')
  assert.equal(shellArgv[3], '--')
  assert.equal(shellArgv[4], 'bash')
  assert.equal(shellArgv[5], '-lc')
  assert.ok(shellArgv[6].includes(`tmux attach -t 'tns-codorq-ws123-abcd1234'`))
  assert.ok(shellArgv[6].includes(`cd '${linuxHome}/ws123'`))

  assert.equal(plan.spawn.cwd, undefined, 'WSL plan must not set host-side cwd (path is WSL-namespaced)')
})

test('WSL host without wslDistro throws a descriptive error', () => {
  const provider = new WezTermAttachProvider()
  assert.throws(
    () => provider.planAttach(request({ host: { hostId: 'host-w', kind: 'wsl' } })),
    /wslDistro/
  )
})

test('preferExisting=true emits discovery, matchPolicy, focus, and spawn fallback', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(request({ preferExisting: true }))

  assert.ok(plan.discovery, 'discovery invocation expected')
  assert.equal(plan.discovery!.command, 'wezterm')
  assert.deepEqual(plan.discovery!.args, ['cli', 'list', '--format', 'json'])

  assert.ok(plan.matchPolicy, 'matchPolicy expected')
  assert.equal(plan.matchPolicy!.expectedLabel, 'codorq · ws123 · agent-1')

  assert.ok(plan.focus, 'focus invocation expected')
  assert.equal(plan.focus!.command, 'wezterm')
  assert.deepEqual(plan.focus!.args, ['cli', 'activate-pane', '--pane-id', FOCUS_PANE_ID_PLACEHOLDER])
  assert.ok(plan.focus!.args.includes(FOCUS_PANE_ID_PLACEHOLDER), 'focus args must contain the pane-id placeholder')

  assert.ok(plan.spawn, 'spawn fallback expected even when preferExisting=true')
})

test('single quotes inside cwd and session name are POSIX-escaped', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(
    request({
      tmuxSessionName: `evil'name`,
      workspaceCwd: `/tmp/it's-weird`
    })
  )
  const sepIdx = plan.spawn.args.indexOf('--')
  const shellCmd = plan.spawn.args[sepIdx + 3]
  assert.ok(shellCmd.includes(`'evil'\\''name'`), 'session name single quote must be escaped')
  assert.ok(shellCmd.includes(`'/tmp/it'\\''s-weird'`), 'cwd single quote must be escaped')
})

test('env from request propagates to the spawn invocation', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(
    request({ env: { CODORQ_SESSION_ID: 'sess-xyz', CODORQ_AGENT_ID: 'agent-1' } })
  )
  assert.deepEqual(plan.spawn.env, {
    CODORQ_SESSION_ID: 'sess-xyz',
    CODORQ_AGENT_ID: 'agent-1'
  })
})

test('spawn description mentions window label and tmux session name', () => {
  const provider = new WezTermAttachProvider()
  const plan = provider.planAttach(request())
  assert.ok(plan.spawn.description.includes('codorq · ws123 · agent-1'))
  assert.ok(plan.spawn.description.includes('tns-codorq-ws123-abcd1234'))
})
