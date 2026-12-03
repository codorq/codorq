import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCurrentWeztermPane } from '../scripts/lib/current-wezterm-pane.mjs'

test('explicit WEZTERM_PANE wins without querying the WezTerm client', () => {
  let calls = 0
  const pane = resolveCurrentWeztermPane({
    env: { WEZTERM_PANE: '42' },
    spawnSync: () => {
      calls += 1
      return { status: 0, stdout: '[]' }
    }
  })

  assert.equal(pane, '42')
  assert.equal(calls, 0)
})

test('tmux fallback maps the current tty to the owning WezTerm pane', () => {
  const calls: string[][] = []
  const pane = resolveCurrentWeztermPane({
    env: { WEZTERM_PANE: '' },
    ttyPath: '/dev/ttys017',
    spawnSync: (command: string, args: string[]) => {
      calls.push([command, ...args])
      return {
        status: 0,
        stdout: JSON.stringify([
          { pane_id: 1, tty_name: '/dev/ttys008' },
          { pane_id: 2, tty_name: '/dev/ttys017' }
        ])
      }
    }
  })

  assert.equal(pane, '2')
  assert.deepEqual(calls, [['wezterm', 'cli', 'list', '--format', 'json']])
})

test('tmux fallback maps the current tmux client tty to the owning WezTerm pane', () => {
  const calls: string[][] = []
  const pane = resolveCurrentWeztermPane({
    env: {},
    tmuxBin: 'tmux',
    tmuxPane: '%900022',
    spawnSync: (command: string, args: string[]) => {
      calls.push([command, ...args])
      if (command === 'tmux') return { status: 0, stdout: args[0] === 'display-message' ? '$7\n' : '/dev/ttys017\n' }
      return {
        status: 0,
        stdout: JSON.stringify([{ pane_id: 2, tty_name: '/dev/ttys017' }])
      }
    }
  })

  assert.equal(pane, '2')
  assert.deepEqual(calls, [
    ['tmux', 'display-message', '-t', '%900022', '-p', '#{session_id}'],
    ['tmux', 'list-clients', '-t', '$7', '-F', '#{client_tty}'],
    ['wezterm', 'cli', 'list', '--format', 'json']
  ])
})

test('tmux fallback refuses to guess when no WezTerm pane owns the tty', () => {
  const pane = resolveCurrentWeztermPane({
    env: {},
    ttyPath: '/dev/ttys099',
    spawnSync: () => ({
      status: 0,
      stdout: JSON.stringify([{ pane_id: 2, tty_name: '/dev/ttys017' }])
    })
  })

  assert.equal(pane, '')
})

for (const hint of ['1', '2', '999', '']) {
  test(`tmux validates inherited outer pane hint ${hint} against attached client`, () => {
    const pane = resolveCurrentWeztermPane({
      env: { WEZTERM_PANE: hint }, tmuxPane: '%900006',
      spawnSync: (command: string, args: string[]) => ({ status: 0, stdout: command === 'tmux'
        ? args[0] === 'display-message' ? '$7' : '/dev/ttys017'
        : JSON.stringify([{ pane_id: 1, tty_name: '/dev/ttys008' }, { pane_id: 2, tty_name: '/dev/ttys017' }]) })
    })
    assert.equal(pane, '2', 'foreign hint never projects into another workspace')
  })
}

test('multiple attached client windows require a verified hint instead of choosing the last client', () => {
  for (const hint of ['', '999', '2']) {
    const pane = resolveCurrentWeztermPane({ env: { WEZTERM_PANE: hint }, tmuxPane: '%900006',
      spawnSync: (command: string, args: string[]) => ({ status: 0, stdout: command === 'tmux'
        ? args[0] === 'display-message' ? '$7' : '/dev/ttys017\n/dev/ttys018'
        : JSON.stringify([{ pane_id: 2, tty_name: '/dev/ttys017' }, { pane_id: 3, tty_name: '/dev/ttys018' }]) }) })
    assert.equal(pane, hint === '2' ? '2' : '')
  }
})

test('unbound tmux pane cannot use inherited pane or process tty fallback', () => {
  assert.equal(resolveCurrentWeztermPane({ env: { WEZTERM_PANE: '42' }, tmuxPane: '%900006', ttyPath: '/dev/ttys017',
    spawnSync: () => ({ status: 1, stdout: '' }) }), '')
})
