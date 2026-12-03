import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

function owner(): number {
  if (process.platform === 'win32' || !process.getuid) throw new Error('core_auth_private_storage_unsupported')
  return process.getuid()
}

export function assertPrivateDirectory(directory: string): void {
  const uid = owner()
  // Resolve lexical path only. Inspect each existing ancestor to reject symlink traversal.
  let path = resolve(directory)
  const target = lstatSync(path)
  if (!target.isDirectory() || target.isSymbolicLink() || target.uid !== uid || (target.mode & 0o777) !== 0o700) throw new Error('core_auth_unsafe_directory')
  while (dirname(path) !== path) {
    path = dirname(path)
    const parent = lstatSync(path)
    if (parent.isSymbolicLink() || !parent.isDirectory() || (parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) throw new Error('core_auth_unsafe_ancestor')
  }
}

export function createPrivateDirectory(directory: string): void {
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  assertPrivateDirectory(directory)
}

export function writePrivateCredential(file: string, value: unknown): void {
  const directory = dirname(file)
  assertPrivateDirectory(directory)
  try {
    const existing = lstatSync(file)
    if (!existing.isFile() || existing.isSymbolicLink() || existing.uid !== owner() || (existing.mode & 0o777) !== 0o600 || existing.nlink !== 1) throw new Error('core_auth_unsafe_file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temporary = join(directory, `.credential-${randomUUID()}`)
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, JSON.stringify(value) + '\n', { encoding: 'utf8' })
    fsyncSync(fd)
    renameSync(temporary, file)
    const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
  } finally {
    closeSync(fd)
    try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

export function readPrivateCredential(file: string, maximumBytes = 16_384): unknown {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 1024 * 1024) throw new Error('core_auth_unsafe_file')
  assertPrivateDirectory(dirname(file))
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== owner() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > maximumBytes) throw new Error('core_auth_unsafe_file')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd) }
}
