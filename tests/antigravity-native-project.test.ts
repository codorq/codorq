import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { runNativeAntigravityHook } from '../scripts/antigravity-native-hook.mjs'

test('native config cwd cannot overwrite documented workspacePaths or child cwd', () => {
  const calls: any[] = []
  runNativeAntigravityHook({ conversationId: 'native', invocationNum: 0, workspacePaths: ['/repo'] }, 'start', {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 }, cwd: '/config', env: {}, rootDir: '/fixture',
    probe: (command: string, args: string[], options: any) => {
      if (command === 'ps') return { status: 0, stdout: '101 100 Sun Oct 11 19:28:12 2026 /local/agy' }
      if (command === 'lsof') return { status: 0, stdout: 'p101\nfcwd\nn/repo\n' }
      calls.push({ args, options })
      return { status: 0, stdout: args.includes('workspace-resolve') ? JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) : 'startup' }
    },
    // Added by the fix: virtual directory canonicalization and a diagnostics sink keep this fixture isolated.
    ...{ canonicalDirectory: (path: string) => path, platform: 'darwin', diagnostic: () => {} }
  })
  const presence = calls.find(call => call.args[0].endsWith('session-channel-presence.mjs'))
  assert.ok(presence)
  assert.equal(presence.options.cwd, '/repo')
  assert.equal(JSON.parse(presence.options.input).projectPath, '/repo')
})

import { resolveNativeAntigravityProject, canonicalNativeDirectory } from '../scripts/lib/antigravity-native-project.mjs'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const owner = { ok: true, primaryPaneId: '%900042', clientPid: 101 }
const identity = '101 100 Sun Oct 11 19:28:12 2026 /local/agy'
const clientFingerprint = createHash('sha256').update(identity).digest('hex')
function resolver(cwd = '/repo/sub', after = identity, lsof = `p101\nfcwd\nn${cwd}\n`) {
  let probes = 0
  return { platform: 'darwin', canonicalDirectory: (path: any) => typeof path === 'string' && path.startsWith('/') ? path : null,
    probe: (command: string) => command === 'ps'
      ? { status: 0, stdout: ++probes === 1 ? identity : after }
      : { status: 0, stdout: lsof } }
}

test('documented workspace roots are selected by owned cwd, never by first path or a foreign project alias', () => {
  assert.deepEqual(resolveNativeAntigravityProject({ workspacePaths: ['/peer', '/repo'], projectPath: '/foreign', workspaceId: 'foreign' }, owner, resolver()),
    { ok: true, projectPath: '/repo', source: 'workspace_paths', clientFingerprint })
  for (const payload of [{}, { workspacePaths: [] }]) {
    assert.deepEqual(resolveNativeAntigravityProject(payload, owner, resolver()), { ok: true, projectPath: '/repo/sub', source: 'client_cwd', clientFingerprint })
  }
})

test('malformed, foreign, overlapping workspace roots and rebound clients refuse without guessing', () => {
  for (const [payload, reason] of [
    [{ workspacePaths: ['/foreign'] }, 'workspace_client_mismatch'],
    [{ workspacePaths: ['/repo', '/repo/sub'] }, 'ambiguous_workspace_paths'],
    [{ workspacePaths: ['/repo', null] }, 'invalid_workspace_paths'],
    [{ workspacePaths: 'repo' }, 'invalid_workspace_paths'],
    [{ workspacePaths: ['relative'] }, 'invalid_workspace_paths']
  ] as const) assert.deepEqual(resolveNativeAntigravityProject(payload, owner, resolver()), { ok: false, reason })
  assert.deepEqual(resolveNativeAntigravityProject({}, owner, resolver('/repo', identity.replace('19:28', '19:29'))), { ok: false, reason: 'client_identity_changed' })
  assert.deepEqual(resolveNativeAntigravityProject({}, owner, resolver('/repo', identity, 'p999\nfcwd\nn/repo\n')), { ok: false, reason: 'client_cwd_unavailable' })
  assert.deepEqual(resolveNativeAntigravityProject({}, owner, resolver('/repo', identity, 'p101\nfcwd\nn/repo\nn/peer\n')), { ok: false, reason: 'client_cwd_unavailable' })
  assert.deepEqual(resolveNativeAntigravityProject({}, { ok: false }, resolver()), { ok: false, reason: 'no_owned_client' })
  assert.deepEqual(resolveNativeAntigravityProject({}, owner, { ...resolver(), probe: () => ({ status: 1, stdout: '' }) }), { ok: false, reason: 'client_identity_unavailable' })
})

test('Linux uses only proven client /proc cwd and checks the same process snapshot afterwards', () => {
  const links: string[] = []
  const options = { ...resolver(), platform: 'linux', readlink: (path: string) => { links.push(path); return '/repo/sub' } }
  assert.deepEqual(resolveNativeAntigravityProject({ workspacePaths: ['/repo'] }, owner, options), { ok: true, projectPath: '/repo', source: 'workspace_paths', clientFingerprint })
  assert.deepEqual(links, ['/proc/101/cwd'])
})

test('actual directory validation canonicalizes symlinks and rejects nonexistent, relative and control paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'cq388-native-path-'))
  try {
    mkdirSync(join(root, 'repo'))
    symlinkSync(join(root, 'repo'), join(root, 'alias'))
    assert.equal(canonicalNativeDirectory(join(root, 'alias')), canonicalNativeDirectory(join(root, 'repo')))
    for (const path of ['relative', join(root, 'missing'), `${root}\n`, null]) assert.equal(canonicalNativeDirectory(path), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('client rotation during workspace lookup cannot start presence or mint summary', () => {
  const calls: string[] = []
  let snapshots = 0
  const output = runNativeAntigravityHook({ conversationId: 'native', invocationNum: 0 }, 'start', {
    owner, env: {}, rootDir: '/fixture', platform: 'darwin', canonicalDirectory: (path: string) => path,
    diagnostic: () => {},
    probe: (command: string, args: string[]) => {
      if (command === 'ps') return { status: 0, stdout: ++snapshots > 2 ? identity.replace('19:28', '19:29') : identity }
      if (command === 'lsof') return { status: 0, stdout: 'p101\nfcwd\nn/repo\n' }
      calls.push(args[0])
      return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) }
    }
  })
  assert.match(JSON.stringify(output), /client_identity_changed/)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].endsWith('dist/index.js'))
})
