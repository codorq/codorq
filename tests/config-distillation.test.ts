import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig } from '../src/config.js'

const ENV_KEYS = [
  'CODORQ_DIR',
  'CODORQ_DISTILL_ENABLED',
  'CODORQ_DISTILL_COMMAND',
  'CODORQ_DISTILL_AGENT',
  'CODORQ_DISTILL_SCOPE',
  'CODORQ_DREAMING_ENABLED',
  'CODORQ_DREAMING_COMMAND',
  'CODORQ_DREAMING_AGENT',
  'CODORQ_DREAMING_SCOPE',
  'CODORQ_DB_ENGINE',
  'CODORQ_PG_SCHEMA',
  'NODE_ENV',
  'CODORQ_SCHEDULER_DISABLED',
  'CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS',
  'CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS',
  'CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS',
  'CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS'
]

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const original = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  try {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fn()
  } finally {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of original.entries()) {
      if (value !== undefined) process.env[key] = value
    }
  }
}

test('loadConfig exposes distillation config from CODORQ_DISTILL_* env vars', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-distill-config-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DISTILL_ENABLED: 'true',
      CODORQ_DISTILL_COMMAND: 'codex distill',
      CODORQ_DISTILL_AGENT: 'codex',
      CODORQ_DISTILL_SCOPE: 'global'
    }, () => {
      const config = loadConfig()
      assert.equal(config.distillation.enabled, true)
      assert.equal(config.distillation.command, 'codex distill')
      assert.equal(config.distillation.agent, 'codex')
      assert.equal(config.distillation.scope, 'global')
      assert.equal(config.distillation.logsDir, join(dataDir, 'logs', 'distill'))
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig carries CODORQ_PG_SCHEMA into the shared Postgres connection config', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-pg-schema-config-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'postgres',
      CODORQ_PG_SCHEMA: 'installation_probe'
    }, () => {
      assert.equal(loadConfig().postgres.schema, 'installation_probe')
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig keeps legacy CODORQ_DREAMING_* env vars as compatibility aliases', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-distill-legacy-config-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DREAMING_ENABLED: 'true',
      CODORQ_DREAMING_COMMAND: 'legacy runner',
      CODORQ_DREAMING_AGENT: 'claude',
      CODORQ_DREAMING_SCOPE: 'workspace'
    }, () => {
      const config = loadConfig()
      assert.equal(config.distillation.enabled, true)
      assert.equal(config.distillation.command, 'legacy runner')
      assert.equal(config.distillation.agent, 'claude')
      assert.equal(config.distillation.scope, 'workspace')
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig defaults DB engine by NODE_ENV when CODORQ_DB_ENGINE is empty', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-db-engine-defaults-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir
    }, () => {
      assert.equal(loadConfig().dbEngine, 'postgres')
    })

    withEnv({
      CODORQ_DIR: dataDir,
      NODE_ENV: 'test'
    }, () => {
      assert.equal(loadConfig().dbEngine, 'sqlite')
    })

    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: '   ',
      NODE_ENV: 'test'
    }, () => {
      assert.equal(loadConfig().dbEngine, 'sqlite')
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig accepts only explicit sqlite or postgres DB engine values', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-db-engine-explicit-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite'
    }, () => {
      assert.equal(loadConfig().dbEngine, 'sqlite')
    })

    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'POSTGRES'
    }, () => {
      assert.equal(loadConfig().dbEngine, 'postgres')
    })

    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'mysql'
    }, () => {
      assert.throws(
        () => loadConfig(),
        /Invalid CODORQ_DB_ENGINE="mysql".*Expected "postgres", "sqlite", or an empty value/
      )
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig exposes runtime scheduler cadence from CODORQ_SCHEDULER_* env vars', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-scheduler-config-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_SCHEDULER_DISABLED: 'true',
      CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS: '45000',
      CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS: '750',
      CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS: '5000',
      CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS: '9000',
      CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS: '12000'
    }, () => {
      const config = loadConfig()
      assert.equal(config.scheduler.disabled, true)
      assert.equal(config.scheduler.idleWakeIntervalMs, 45000)
      assert.equal(config.scheduler.leadWakeDebounceMs, 750)
      assert.equal(config.scheduler.leadWakeCooldownMs, 5000)
      assert.equal(config.scheduler.wakeAckTimeoutMs, 9000)
      assert.equal(config.scheduler.wakeRetryCapQuietMs, 12000)
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('loadConfig falls back to scheduler defaults for invalid cadence values', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-scheduler-defaults-'))
  try {
    withEnv({
      CODORQ_DIR: dataDir,
      CODORQ_SCHEDULER_DISABLED: 'maybe',
      CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS: '-1',
      CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS: '-2',
      CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS: '-3',
      CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS: '0',
      CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS: '-1'
    }, () => {
      const config = loadConfig()
      assert.equal(config.scheduler.disabled, false)
      assert.equal(config.scheduler.idleWakeIntervalMs, 120000)
      assert.equal(config.scheduler.leadWakeDebounceMs, 2000)
      assert.equal(config.scheduler.leadWakeCooldownMs, 30000)
      assert.equal(config.scheduler.wakeAckTimeoutMs, 30000)
      assert.equal(config.scheduler.wakeRetryCapQuietMs, 600000)
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
