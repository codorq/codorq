import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const repoRoot = join(import.meta.dirname ?? __dirname, '..')
const backupScript = join(repoRoot, 'scripts', 'db-backup.sh')

interface BackupRun {
  status: number | null
  stdout: string
  stderr: string
  args: string[]
  environment: Record<string, string>
}

function runBackup(overrides: Record<string, string | undefined> = {}): BackupRun {
  const root = mkdtempSync(join(tmpdir(), 'codorq-db-backup-test-'))
  const argsPath = join(root, 'args')
  const envPath = join(root, 'env')
  const output = join(root, 'backup.dump')

  try {
    // The helper only needs this directory to precede the inherited PATH; keep /bin available for
    // the stub's shebang so the test does not depend on a real PostgreSQL installation.
    const stubPath = join(root, 'pg_dump')
    writeFileSync(stubPath, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CAPTURE_ARGS"\nprintf \'PGHOST=%s\\nPGPORT=%s\\nPGUSER=%s\\nPGDATABASE=%s\\nPGPASSWORD=%s\\n\' "$PGHOST" "$PGPORT" "$PGUSER" "$PGDATABASE" "$PGPASSWORD" > "$CAPTURE_ENV"\nexit "${PG_DUMP_EXIT:-0}"\n')
    chmodSync(stubPath, 0o755)
    const result = spawnSync('bash', [backupScript, output], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...overrides,
        PATH: `${root}:${process.env.PATH || '/usr/bin:/bin'}`,
        CAPTURE_ARGS: argsPath,
        CAPTURE_ENV: envPath
      }
    })

    const environment = Object.fromEntries(
      readFileSync(envPath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => {
          const [key, ...value] = line.split('=')
          return [key, value.join('=')]
        })
    )

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      args: readFileSync(argsPath, 'utf8').trimEnd().split('\n'),
      environment
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('db-backup forwards a split password with URI punctuation through libpq environment variables', () => {
  const password = 'pa:ss/@word?&=#[]'
  const result = runBackup({
    CODORQ_PG_HOST: 'localhost',
    CODORQ_PG_PORT: '5544',
    CODORQ_PG_USER: 'backup-user',
    CODORQ_PG_PASSWORD: password,
    CODORQ_PG_DATABASE: 'codorq_test',
    CODORQ_PG_URL: undefined
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.args[0], '--format=custom')
  assert.match(result.args[1] || '', /^--file=/)
  assert.equal(result.args.length, 2, 'split credentials must not be assembled into a URI argument')
  assert.deepEqual(result.environment, {
    PGHOST: 'localhost',
    PGPORT: '5544',
    PGUSER: 'backup-user',
    PGDATABASE: 'codorq_test',
    PGPASSWORD: password
  })
  assert.equal(result.stdout.includes(password), false)
})

test('db-backup keeps CODORQ_PG_URL precedence over split variables', () => {
  const url = 'postgresql://uri-user:uri-password@db.example/codorq'
  const result = runBackup({
    CODORQ_PG_URL: url,
    CODORQ_PG_USER: 'split-user',
    CODORQ_PG_PASSWORD: 'split-password',
    PGPASSWORD: 'existing-libpq-password'
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.args.at(-1), url)
  assert.equal(result.environment.PGPASSWORD, 'existing-libpq-password')
})

test('db-backup leaves existing libpq credentials available when split password is unset', () => {
  const result = runBackup({
    CODORQ_PG_URL: undefined,
    CODORQ_PG_USER: 'backup-user',
    CODORQ_PG_PASSWORD: undefined,
    PGPASSWORD: 'from-libpq'
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.environment.PGPASSWORD, 'from-libpq')
})

test('db-backup fails closed and does not print a success receipt when pg_dump fails', () => {
  const result = runBackup({
    CODORQ_PG_URL: 'postgresql://user:password@localhost/codorq',
    PG_DUMP_EXIT: '17'
  })

  assert.equal(result.status, 17)
  assert.doesNotMatch(result.stdout, /Backup written to/)
})
