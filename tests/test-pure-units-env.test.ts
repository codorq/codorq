import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forwardedReserveEnv, hostCampaignDir, nestedCampaignProblem, scrubbedEnv } from '../scripts/test-pure-units.mjs'
import { resolveSupervisionLimits } from '../scripts/lib/test-resource-supervision.mjs'
import { resolveCampaignConfig } from '../scripts/lib/test-campaign-lease.mjs'
import { fixtureHome } from './support/fixture-home.js'

const linuxHome = fixtureHome('linux', 'runner')
const macHome = fixtureHome('mac', 'dev')

// The reserve values CI actually sets, read from the workflow so this case follows any edit there.
function ciReserveValues() {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const read = (key: string) => [...workflow.matchAll(new RegExp(`${key}: ([0-9]+)`, 'g'))].map((match) => match[1])
  return { host: read('CODORQ_TEST_HOST_RESERVE_MB'), campaign: read('CODORQ_TEST_CAMPAIGN_RESERVE_MB') }
}

const callerEnv = (host: string, campaign: string) => ({
  PATH: '/usr/bin:/bin',
  LANG: 'C.UTF-8',
  HOME: `${linuxHome}`,
  CODORQ_TEST_HOST_RESERVE_MB: host,
  CODORQ_TEST_CAMPAIGN_RESERVE_MB: campaign,
  CODORQ_TEST_CAMPAIGN_DIR: '/tmp/shared-campaigns',
  CODORQ_TEST_MAX_RSS_MB: '99999',
  NODE_OPTIONS: '--require /tmp/preload.js',
  CODORQ_PG_USER: 'codorq',
  PGPASSWORD: 'codorq',
  TMUX: '/tmp/tmux-1/default,1,0'
})

test('both CI test steps set the same reserve values, and the pure lane passes exactly those to the wrapper', () => {
  const ci = ciReserveValues()
  assert.deepEqual(ci.host, ['1024', '1024'])
  assert.deepEqual(ci.campaign, ['4096', '4096'])
  const env: Record<string, string> = scrubbedEnv('/sandbox', callerEnv(ci.host[0], ci.campaign[0]), hostCampaignDir(`${linuxHome}`))
  assert.equal(env.CODORQ_TEST_HOST_RESERVE_MB, '1024')
  assert.equal(env.CODORQ_TEST_CAMPAIGN_RESERVE_MB, '4096')
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith('CODORQ_TEST_')).sort(),
    ['CODORQ_TEST_CAMPAIGN_DIR', 'CODORQ_TEST_CAMPAIGN_RESERVE_MB', 'CODORQ_TEST_HOST_RESERVE_MB'])
  for (const key of ['CODORQ_TEST_CAMPAIGN_RUN_ID', 'CODORQ_TEST_MAX_RSS_MB', 'NODE_OPTIONS', 'CODORQ_PG_USER', 'PGPASSWORD', 'TMUX']) {
    assert.equal(key in env, false, key)
  }
  assert.equal(env.HOME, '/sandbox/home')
  assert.equal(env.CODORQ_TEST_CAMPAIGN_DIR, `${linuxHome}/.codorq/test-campaigns`)

  // What the spawned wrapper derives from that environment: a 1 GiB host reserve plus a 4 GiB
  // campaign reserve, so the admission floor is 5 GiB, with the default 4 GiB RSS cap unchanged.
  const limits = resolveSupervisionLimits(env)
  assert.equal(limits.hostReserveMb, 1024)
  assert.equal(limits.maxRssMb, 4096)
  const campaign = resolveCampaignConfig(env, { homeDir: env.HOME, reserveMb: limits.maxRssMb, hostReserveMb: limits.hostReserveMb })
  assert.equal(campaign.reserveMb, 4096)
  assert.equal(campaign.hostReserveMb + campaign.reserveMb, 5120)
  assert.equal(campaign.slots, 1)
})

