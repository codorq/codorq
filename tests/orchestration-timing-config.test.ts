import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig, schedulerServiceOptions, type MemoryConfig } from '../src/config.js'

// Task 9f26afb4: orchestration timing knobs, their defaults and validation, and that every service
// that can run scheduler logic receives them.

const TIMING_ENV = {
  CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS: 'preStaleHeartbeatMarginMs',
  CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS: 'idleWakeIntervalMs',
  CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS: 'leadWakeDebounceMs',
  CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS: 'leadActivityWindowMs',
  CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS: 'leadWakeCooldownMs',
  CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS: 'wakeAckTimeoutMs',
  CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES: 'wakeAckMaxRetries',
  CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS: 'wakeRetryCapQuietMs',
  CODORQ_SCHEDULER_WAKE_INPUT_RECHECK_DELAY_MS: 'wakeInputRecheckDelayMs',
  CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS: 'assignedNotClaimedTimeoutMs',
  CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS: 'workConservationGraceMs',
  CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS: 'leadMissingAlertThresholdMs'
} as const

const ENV_KEYS = ['CODORQ_DIR', 'CODORQ_DB_ENGINE', 'NODE_ENV', 'CODORQ_AGENT_HEARTBEAT_TTL_MS', ...Object.keys(TIMING_ENV)]

function configWith(env: Record<string, string>): MemoryConfig {
  const original = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-timing-config-'))
  try {
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    return loadConfig()
  } finally {
    for (const key of ENV_KEYS) delete process.env[key]
    for (const [key, value] of original.entries()) {
      if (value !== undefined) process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('orchestration timing defaults are unchanged', () => {
  const config = configWith({})
  assert.deepEqual({
    preStaleHeartbeatMarginMs: config.scheduler.preStaleHeartbeatMarginMs,
    idleWakeIntervalMs: config.scheduler.idleWakeIntervalMs,
    leadWakeDebounceMs: config.scheduler.leadWakeDebounceMs,
    leadActivityWindowMs: config.scheduler.leadActivityWindowMs,
    leadWakeCooldownMs: config.scheduler.leadWakeCooldownMs,
    wakeAckTimeoutMs: config.scheduler.wakeAckTimeoutMs,
    wakeAckMaxRetries: config.scheduler.wakeAckMaxRetries,
    wakeRetryCapQuietMs: config.scheduler.wakeRetryCapQuietMs,
    wakeInputRecheckDelayMs: config.scheduler.wakeInputRecheckDelayMs,
    assignedNotClaimedTimeoutMs: config.scheduler.assignedNotClaimedTimeoutMs,
    workConservationGraceMs: config.scheduler.workConservationGraceMs,
    leadMissingAlertThresholdMs: config.scheduler.leadMissingAlertThresholdMs,
    agentHeartbeatTtlMs: config.agentHeartbeatTtlMs
  }, {
    preStaleHeartbeatMarginMs: 240000,
    idleWakeIntervalMs: 120000,
    leadWakeDebounceMs: 2000,
    leadActivityWindowMs: 120000,
    leadWakeCooldownMs: 30000,
    wakeAckTimeoutMs: 30000,
    wakeAckMaxRetries: 5,
    wakeRetryCapQuietMs: 600000,
    wakeInputRecheckDelayMs: 150,
    assignedNotClaimedTimeoutMs: 120000,
    workConservationGraceMs: 90000,
    leadMissingAlertThresholdMs: 600000,
    agentHeartbeatTtlMs: 600000
  })
})

test('the new stall grace and lead-missing alert settings are read and validated', () => {
  const tuned = configWith({
    CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS: '45000',
    CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS: '1800000'
  })
  assert.equal(tuned.scheduler.workConservationGraceMs, 45000)
  assert.equal(tuned.scheduler.leadMissingAlertThresholdMs, 1800000)

  // Zero grace is meaningful: an undispatched idle actor counts as a stall at once.
  assert.equal(configWith({ CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS: '0' }).scheduler.workConservationGraceMs, 0)
  for (const invalid of ['-1', 'soon', 'Infinity']) {
    assert.equal(configWith({ CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS: invalid }).scheduler.workConservationGraceMs, 90000, invalid)
  }

  // A zero threshold would raise the alert the moment a lead goes missing, not disable it, so only
  // a positive threshold is accepted.
  for (const invalid of ['0', '-5', 'never', 'Infinity']) {
    assert.equal(configWith({ CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS: invalid }).scheduler.leadMissingAlertThresholdMs, 600000, invalid)
  }
})

test('every scheduler timing setting reaches the service options', () => {
  const env = Object.fromEntries(Object.keys(TIMING_ENV).map((key, index) => [key, String(1000 + index)]))
  const config = configWith({ ...env, CODORQ_AGENT_HEARTBEAT_TTL_MS: '900000' })
  const options = schedulerServiceOptions(config)
  assert.deepEqual({
    preStaleHeartbeatMarginMs: options.preStaleHeartbeatMarginMs,
    idleWakeIntervalMs: options.wakeIdleIntervalMs,
    leadWakeDebounceMs: options.wakeLeadDebounceMs,
    leadActivityWindowMs: options.wakeLeadActivityWindowMs,
    leadWakeCooldownMs: options.wakeLeadCooldownMs,
    wakeAckTimeoutMs: options.wakeAckTimeoutMs,
    wakeAckMaxRetries: options.wakeAckMaxRetries,
    wakeRetryCapQuietMs: options.wakeRetryCapQuietMs,
    wakeInputRecheckDelayMs: options.wakeInputRecheckDelayMs,
    assignedNotClaimedTimeoutMs: options.wakeAssignedNotClaimedTimeoutMs,
    workConservationGraceMs: options.workConservationGraceMs,
    leadMissingAlertThresholdMs: options.leadMissingAlertThresholdMs
  }, Object.fromEntries(Object.entries(TIMING_ENV).map(([key, field]) => [field, Number(env[key])])))
  assert.equal(options.agentHeartbeatTtlMs, 900000)
  assert.equal(options.wakeReadyLowWatermark, config.scheduler.readyLowWatermark)
  assert.equal(options.wakeRunwayMinReadyPerLane, config.scheduler.runwayMinReadyPerLane)
  assert.equal(options.capabilityDownwardFenceDelta, config.capability.downwardFenceDelta)
})

test('the MCP, web and execution services all take their timing from schedulerServiceOptions', () => {
  // The MCP service once dropped the heartbeat TTL and lead activity window, and the web service
  // the activity window and ready watermark, so those settings were silently ignored there.
  for (const file of ['src/index.ts', 'src/web/server.ts', 'src/execution/scheduler.ts']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.match(source, /\.\.\.schedulerServiceOptions\((input\.)?config\)/, file)
    assert.doesNotMatch(source, /wake[A-Za-z]+: (input\.)?config\.scheduler\.(?!idleWakeIntervalMs)/, `${file} wires a scheduler setting by hand`)
  }
})
