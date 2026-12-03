import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { parse, resolve } from 'node:path'

export function ensurePrivateInboxDirectory(path) {
  const candidate = resolve(path)
  if ([parse(candidate).root, resolve(homedir()), resolve(tmpdir()), '/tmp', '/private/tmp'].includes(candidate)) {
    throw new Error(`Refusing to apply inbox private modes to broad directory: ${candidate}`)
  }
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Inbox directory is not a directory: ${path}`)
  if (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
  }
}

// Replacement never exposes a new checkpoint with the caller's broader umask, and leaves the
// previous offsets intact if creation or rename fails. Errors belong to the caller's diagnostics.
export function writePrivateInboxState(path, content) {
  const temporaryPath = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporaryPath, 'wx', 0o600)
  try {
    try {
      privateFileMode(fd)
      writeFileSync(fd, content)
    } finally {
      closeSync(fd)
    }
    renameSync(temporaryPath, path)
  } finally {
    rmSync(temporaryPath, { force: true })
  }
}

export function appendPrivateInboxRecord(path, content) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
  const fd = openSync(path, flags, 0o600)
  try {
    privateFileMode(fd)
    writeFileSync(fd, content)
  } finally {
    closeSync(fd)
  }
}

function privateFileMode(fd) {
  if (process.platform !== 'win32' && (fstatSync(fd).mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600)
}
