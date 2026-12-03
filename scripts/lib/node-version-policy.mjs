import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const nvmrcPath = resolve(repoRoot, '.nvmrc')

export function readPinnedNodeMajor(path = nvmrcPath) {
  const raw = readFileSync(path, 'utf8').trim()
  const match = raw.match(/^v?(\d+)/)
  if (!match) {
    throw new Error(`Unable to read pinned Node.js version from ${path}`)
  }
  return Number(match[1])
}

export function parseNodeMajor(version) {
  const match = String(version).trim().match(/^v?(\d+)/)
  if (!match) return null
  return Number(match[1])
}

export function expectedNodeAbiForMajor(major) {
  if (major === 22) return '127'
  return null
}

export function checkNodeVersionPolicy(options = {}) {
  const pinnedMajor = options.pinnedMajor ?? readPinnedNodeMajor()
  const actualVersion = options.actualVersion ?? process.version
  const actualModules = String(options.actualModules ?? process.versions.modules ?? '')
  const actualMajor = parseNodeMajor(actualVersion)
  const expectedAbi = expectedNodeAbiForMajor(pinnedMajor)

  if (actualMajor !== pinnedMajor) {
    return {
      ok: false,
      pinnedMajor,
      actualVersion,
      actualModules,
      message: [
        `Codorq requires Node.js ${pinnedMajor}.x from .nvmrc.`,
        `Current runtime is ${actualVersion} (NODE_MODULE_VERSION ${actualModules || 'unknown'}).`,
        'Switch to the repo-standard Node version before running Codorq commands.',
        'Suggested fix: nvm use, fnm use, volta install node@22, or install Node 22 for this shell.',
        'Do not rebuild better-sqlite3 under the wrong Node ABI; reinstall dependencies after switching Node if native modules were built with another major.'
      ].join('\n')
    }
  }

  if (expectedAbi != null && actualModules !== '' && actualModules !== expectedAbi) {
    return {
      ok: false,
      pinnedMajor,
      actualVersion,
      actualModules,
      message: [
        `Codorq requires Node.js ${pinnedMajor}.x with NODE_MODULE_VERSION ${expectedAbi}.`,
        `Current runtime is ${actualVersion} with NODE_MODULE_VERSION ${actualModules}.`,
        'The Node major and native-module ABI disagree; fix the shell/runtime before running Codorq commands.',
        'Do not rebuild better-sqlite3 under the wrong Node ABI.'
      ].join('\n')
    }
  }

  return {
    ok: true,
    pinnedMajor,
    actualVersion,
    actualModules,
    message: `Node.js ${actualVersion} satisfies Codorq Node ${pinnedMajor}.x policy.`
  }
}

// A correct Node 22 runtime still fails at load if better-sqlite3's compiled
// binary was built against another Node ABI (a common cross-agent shell hazard).
// The runtime policy check above cannot see that; only loading the module can.
const NATIVE_ABI_ERROR_PATTERNS = [
  /NODE_MODULE_VERSION/i,
  /different Node\.js version/i,
  /was compiled against a different/i
]

export function classifyNativeModuleError(error) {
  const code = error && typeof error.code === 'string' ? error.code : ''
  const message = error && typeof error.message === 'string' ? error.message : String(error ?? '')
  const abiMismatch =
    code === 'ERR_DLOPEN_FAILED' ||
    NATIVE_ABI_ERROR_PATTERNS.some((pattern) => pattern.test(message))
  return { abiMismatch, code, message }
}

export function nativeSqliteRecoveryMessage(details = {}) {
  const actualVersion = details.actualVersion ?? process.version
  const actualModules = details.actualModules ?? process.versions.modules
  return [
    'better-sqlite3 failed to load: its native binary does not match the current Node.js ABI.',
    `Current runtime: ${actualVersion} (NODE_MODULE_VERSION ${actualModules || 'unknown'}).`,
    'Confirm you are on the repo-standard Node first (see .nvmrc): nvm use or fnm use.',
    'Then rebuild the native module for THIS shell only:',
    '  npm rebuild better-sqlite3',
    'If the rebuild does not resolve it, reinstall dependencies:',
    '  npm install',
    'Do not rebuild under a non-22 Node; that clobbers the shared native binary for other agents.'
  ].join('\n')
}

export async function checkNativeSqliteAbi(options = {}) {
  const loader = options.loader ?? (() => import('better-sqlite3'))
  try {
    await loader()
    return { ok: true, abiMismatch: false }
  } catch (error) {
    const classified = classifyNativeModuleError(error)
    if (!classified.abiMismatch) {
      return { ok: false, abiMismatch: false, message: classified.message }
    }
    return {
      ok: false,
      abiMismatch: true,
      message: nativeSqliteRecoveryMessage({
        actualVersion: options.actualVersion,
        actualModules: options.actualModules
      })
    }
  }
}