test('CI provisions and isolates both dedicated Postgres fixtures from the pure lane', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const setup = workflow.indexOf('- name: Create isolated integration test databases')
  const full = workflow.indexOf('- name: Test\n')
  const pure = workflow.indexOf('- name: Pure-unit tests')
  assert.ok(setup >= 0 && setup < full && full < pure)
  assert.match(workflow.slice(setup, full), /CREATE DATABASE codorq_inbox_test_ci/)
  assert.match(workflow.slice(setup, full), /CREATE DATABASE codorq_86d_test_ci/)
  const fullStep = workflow.slice(full, workflow.indexOf('\n  pure-units:', full))
  for (const line of [
    'CODORQ_TEST_PG_DATABASE: codorq_inbox_test_ci',
    'CODORQ_TEST_PG_CONFIRM_DATABASE: codorq_inbox_test_ci',
    "CODORQ_TEST_PG_ISOLATED: '1'",
    "CODORQ_TEST_PG_SSL: 'false'",
    'CODORQ_CONTROL_HISTORY_TEST_PG_URL: postgres://codorq@127.0.0.1:5432/codorq_86d_test_ci'
  ]) assert.ok(fullStep.includes(line), line)
  assert.doesNotMatch(workflow.slice(pure), /CODORQ_TEST_PG_|CODORQ_CONTROL_HISTORY_TEST_PG_URL|PGPASSWORD|PGDATABASE/)
  const env = scrubbedEnv('/sandbox', {
    ...callerEnv('1024', '4096'),
    CODORQ_TEST_PG_DATABASE: 'codorq_inbox_test_ci',
    CODORQ_TEST_PG_PASSWORD: 'fixture-only',
    CODORQ_CONTROL_HISTORY_TEST_PG_URL: 'postgres://fixture-user@127.0.0.1:5432/codorq_86d_test_ci',
    CODORQ_TEST_PG_ISOLATED: '1'
  }, hostCampaignDir(`${linuxHome}`))
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith('CODORQ_TEST_PG_')), [])
  assert.equal('CODORQ_CONTROL_HISTORY_TEST_PG_URL' in env, false)
})

test('without the reserve keys the pure lane leaves the wrapper on its local defaults', () => {
  const env: Record<string, string> = scrubbedEnv('/sandbox', { PATH: '/usr/bin' }, hostCampaignDir(`${macHome}`))
  assert.equal('CODORQ_TEST_HOST_RESERVE_MB' in env, false)
  assert.equal('CODORQ_TEST_CAMPAIGN_RESERVE_MB' in env, false)
  assert.equal(resolveSupervisionLimits(env).hostReserveMb, 12288)
})

test('a malformed reserve value refuses the lane instead of falling back to the default', () => {
  for (const value of ['', '0', '-1', '1e3', ' 1024', '1024 ', '10240000', 'abc']) {
    assert.throws(() => forwardedReserveEnv({ CODORQ_TEST_HOST_RESERVE_MB: value }),
      /CODORQ_TEST_HOST_RESERVE_MB must be a positive whole number of MiB/, JSON.stringify(value))
    assert.throws(() => scrubbedEnv('/sandbox', { CODORQ_TEST_CAMPAIGN_RESERVE_MB: value }),
      /CODORQ_TEST_CAMPAIGN_RESERVE_MB must be a positive whole number of MiB/, JSON.stringify(value))
  }
})

test('every pure-lane sandbox joins the same host-wide lease directory while its test HOME stays private', () => {
  const callerHome = `${macHome}`
  const first: Record<string, string> = scrubbedEnv('/tmp/codorq-test-pure-a', { PATH: '/usr/bin', HOME: callerHome }, hostCampaignDir(callerHome))
  const second: Record<string, string> = scrubbedEnv('/tmp/codorq-test-pure-b', { PATH: '/usr/bin', HOME: callerHome }, hostCampaignDir(callerHome))
  assert.equal(first.CODORQ_TEST_CAMPAIGN_DIR, second.CODORQ_TEST_CAMPAIGN_DIR)
  assert.equal(first.HOME, '/tmp/codorq-test-pure-a/home')
  assert.equal(second.HOME, '/tmp/codorq-test-pure-b/home')

  // The directory the wrapper uses inside the sandbox is the one an ordinary wrapped run of the same
  // user takes by default, so the pure lane and `npm test` serialize against each other.
  const limits = resolveSupervisionLimits(first)
  const insideSandbox = resolveCampaignConfig(first, { homeDir: first.HOME, reserveMb: limits.maxRssMb, hostReserveMb: limits.hostReserveMb })
  const ordinaryRun = resolveCampaignConfig({}, { homeDir: callerHome, reserveMb: limits.maxRssMb, hostReserveMb: limits.hostReserveMb })
  assert.equal(insideSandbox.dir, ordinaryRun.dir)
  assert.equal(insideSandbox.dir, `${macHome}/.codorq/test-campaigns`)
})

