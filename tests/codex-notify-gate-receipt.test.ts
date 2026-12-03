import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLISTED_STAGES,
  ALLOWLISTED_STATUSES,
  NOTIFY_GATE_REASONS,
  assertSafeReceiptDir,
  assertSafeReceiptTarget,
  buildNotifyGateReceipt,
  classifyPresenceChildResult,
  resolveNotifyReceiptDir,
  resolveRootOrigin,
  resolveSourceFingerprint,
  safeFingerprint,
  token,
  writeNotifyGateReceipt,
  writePrivateReceiptFile
} from '../scripts/lib/codex-notify-receipt.mjs'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'secret-user')

const repo = fileURLToPath(new URL('../', import.meta.url))

test('classifyPresenceChildResult maps spawn errors, timeouts, and signals accurately', () => {
  assert.deepEqual(classifyPresenceChildResult(null), {
    status: 'failed',
    reason: 'presence_child_spawn_error',
    childExitCode: null,
    childSignal: null
  })

  // Timeout sets error.code === 'ETIMEDOUT'
  assert.deepEqual(classifyPresenceChildResult({ error: { code: 'ETIMEDOUT' } }), {
    status: 'timed_out',
    reason: 'presence_child_timed_out',
    childExitCode: null,
    childSignal: null
  })

  // Missing node executable maps to spawn error
  assert.deepEqual(classifyPresenceChildResult({ error: { code: 'ENOENT' } }), {
    status: 'failed',
    reason: 'presence_child_spawn_error',
    childExitCode: null,
    childSignal: null
  })

  assert.deepEqual(classifyPresenceChildResult({ error: { code: 'EACCES' } }), {
    status: 'failed',
    reason: 'presence_child_spawn_error',
    childExitCode: null,
    childSignal: null
  })

  // Signal termination without ETIMEDOUT is classified as presence_child_signaled
  assert.deepEqual(classifyPresenceChildResult({ signal: 'SIGTERM' }), {
    status: 'failed',
    reason: 'presence_child_signaled',
    childExitCode: null,
    childSignal: 'SIGTERM'
  })

  assert.deepEqual(classifyPresenceChildResult({ signal: 'SIGKILL' }), {
    status: 'failed',
    reason: 'presence_child_signaled',
    childExitCode: null,
    childSignal: 'SIGKILL'
  })
})

test('classifyPresenceChildResult maps exit codes and parses stdout responses', () => {
  // Non-zero exit code: refused
  assert.deepEqual(classifyPresenceChildResult({ status: 1 }), {
    status: 'refused',
    reason: 'presence_child_refused',
    childExitCode: 1,
    childSignal: null
  })

  // Exit 0 with valid empty stdout: success
  assert.deepEqual(classifyPresenceChildResult({ status: 0, stdout: '' }), {
    status: 'ok',
    reason: 'presence_child_ok',
    childExitCode: 0,
    childSignal: null
  })

  // Exit 0 with parseable positive JSON: success
  assert.deepEqual(classifyPresenceChildResult({ status: 0, stdout: JSON.stringify({ ok: true }) }), {
    status: 'ok',
    reason: 'presence_child_ok',
    childExitCode: 0,
    childSignal: null
  })

  // Exit 0 with parseable negative JSON: refused
  assert.deepEqual(classifyPresenceChildResult({ status: 0, stdout: JSON.stringify({ ok: false }) }), {
    status: 'refused',
    reason: 'presence_child_refused',
    childExitCode: 0,
    childSignal: null
  })

  // Exit 0 with non-JSON stdout garbage: unparseable
  assert.deepEqual(classifyPresenceChildResult({ status: 0, stdout: '<<< corrupted binary stream >>>' }), {
    status: 'failed',
    reason: 'presence_child_unparseable',
    childExitCode: 0,
    childSignal: null
  })
})

