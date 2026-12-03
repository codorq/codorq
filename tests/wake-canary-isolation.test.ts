import test from 'node:test'
import assert from 'node:assert/strict'
import { canaryIsolationViolations } from '../scripts/lib/wake-canary-isolation.mjs'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'op')

const root = '/tmp/codorq-wake-canary-abc'
const plan = {
  canaryRoot: root,
  codorqDir: `${root}/codorq`,
  tmuxTmpdir: `${root}/tmux`,
  socketPath: `${root}/codorq/channel.sock`,
  mcpPort: 18787,
  webPort: 14173,
  pgDatabase: 'codorq_canary_abc'
}
const shared = {
  operatorCodorqDir: `${macHome}/.codorq`,
  servingDirs: [`${macHome}/work/codorq`],
  operatorPgDatabases: ['codorq'],
  listeningPorts: [8787, 4173, 5432]
}

test('an isolated canary plan has no violations', () => {
  assert.deepEqual(canaryIsolationViolations(plan, shared), [])
})

test('the shared runtime directory, ports, socket and database are refused', () => {
  const violations = canaryIsolationViolations({
    ...plan,
    codorqDir: `${macHome}/.codorq`,
    socketPath: `${macHome}/.codorq/channel.sock`,
    mcpPort: 8787,
    webPort: 4173,
    pgDatabase: 'codorq'
  }, shared)
  assert.deepEqual(violations, [
    `codorqDir is outside the canary root: ${macHome}/.codorq`,
    `socketPath is outside the canary root: ${macHome}/.codorq/channel.sock`,
    'mcpPort 8787 is a shared runtime port',
    'webPort 4173 is a shared runtime port',
    'database codorq is not a disposable codorq_canary_* database',
    "database codorq is the operator's database"
  ])
})

test('a canary root inside or around a shared directory is refused', () => {
  const nested = canaryIsolationViolations({ ...plan, canaryRoot: `${macHome}/.codorq/canary`, codorqDir: `${macHome}/.codorq/canary/c`, tmuxTmpdir: `${macHome}/.codorq/canary/t`, socketPath: `${macHome}/.codorq/canary/s` }, shared)
  assert.deepEqual(nested, [`canary root overlaps a shared runtime directory: ${macHome}/.codorq`])
  const around = canaryIsolationViolations({ ...plan, canaryRoot: macHome, codorqDir: `${macHome}/c`, tmuxTmpdir: `${macHome}/t`, socketPath: `${macHome}/s` }, shared)
  assert.equal(around.length, 2)
})

test('a busy, privileged or duplicated port and a relative path are refused', () => {
  assert.deepEqual(canaryIsolationViolations({ ...plan, mcpPort: 5432, webPort: 80, tmuxTmpdir: 'tmux' }, shared), [
    'tmuxTmpdir must be an absolute path: tmux',
    'mcpPort 5432 is already in use',
    'webPort is not a valid unprivileged port: 80'
  ])
  assert.deepEqual(canaryIsolationViolations({ ...plan, webPort: plan.mcpPort }, shared), ['mcpPort and webPort must differ'])
})

test('socket paths too long for macOS are refused before anything starts', () => {
  const deep = '/var/folders/sm/bkj_wcd10w7fn4qf81w_p9y00000gn/T/codorq-wake-canary-b2a12924-sftjgJ'
  const violations = canaryIsolationViolations({ ...plan, canaryRoot: deep, codorqDir: `${deep}/codorq`, tmuxTmpdir: `${deep}/tmux`, socketPath: `${deep}/codorq/channel.sock` }, shared)
  assert.deepEqual(violations.map((line) => line.split(':')[0]), ['socketPath is longer than 100 bytes', 'tmuxTmpdir leaves no room for the tmux socket'])
})
