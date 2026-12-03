import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hardenPrivateDataDir } from '../src/runtime/file-permissions.js'

for (const operation of ['lstatSync', 'chmodSync'] as const) {
  test(`private sweep tolerates a SQLite sidecar removed before ${operation}`, { skip: process.platform === 'win32' }, (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'codorq-sidecar-race-'))
    const sidecar = join(root, 'memory.db-shm')
    const survivor = join(root, 'memory.db')
    fs.writeFileSync(sidecar, '')
    fs.writeFileSync(survivor, '')
    fs.chmodSync(sidecar, 0o644)
    fs.chmodSync(survivor, 0o644)
    const original = fs[operation]
    let removed = false
    t.mock.method(fs, operation, (...args: any[]) => {
      if (String(args[0]) === sidecar && !removed) {
        removed = true
        fs.unlinkSync(sidecar)
      }
      return (original as (...args: any[]) => unknown)(...args)
    })
    syncBuiltinESMExports()
    try {
      const changes = hardenPrivateDataDir(root)
      assert.ok(removed, 'fixture must hit the precise race window')
      assert.equal(fs.statSync(survivor).mode & 0o777, 0o600)
      assert.equal(fs.statSync(root).mode & 0o777, 0o700)
      assert.ok(!changes.some(change => change.path === sidecar), 'a vanished child was not tightened')
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

for (const operation of ['lstatSync', 'chmodSync'] as const) {
  for (const code of ['EACCES', 'EPERM', 'ENOTDIR'] as const) {
    for (const target of ['root', 'child'] as const) {
      test(`private sweep preserves ${code} from ${target} ${operation}`, { skip: process.platform === 'win32' }, (t) => {
        const root = fs.mkdtempSync(join(tmpdir(), 'codorq-sidecar-denied-'))
        const child = join(root, 'memory.db-shm')
        fs.writeFileSync(child, '')
        fs.chmodSync(root, 0o755)
        fs.chmodSync(child, 0o644)
        const error = Object.assign(new Error('permission denied'), { code })
        const original = fs[operation]
        t.mock.method(fs, operation, (...args: any[]) => {
          if (String(args[0]) === (target === 'root' ? root : child)) throw error
          return (original as (...args: any[]) => unknown)(...args)
        })
        syncBuiltinESMExports()
        try {
          assert.throws(() => hardenPrivateDataDir(root), e => e === error)
        } finally {
          t.mock.restoreAll()
          syncBuiltinESMExports()
          fs.rmSync(root, { recursive: true, force: true })
        }
      })
    }
  }
}

for (const operation of ['lstatSync', 'chmodSync'] as const) {
  test(`private sweep does not ignore root ENOENT at ${operation}`, { skip: process.platform === 'win32' }, (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'codorq-root-race-'))
    fs.chmodSync(root, 0o755)
    const original = fs[operation]
    const error = Object.assign(new Error('root disappeared'), { code: 'ENOENT' })
    t.mock.method(fs, operation, (...args: any[]) => {
      if (String(args[0]) === root) throw error
      return (original as (...args: any[]) => unknown)(...args)
    })
    syncBuiltinESMExports()
    try {
      assert.throws(() => hardenPrivateDataDir(root), e => e === error)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('private sweep skips sidecar symlinks and propagates observer failures', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-sidecar-links-'))
  const outside = fs.mkdtempSync(join(tmpdir(), 'codorq-sidecar-outside-'))
  try {
    const target = join(outside, 'target')
    fs.writeFileSync(target, '')
    fs.chmodSync(target, 0o644)
    fs.symlinkSync(target, join(root, 'memory.db-shm'))
    fs.symlinkSync(join(outside, 'missing'), join(root, 'memory.db-wal'))
    hardenPrivateDataDir(root)
    assert.equal(fs.statSync(target).mode & 0o777, 0o644)
    const child = join(root, 'memory.db')
    fs.writeFileSync(child, '')
    fs.chmodSync(child, 0o644)
    const error = Object.assign(new Error('observer failed'), { code: 'ENOENT' })
    assert.throws(() => hardenPrivateDataDir(root, () => { throw error }), e => e === error)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