test('resolveRootOrigin distinguishes default state root from explicit environment override', () => {
  assert.equal(resolveRootOrigin({}), 'default')
  assert.equal(resolveRootOrigin({ CODORQ_CHANNEL_STATE_DIR: '' }), 'default')
  assert.equal(resolveRootOrigin({ CODORQ_CHANNEL_STATE_DIR: '   ' }), 'override')
  assert.equal(resolveRootOrigin({ CODORQ_CHANNEL_STATE_DIR: '/var/custom/state' }), 'override')
})

test('whitespace CODORQ_CHANNEL_STATE_DIR selects override and hashes exact effective root', () => {
  const whitespaceEnv = { CODORQ_CHANNEL_STATE_DIR: '   ' }
  const rootOrigin = resolveRootOrigin(whitespaceEnv)
  assert.equal(rootOrigin, 'override')

  const effectiveStateDir = whitespaceEnv.CODORQ_CHANNEL_STATE_DIR
  const receipt = buildNotifyGateReceipt({
    stage: 'pane_gate',
    status: 'skipped',
    reason: 'missing_pane_evidence',
    primaryPaneId: null,
    stateDir: effectiveStateDir,
    rootOrigin
  })

  assert.equal(receipt.rootOrigin, 'override')
  assert.equal(receipt.stateRootFingerprint, safeFingerprint('   '))
  assert.ok(receipt.stateRootFingerprint !== safeFingerprint('/default/state'))
})

test('resolveNotifyReceiptDir defaults to sibling notify-gate directory outside channel-state', () => {
  assert.equal(resolveNotifyReceiptDir('/path/to/.codorq/channel-state', {}), '/path/to/.codorq/notify-gate')
  assert.equal(
    resolveNotifyReceiptDir('/path/to/.codorq/channel-state', { CODORQ_NOTIFY_RECEIPT_DIR: '/custom/receipts' }),
    '/custom/receipts'
  )
})

test('safeFingerprint generates consistent 16-hex digests without disclosing raw paths', () => {
  assert.equal(safeFingerprint(null), null)
  assert.equal(safeFingerprint(''), null)
  const fp1 = safeFingerprint(`${macHome}/.codorq/channel-state`)
  const fp2 = safeFingerprint(`${macHome}/.codorq/channel-state`)
  assert.ok(typeof fp1 === 'string' && /^[0-9a-f]{16}$/.test(fp1))
  assert.equal(fp1, fp2)
  assert.equal(fp1.includes('secret-user'), false)
})

test('buildNotifyGateReceipt enforces allowlisted labels and safe tokens', () => {
  const receipt = buildNotifyGateReceipt({
    stage: 'pane_gate',
    status: 'skipped',
    reason: 'missing_pane_evidence',
    primaryPaneId: null,
    stateDir: '/tmp/state',
    sessionId: 'session-123',
    rootOrigin: 'default',
    sourceFingerprint: 'abcd1234ef567890'
  })

  assert.equal(receipt.trigger, 'codex_notify_gate')
  assert.equal(receipt.stage, 'pane_gate')
  assert.equal(receipt.status, 'skipped')
  assert.equal(receipt.reason, 'missing_pane_evidence')
  assert.equal(receipt.primaryPaneId, null)
  assert.equal(receipt.rootOrigin, 'default')
  assert.equal(receipt.sessionId, 'session-123')
  assert.equal(receipt.sourceFingerprint, 'abcd1234ef567890')
  assert.ok(typeof receipt.stateRootFingerprint === 'string')
  assert.equal(receipt.childExitCode, null)
  assert.equal(receipt.childSignal, null)
})

test('buildNotifyGateReceipt falls back on unrecognized or hostile labels', () => {
  const hostile = buildNotifyGateReceipt({
    stage: 'malicious_stage' as any,
    status: 'exploit_status' as any,
    reason: 'arbitrary error: password=secret; host=internal.corp' as any,
    primaryPaneId: 'bad\nnewlines\x00pane',
    sessionId: 'bad token with spaces and $',
    rootOrigin: 'bogus' as any
  })

  assert.equal(hostile.stage, 'pane_gate')
  assert.equal(hostile.status, 'failed')
  assert.equal(hostile.reason, 'unrecognized')
  assert.equal(hostile.primaryPaneId, null)
  assert.equal(hostile.sessionId, null)
  assert.equal(hostile.rootOrigin, 'default')
})

