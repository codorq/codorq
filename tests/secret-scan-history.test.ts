import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const policyFiles = ['scripts/scan-secrets.sh', '.gitleaksignore', '.github/security/gitleaks.toml']
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const scanner = spawnSync('gitleaks', ['version'], { encoding: 'utf8' })
const skip = scanner.status === 0 && scanner.stdout.trim() === '8.30.1' ? false : 'Gitleaks 8.30.1 is not installed'

function randomToken(alphabet: string, length: number): string {
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('')
}

function git(repo: string, ...args: string[]): void {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=Scan Test', '-c', 'user.email=scan@example.invalid', ...args], { env: gitEnv })
  assert.equal(result.status, 0, `git ${args[0]} failed`)
}

function scan(repo: string, ...args: string[]): number | null {
  return spawnSync('bash', ['scripts/scan-secrets.sh', ...args], { cwd: repo, env: gitEnv }).status
}

function fixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'secret-scan-history-'))
  git(repo, 'init', '-q', '-b', 'main')
  for (const path of policyFiles) {
    mkdirSync(join(repo, dirname(path)), { recursive: true })
    copyFileSync(join(root, path), join(repo, path))
  }
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'policy')
  return repo
}

test('a private commit-scoped fingerprint ignores only its own commit', { skip }, () => {
  const repo = fixtureRepo()
  const commitToken = (message: string) => {
    const token = `ghp_${randomToken('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 36)}`
    writeFileSync(join(repo, 'fixture.ts'), `\n\nconst SECRET = '${token}'\n`)
    git(repo, 'add', 'fixture.ts')
    git(repo, 'commit', '-q', '-m', message)
    return spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  }
  try {
    assert.equal(scan(repo, '--history'), 0)
    const first = commitToken('first token')
    assert.equal(scan(repo, '--history'), 42)
    writeFileSync(join(repo, '.gitleaksignore-private'), `# Synthetic test token.\n${first}:fixture.ts:github-pat:3\n`)
    git(repo, 'add', '.gitleaksignore-private')
    git(repo, 'commit', '-q', '-m', 'ignore first token')
    assert.equal(scan(repo, '--history'), 0)
    commitToken('second token')
    assert.equal(scan(repo, '--history'), 42)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('staged working-tree changes with a new key are still detected', { skip }, () => {
  const repo = fixtureRepo()
  try {
    writeFileSync(join(repo, 'settings.ini'), `aws_access_key_id = AKIA${randomToken('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 16)}\n`)
    git(repo, 'add', 'settings.ini')
    assert.equal(scan(repo), 42)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