test('an incoming campaign directory never redirects the pure lane lease', () => {
  const env: Record<string, string> = scrubbedEnv('/sandbox', {
    PATH: '/usr/bin',
    CODORQ_TEST_CAMPAIGN_DIR: '/tmp/private-campaigns'
  }, hostCampaignDir(`${macHome}`))
  assert.equal(env.CODORQ_TEST_CAMPAIGN_DIR, `${macHome}/.codorq/test-campaigns`)
  assert.equal(hostCampaignDir(`${macHome}`), `${macHome}/.codorq/test-campaigns`)
})

test('a pure lane started inside a supervised campaign is refused before any sandbox or wrapper', () => {
  assert.match(nestedCampaignProblem({ CODORQ_TEST_CAMPAIGN_RUN_ID: 'outer-run' }) ?? '', /nested campaigns are refused/)
  assert.equal(nestedCampaignProblem({ PATH: '/usr/bin' }), null)
  assert.equal(nestedCampaignProblem({ CODORQ_TEST_CAMPAIGN_RUN_ID: '' }), null)
  const runner = readFileSync(new URL('../scripts/test-pure-units.mjs', import.meta.url), 'utf8')
  const body = runner.slice(runner.indexOf('function main() {'))
  assert.ok(body.indexOf('nestedCampaignProblem()') < body.indexOf('mkdtempSync('), 'refusal precedes sandbox creation')
  assert.ok(body.indexOf('nestedCampaignProblem()') < body.indexOf('spawnSync('), 'refusal precedes the wrapper spawn')
})

test('real nested entry points refuse under the inherited parent campaign without launching another group', {
  skip: process.env.CODORQ_TEST_CAMPAIGN_RUN_ID ? false : 'requires a real supervised parent campaign'
}, () => {
  // Keep the actual parent marker. No fabricated run identity or inner campaign is admitted.
  // The wrapper may write only its refusal receipt in this private fixture directory.
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-nested-refusal-')))
  const campaign = join(fixture, 'campaign')
  const pureTmp = join(fixture, 'pure-tmp-must-not-exist')
  try {
    const wrapper = spawnSync(process.execPath, [
      new URL('../scripts/run-tests.mjs', import.meta.url).pathname,
      '--eval', 'throw new Error("nested child must never start")'
    ], {
      env: { ...process.env, CODORQ_TEST_CAMPAIGN_DIR: campaign },
      encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024
    })
    assert.equal(wrapper.error, undefined)
    assert.equal(wrapper.status, 3, wrapper.stderr)
    assert.match(wrapper.stderr, /nested_campaign_refused/)
    assert.equal(existsSync(join(campaign, 'slot-0.json')), false)
    assert.equal(existsSync(join(campaign, 'admission.lock')), false)
    const receipts = readdirSync(join(campaign, 'receipts'))
    assert.equal(receipts.length, 1)
    const receipt = JSON.parse(readFileSync(join(campaign, 'receipts', receipts[0]), 'utf8'))
    assert.equal(receipt.reason, 'nested_campaign_refused')
    assert.equal('pgid' in receipt, false, 'no inner group was created')

    const pure = spawnSync(process.execPath, [
      new URL('../scripts/test-pure-units.mjs', import.meta.url).pathname
    ], {
      env: { ...process.env, TMPDIR: pureTmp, TMP: pureTmp, TEMP: pureTmp },
      encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024
    })
    assert.equal(pure.error, undefined)
    assert.equal(pure.status, 2, pure.stderr)
    assert.match(pure.stderr, /nested campaigns are refused/)
    assert.equal(existsSync(pureTmp), false, 'refusal precedes sandbox creation')
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