test('writeNotifyGateReceipt writes session-correlated and last-attempt files in receiptDir', () => {
  const writtenFiles: Record<string, { data: string; mode?: number }> = {}

  const receipt = buildNotifyGateReceipt({
    stage: 'presence_child',
    status: 'ok',
    reason: 'presence_child_ok',
    primaryPaneId: '%900005',
    stateDir: '/safe/state',
    sessionId: 'session-delta-99'
  })

  const writeResult = writeNotifyGateReceipt(receipt, {
    receiptDir: '/safe/notify-gate',
    sessionId: 'session-delta-99',
    platform: 'linux',
    getuidFn: () => 1000,
    lstatSyncFn: (path: string) => {
      if (path === '/safe/notify-gate') {
        return { isSymbolicLink: () => false, isDirectory: () => true, mode: 0o700, uid: 1000 }
      }
      if (path in writtenFiles) {
        return { isSymbolicLink: () => false, isFile: () => true, mode: writtenFiles[path].mode ?? 0o600, uid: 1000, nlink: 1 }
      }
      const err: any = new Error('ENOENT')
      err.code = 'ENOENT'
      throw err
    },
    mkdirSyncFn: () => {},
    chmodSyncFn: (path: string, mode: number) => {
      if (writtenFiles[path]) writtenFiles[path].mode = mode
    },
    writeFileSyncFn: (path: string, data: string, options: any) => {
      writtenFiles[path] = { data, mode: options?.mode }
    },
    renameSyncFn: (oldPath: string, newPath: string) => {
      writtenFiles[newPath] = writtenFiles[oldPath]
      delete writtenFiles[oldPath]
    },
    unlinkSyncFn: (path: string) => {
      delete writtenFiles[path]
    }
  })

  assert.equal(writeResult.ok, true)
  assert.equal(writeResult.paths?.length, 2)
  assert.ok('/safe/notify-gate/codex-notify-gate-last.json' in writtenFiles)
  assert.ok('/safe/notify-gate/codex-session-delta-99.notify-gate.json' in writtenFiles)
  assert.equal(writtenFiles['/safe/notify-gate/codex-notify-gate-last.json'].mode, 0o600)
  assert.equal(writtenFiles['/safe/notify-gate/codex-session-delta-99.notify-gate.json'].mode, 0o600)

  // Verify file content matches receipt JSON
  const parsedFile = JSON.parse(writtenFiles['/safe/notify-gate/codex-notify-gate-last.json'].data)
  assert.equal(parsedFile.trigger, 'codex_notify_gate')
  assert.equal(parsedFile.reason, 'presence_child_ok')
  assert.equal(parsedFile.primaryPaneId, '%900005')
  assert.equal(parsedFile.sessionId, 'session-delta-99')
})

test('writeNotifyGateReceipt handles write failure without throwing (best-effort write behavior)', () => {
  const receipt = buildNotifyGateReceipt({
    stage: 'pane_gate',
    status: 'skipped',
    reason: 'missing_pane_evidence'
  })

  const writeResult = writeNotifyGateReceipt(receipt, {
    receiptDir: '/unwritable/state',
    mkdirSyncFn: () => {
      throw new Error('EACCES: permission denied')
    }
  })

  assert.equal(writeResult.ok, false)
  assert.equal(writeResult.error, 'receipt_dir_mkdir_failed')
})

test('assertSafeReceiptDir rejects symlink directory', () => {
  assert.deepEqual(
    assertSafeReceiptDir('/symlink/dir', {
      lstatSyncFn: () => ({ isSymbolicLink: () => true, isDirectory: () => true })
    }),
    { ok: false, error: 'receipt_dir_symlink' }
  )
})

