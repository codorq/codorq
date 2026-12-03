import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, renameSync, symlinkSync, statSync, realpathSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { proveCodexResetSource, sameCodexResetSource, parseContextResetOpenFiles } from '../src/core/context-reset-source.js'
import type { PaneProcessInfo } from '../src/terminal/tmux-orchestrator.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cq-reset-source-'))
  const path = join(dir, 'rollout-current.jsonl')
  const second = join(dir, 'rollout-other.jsonl')
  const row = (id = 'native-thread') => `${JSON.stringify({ type: 'session_meta', payload: { id } })}\n${JSON.stringify({ type: 'compacted', timestamp: '2026-11-05T08:20:50.699Z', payload: { replacement_history: [] } })}\n`
  writeFileSync(path, row())
  writeFileSync(second, row('other-thread'))
  const startedAt = '2026-10-28T22:08:27.000Z'
  const state: { rows: PaneProcessInfo[]; files: readonly string[]; start: string | null; fail: boolean; probes: number[] } = {
    rows: [
      { pid: 10, ppid: 1, command: 'zsh' },
      { pid: 20, ppid: 10, command: 'node /opt/bin/codex resume canonical-old' },
      { pid: 21, ppid: 20, command: '/opt/vendor/codex' },
      { pid: 30, ppid: 21, command: 'node tool.js' },
      { pid: 31, ppid: 30, command: 'codex resume tool-thread' }
    ], files: [path], start: startedAt, fail: false, probes: []
  }
  const input = { paneId: '%29', ownerPid: 20, ownerStartedAt: startedAt, sourcePath: path, sessionsRoot: dir }
  const deps = {
    tmuxRunner: () => ({ status: 0, stdout: '10', stderr: '' }),
    processLister: () => state.rows,
    processStartTimeReader: (pid: number) => pid === 20 ? startedAt : state.start,
    openFiles: (pid: number) => {
      state.probes.push(pid)
      if (state.fail) throw new Error('unavailable')
      return state.files.map(path => ({ path, device: statSync(path).dev, inode: statSync(path).ino }))
    }
  }
  return { dir, path, second, row, input, deps, state, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('reset source uses the current launcher child and exact open source, never nested tools or retained aliases', () => {
  const f = fixture()
  try {
    const proof = proveCodexResetSource(f.input, f.deps)!
    assert.equal(proof.nativeSessionId, 'native-thread', 'the old launcher native alias is not the source identity')
    assert.deepEqual(f.state.probes, [21], 'only the actual provider is queried')
    assert.equal(sameCodexResetSource(proof, proveCodexResetSource(f.input, f.deps)), true)
    f.state.files = [f.second]
    assert.equal(proveCodexResetSource(f.input, f.deps), null, 'a named but non-open source refuses')
  } finally { f.close() }
})

for (const variant of ['two-launcher-children', 'two-pane-providers', 'wrong-owner', 'recycled-owner', 'missing-provider-birth', 'foreign-family', 'duplicate-process-row'] as const) {
  test(`reset source fails closed for ${variant}`, () => {
    const f = fixture()
    try {
      if (variant === 'two-launcher-children') f.state.rows.push({ pid: 22, ppid: 20, command: 'codex' })
      if (variant === 'two-pane-providers') f.state.rows.push({ pid: 22, ppid: 10, command: 'codex' })
      if (variant === 'wrong-owner') f.input.ownerPid = 21
      if (variant === 'recycled-owner') f.input.ownerStartedAt = '2026-10-28T22:08:28.000Z'
      if (variant === 'missing-provider-birth') f.state.start = null
      if (variant === 'foreign-family') f.state.rows[1].command = 'claude'
      if (variant === 'duplicate-process-row') f.state.rows.push({ ...f.state.rows[1] })
      assert.equal(proveCodexResetSource(f.input, f.deps), null)
    } finally { f.close() }
  })
}

for (const variant of ['missing-open-proof', 'ambiguous-open-sources', 'probe-failure', 'outside-root', 'symlink-outside-root', 'foreign-native-flag', 'malformed-head', 'missing-header-newline'] as const) {
  test(`reset source refuses ${variant}`, () => {
    const f = fixture()
    const outside = mkdtempSync(join(tmpdir(), 'cq-foreign-reset-'))
    try {
      if (variant === 'missing-open-proof') f.state.files = []
      if (variant === 'ambiguous-open-sources') f.state.files = [f.path, f.second]
      if (variant === 'probe-failure') f.state.fail = true
      if (variant === 'outside-root' || variant === 'symlink-outside-root') {
        const path = join(outside, 'rollout-foreign.jsonl')
        writeFileSync(path, f.row())
        if (variant === 'outside-root') f.input.sourcePath = path
        else {
          const link = join(f.dir, 'rollout-link.jsonl')
          symlinkSync(path, link)
          f.input.sourcePath = link
        }
        f.state.files = [f.input.sourcePath]
      }
      if (variant === 'foreign-native-flag') f.state.rows[2].command = 'codex resume foreign'
      if (variant === 'malformed-head') writeFileSync(f.path, 'not-json\n')
      if (variant === 'missing-header-newline') writeFileSync(f.path, JSON.stringify({ type: 'session_meta', payload: { id: 'native-thread' } }))
      assert.equal(proveCodexResetSource(f.input, f.deps), null)
    } finally { f.close(); rmSync(outside, { recursive: true, force: true }) }
  })
}

test('reset source recheck rejects provider replacement, source replacement and truncation', () => {
  const f = fixture()
  try {
    const original = proveCodexResetSource(f.input, f.deps)!
    f.state.start = '2026-10-28T22:08:28.000Z'
    assert.equal(sameCodexResetSource(original, proveCodexResetSource(f.input, f.deps)), false)
    f.state.start = f.input.ownerStartedAt
    renameSync(f.path, join(f.dir, 'old.jsonl'))
    writeFileSync(f.path, f.row())
    assert.equal(sameCodexResetSource(original, proveCodexResetSource(f.input, f.deps)), false)
    const replaced = proveCodexResetSource(f.input, f.deps)!
    writeFileSync(f.path, `${JSON.stringify({ type: 'session_meta', payload: { id: 'native-thread' } })}\n`)
    assert.equal(sameCodexResetSource(replaced, proveCodexResetSource(f.input, f.deps)), false)
  } finally { f.close() }
})

test('reset source rejects an open descriptor whose inode differs from the named file', () => {
  const f = fixture()
  try {
    const stat = statSync(f.path)
    f.deps.openFiles = () => [{ path: f.path, device: stat.dev, inode: stat.ino + 1 }]
    assert.equal(proveCodexResetSource(f.input, f.deps), null)
  } finally { f.close() }
})

test('usage-only guardian filtering preserves strict reset proof and rejects unknown or competing conversations', () => {
  const f = fixture()
  try {
    const guardian = (source: unknown) => `${JSON.stringify({ type: 'session_meta', payload: { id: 'guardian-thread', source } })}\n`
    writeFileSync(f.second, guardian({ subagent: { other: 'guardian' } }))
    f.state.files = [f.second, f.path]
    const observer = { ...f.input, sourcePath: undefined, currentProcessRollout: true, ignoreGuardianRollouts: true }
    assert.equal(proveCodexResetSource(f.input, f.deps), null, 'reset/input proof still refuses multiple open rollouts')
    assert.equal(proveCodexResetSource({ ...observer, ignoreGuardianRollouts: false }, f.deps), null)
    assert.equal(proveCodexResetSource(observer, f.deps)?.nativeSessionId, 'native-thread')
    f.state.files = [f.second]
    assert.equal(proveCodexResetSource(observer, f.deps), null, 'a guardian alone cannot become the primary conversation')
    f.state.files = [f.path, f.second]
    for (const source of [undefined, 'cli', { subagent: { other: 'unknown' } }]) {
      writeFileSync(f.second, guardian(source))
      assert.equal(proveCodexResetSource(observer, f.deps), null, 'unknown classification remains a competing primary')
    }
    writeFileSync(f.second, 'not-json\n')
    assert.equal(proveCodexResetSource(observer, f.deps), null, 'malformed evidence is never silently discarded')
    writeFileSync(f.second, guardian({ subagent: { other: 'guardian' } }))
    const original = f.deps.openFiles
    f.deps.openFiles = pid => original(pid).map(file => file.path === f.second ? { ...file, inode: file.inode + 1 } : file)
    assert.equal(proveCodexResetSource(observer, f.deps), null, 'even an excluded guardian needs exact open-file custody')
    f.deps.openFiles = original
    f.state.files = [f.path, ...Array.from({ length: 8 }, (_, i) => {
      const path = join(f.dir, `rollout-guardian-${i}.jsonl`)
      writeFileSync(path, guardian({ subagent: { other: 'guardian' } }))
      return path
    })]
    assert.equal(proveCodexResetSource(observer, f.deps), null, 'header classification has an eight-file bound')
  } finally { f.close() }
})

test('provider generation changing during the open-file probe fails closed', () => {
  const f = fixture()
  try {
    const original = f.deps.openFiles
    f.deps.openFiles = pid => {
      const files = original(pid)
      f.state.start = '2026-10-28T22:08:28.000Z'
      return files
    }
    assert.equal(proveCodexResetSource(f.input, f.deps), null)
  } finally { f.close() }
})

test('direct Codex owner uses its own open descriptors', () => {
  const f = fixture()
  try {
    f.state.rows = [{ pid: 10, ppid: 1, command: 'zsh' }, { pid: 20, ppid: 10, command: 'codex' }]
    assert.equal(proveCodexResetSource(f.input, f.deps)?.nativeSessionId, 'native-thread')
    assert.deepEqual(f.state.probes, [20])
  } finally { f.close() }
})

test('internal current-process discovery permits resume A/current file B only with exact unique custody', () => {
  const f = fixture()
  try {
    f.state.rows[2].command = 'codex --no-daemon resume canonical-old'
    const input = { ...f.input, sourcePath: undefined, currentProcessRollout: true }
    assert.equal(proveCodexResetSource({ ...input, currentProcessRollout: false }, f.deps), null)
    assert.equal(proveCodexResetSource(f.input, f.deps), null, 'explicit-path default keeps its existing native-ID guard')
    const proof = proveCodexResetSource(input, f.deps)!
    assert.equal(proof.nativeSessionId, 'native-thread')
    assert.equal(proof.path, realpathSync(f.path))
    assert.equal(sameCodexResetSource(proof, proveCodexResetSource(input, f.deps)), true)
    f.state.files = [f.path, f.second]
    assert.equal(proveCodexResetSource(input, f.deps), null)
    f.state.files = []
    assert.equal(proveCodexResetSource(input, f.deps), null)
  } finally { f.close() }
})

test('bounded lsof field parser requires exact process and descriptor inode/device evidence', () => {
  assert.deepEqual(parseContextResetOpenFiles('p21\nfcwd\nD0x10\ni42\nn/root\nf5\nD0x10\ni43\nn/root/rollout-own.jsonl\n', 21),
    [{ path: '/root/rollout-own.jsonl', device: 16, inode: 43 }])
  assert.deepEqual(parseContextResetOpenFiles('p21\nf5\nn/root/rollout-own.jsonl\n', 21), [])
  assert.throws(() => parseContextResetOpenFiles('p22\nf5\nD0x10\ni43\nn/root/rollout-own.jsonl\n', 21))
  assert.throws(() => parseContextResetOpenFiles('p21\np22\n', 21))
  assert.throws(() => parseContextResetOpenFiles(`p21\nn${'x'.repeat(256 * 1024)}`, 21))
})

// Task e71c338b: guardian filtering is a read-only observation aid. Only the usage sampler and the
// current-process compact observer may pass it, and neither path sends input to a pane.
test('guardian filtering is confined to the usage sampler and the current-process observer', () => {
  const srcRoot = new URL('../src/', import.meta.url)
  const users: string[] = []
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
      if (entry.isDirectory()) walk(url)
      else if (entry.name.endsWith('.ts')) {
        for (const line of readFileSync(url, 'utf8').split('\n')) {
          if (/ignoreGuardianRollouts:/.test(line)) users.push(`${url.pathname.slice(srcRoot.pathname.length)}: ${line.trim()}`)
        }
      }
    }
  }
  walk(srcRoot)
  assert.deepEqual(users.map((user) => user.split(':')[0]), ['core/service.ts', 'core/service.ts'])
  assert.match(users[0], /currentProcessRollout: true, ignoreGuardianRollouts: true/, 'the usage sampler')
  assert.match(users[1], /ignoreGuardianRollouts: input\.currentCodexProcess,/, 'the current-process compact observer')
  const service = readFileSync(new URL('core/service.ts', srcRoot), 'utf8')
  const observer = service.slice(service.indexOf('async observeContextResetAsync('), service.indexOf('ignoreGuardianRollouts: input.currentCodexProcess'))
  assert.match(observer, /sourcePath: input\.currentCodexProcess \? undefined : sourcePath,/, 'an explicit caller path is never combined with the filter')
})