test('assertSafeReceiptDir rejects non-directory file', () => {
  assert.deepEqual(
    assertSafeReceiptDir('/regular/file', {
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isDirectory: () => false })
    }),
    { ok: false, error: 'receipt_dir_not_directory' }
  )
})

test('assertSafeReceiptDir rejects foreign-owned directory on POSIX', () => {
  assert.deepEqual(
    assertSafeReceiptDir('/foreign/dir', {
      platform: 'linux',
      getuidFn: () => 1000,
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 2000, mode: 0o700 })
    }),
    { ok: false, error: 'receipt_dir_foreign_owner' }
  )
})

test('assertSafeReceiptDir fails closed when nonprivate permissions cannot be tightened', () => {
  assert.deepEqual(
    assertSafeReceiptDir('/shared/dir', {
      platform: 'linux',
      getuidFn: () => 1000,
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o777 }),
      chmodSyncFn: () => {
        throw new Error('EPERM: operation not permitted')
      }
    }),
    { ok: false, error: 'receipt_dir_nonprivate_permissions' }
  )
})

test('assertSafeReceiptTarget rejects symlink target file', () => {
  assert.deepEqual(
    assertSafeReceiptTarget('/target/link.json', {
      lstatSyncFn: () => ({ isSymbolicLink: () => true, isFile: () => true })
    }),
    { ok: false, error: 'target_is_symlink' }
  )
})

test('assertSafeReceiptTarget rejects non-regular file target', () => {
  assert.deepEqual(
    assertSafeReceiptTarget('/target/fifo.json', {
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isFile: () => false })
    }),
    { ok: false, error: 'target_not_regular_file' }
  )
})

test('assertSafeReceiptTarget rejects hardlinked target file', () => {
  assert.deepEqual(
    assertSafeReceiptTarget('/target/hardlink.json', {
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 2 })
    }),
    { ok: false, error: 'hardlink_target' }
  )
})

test('assertSafeReceiptTarget rejects foreign-owned target file', () => {
  assert.deepEqual(
    assertSafeReceiptTarget('/target/foreign.json', {
      platform: 'linux',
      getuidFn: () => 1000,
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, uid: 2000, mode: 0o600 })
    }),
    { ok: false, error: 'foreign_owner' }
  )
})

test('assertSafeReceiptTarget rejects existing target file with nonprivate permissions', () => {
  assert.deepEqual(
    assertSafeReceiptTarget('/target/world_readable.json', {
      platform: 'linux',
      getuidFn: () => 1000,
      lstatSyncFn: () => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, uid: 1000, mode: 0o666 })
    }),
    { ok: false, error: 'target_nonprivate_permissions' }
  )
})

test('writePrivateReceiptFile cleans up temporary file on rename failure', () => {
  let unlinkedPath: any = null
  const result = writePrivateReceiptFile('/safe/target.json', '{"ok":true}\n', {
    platform: 'linux',
    getuidFn: () => 1000,
    lstatSyncFn: (path: string) => {
      if (path === '/safe/target.json') {
        const err: any = new Error('ENOENT')
        err.code = 'ENOENT'
        throw err
      }
      return { isSymbolicLink: () => false, isFile: () => true, mode: 0o600, uid: 1000 }
    },
    writeFileSyncFn: () => {},
    renameSyncFn: () => {
      throw new Error('EXDEV: cross-device link not permitted')
    },
    unlinkSyncFn: (path: string) => {
      unlinkedPath = path
    }
  })

  assert.equal(result.ok, false)
  assert.equal(result.error, 'write_failed')
  assert.ok(unlinkedPath && unlinkedPath.includes('.tmp-'))
})

test('token sanitizer rejects raw credentials and oversized or illegal inputs', () => {
  assert.equal(token(null), null)
  assert.equal(token(undefined), null)
  assert.equal(token(123), null)
  assert.equal(token('Bearer token-secret-here with spaces'), null)
  assert.equal(token('pass word'), null)
  assert.equal(token('valid-session_id.123:test%pane'), 'valid-session_id.123:test%pane')
  assert.equal(token('a'.repeat(129)), null)
})

// --- Notify Wiring Regression Suite (Exercises scripts/codex-notify.mjs end-to-end) ---

interface NotifyHarnessOptions {
  daemon?: boolean
  noPane?: boolean
  presenceMissing?: boolean
  presenceExitCode?: number
  presenceStdout?: string
  overrideStateDir?: boolean
  sessionId?: string
}

function runNotifyHarness(options: NotifyHarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cq-notify-wire-'))
  const sessionId = options.sessionId || 'thread-test-wire'

  try {
    const scriptsDir = join(root, 'scripts')
    const libDir = join(scriptsDir, 'lib')
    const distDir = join(root, 'dist')
    const binDir = join(root, 'bin')
    const stateDir = join(root, 'state')
    const receiptDir = join(root, 'notify-gate')

    for (const d of [scriptsDir, libDir, distDir, binDir, stateDir, receiptDir]) {
      mkdirSync(d, { recursive: true })
    }

    copyFileSync(join(repo, 'scripts/codex-notify.mjs'), join(scriptsDir, 'codex-notify.mjs'))
    cpSync(join(repo, 'scripts/lib'), libDir, { recursive: true })

    if (!options.presenceMissing) {
      const exitCode = options.presenceExitCode ?? 0
      const stdout = options.presenceStdout ?? ''
      writeFileSync(
        join(scriptsDir, 'session-channel-presence.mjs'),
        `#!/usr/bin/env node\nif (${JSON.stringify(stdout)}) process.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${exitCode});\n`
      )
      chmodSync(join(scriptsDir, 'session-channel-presence.mjs'), 0o755)
    }

    if (options.daemon) {
      writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\n[ "$1" = list-panes ] && printf \'%%3\\t555\\tmain\\t0\\t0\\n\' && exit 0\nexit 1\n')
      writeFileSync(join(binDir, 'ps'), [
        '#!/bin/sh',
        'if [ "$2" = "pid=,ppid=,command=" ]; then',
        '  printf "%s 424242 node codex-notify.mjs\\n424242 1 /opt/codex/bin/codex app-server --listen unix:// --managed-daemon\\n" "$PPID"',
        'else',
        '  printf "%s 424242\\n424242 1\\n" "$PPID"',
        'fi'
      ].join('\n') + '\n')
      chmodSync(join(binDir, 'ps'), 0o755)
    } else {
      writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\nexit 1\n')
      if (options.noPane) {
        writeFileSync(join(binDir, 'ps'), '#!/bin/sh\nexit 1\n')
        chmodSync(join(binDir, 'ps'), 0o755)
      }
    }
    chmodSync(join(binDir, 'tmux'), 0o755)

    // Stub distEntry
    writeFileSync(join(distDir, 'index.js'), 'console.log("{}"); process.exit(0);\n')

    const payload = JSON.stringify({
      type: 'agent-turn-complete',
      'thread-id': sessionId,
      cwd: root
    })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      TMUX: '/test-tmux,0,0',
      CODORQ_WORKSPACE_ID: 'ws-notify',
      CODORQ_CHANNEL_STATE_DIR: stateDir,
      CODORQ_NOTIFY_RECEIPT_DIR: receiptDir
    }
    if (options.noPane || options.daemon) {
      delete env.TMUX_PANE
    } else {
      env.TMUX_PANE = '%900001'
    }

    const result = spawnSync(process.execPath, [join(scriptsDir, 'codex-notify.mjs'), payload], {
      cwd: root,
      encoding: 'utf8',
      env
    })

    const lastReceiptPath = join(receiptDir, 'codex-notify-gate-last.json')
    const sessionReceiptPath = join(receiptDir, `codex-${sessionId}.notify-gate.json`)
    const lastReceipt = existsSync(lastReceiptPath) ? JSON.parse(readFileSync(lastReceiptPath, 'utf8')) : null
    const sessionReceipt = existsSync(sessionReceiptPath) ? JSON.parse(readFileSync(sessionReceiptPath, 'utf8')) : null
    const stateFiles = existsSync(stateDir) ? readdirSync(stateDir) : []

    return {
      result,
      lastReceipt,
      sessionReceipt,
      stateFiles,
      receiptDir,
      stateDir
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('notify gate wiring: daemon branch records shared_app_server_daemon and leaves channel-state empty', () => {
  const { result, lastReceipt, sessionReceipt, stateFiles } = runNotifyHarness({ daemon: true })
  assert.equal(result.status, 0)
  assert.match(result.stderr, /presence_skipped: shared_app_server_daemon/)

  assert.ok(lastReceipt, 'last receipt must be written')
  assert.equal(lastReceipt.trigger, 'codex_notify_gate')
  assert.equal(lastReceipt.stage, 'pane_gate')
  assert.equal(lastReceipt.status, 'skipped')
  assert.equal(lastReceipt.reason, 'shared_app_server_daemon')
  assert.equal(lastReceipt.primaryPaneId, null)
  assert.equal(lastReceipt.rootOrigin, 'override')
  assert.ok(typeof lastReceipt.stateRootFingerprint === 'string')

  assert.ok(sessionReceipt, 'session-correlated receipt must be written')
  assert.equal(sessionReceipt.reason, 'shared_app_server_daemon')

  // Invariant preserved: channel-state must not contain presence claims or receipt files
  assert.deepEqual(stateFiles, [], 'no files minted in channel-state directory on pane-less branch')
})

test('notify gate wiring: missing pane evidence records skipped and leaves channel-state empty', () => {
  const { result, lastReceipt, stateFiles } = runNotifyHarness({ noPane: true })
  assert.equal(result.status, 0)
  assert.match(result.stderr, /presence_skipped: missing_pane_evidence/)

  assert.ok(lastReceipt)
  assert.equal(lastReceipt.stage, 'pane_gate')
  assert.equal(lastReceipt.status, 'skipped')
  assert.equal(lastReceipt.reason, 'missing_pane_evidence')
  assert.equal(lastReceipt.primaryPaneId, null)
  assert.deepEqual(stateFiles, [])
})

test('notify gate wiring: presence script missing records presence_child skipped', () => {
  const { result, lastReceipt } = runNotifyHarness({ presenceMissing: true })
  assert.equal(result.status, 0)

  assert.ok(lastReceipt)
  assert.equal(lastReceipt.stage, 'presence_child')
  assert.equal(lastReceipt.status, 'skipped')
  assert.equal(lastReceipt.reason, 'presence_script_missing')
  assert.equal(lastReceipt.primaryPaneId, '%900001')
})

test('notify gate wiring: presence child non-zero exit records refused and exitCode', () => {
  const { result, lastReceipt } = runNotifyHarness({ presenceExitCode: 1 })
  assert.equal(result.status, 0)

  assert.ok(lastReceipt)
  assert.equal(lastReceipt.stage, 'presence_child')
  assert.equal(lastReceipt.status, 'refused')
  assert.equal(lastReceipt.reason, 'presence_child_refused')
  assert.equal(lastReceipt.childExitCode, 1)
  assert.equal(lastReceipt.primaryPaneId, '%900001')
})

test('notify gate wiring: presence child success records ok with exitCode 0', () => {
  const { result, lastReceipt } = runNotifyHarness({ presenceExitCode: 0, presenceStdout: JSON.stringify({ ok: true }) })
  assert.equal(result.status, 0)

  assert.ok(lastReceipt)
  assert.equal(lastReceipt.stage, 'presence_child')
  assert.equal(lastReceipt.status, 'ok')
  assert.equal(lastReceipt.reason, 'presence_child_ok')
  assert.equal(lastReceipt.childExitCode, 0)
  assert.equal(lastReceipt.primaryPaneId, '%900001')
})
