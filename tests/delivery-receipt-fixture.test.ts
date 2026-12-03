import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDeliveryRepo } from './support/delivery-receipt-fixture.js'

const IDENTITY_ENV = [
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'HOME'
] as const

function withNoHostGitIdentity(run: () => void): void {
  const saved = Object.fromEntries(IDENTITY_ENV.map(key => [key, process.env[key]]))
  const home = mkdtempSync(join(tmpdir(), 'codorq-fixture-home-'))
  try {
    for (const key of IDENTITY_ENV) delete process.env[key]
    process.env.HOME = home
    process.env.GIT_CONFIG_GLOBAL = join(home, 'empty-gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_COUNT = '1'
    process.env.GIT_CONFIG_KEY_0 = 'user.useConfigOnly'
    process.env.GIT_CONFIG_VALUE_0 = 'true'
    run()
  } finally {
    for (const key of IDENTITY_ENV) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(home, { recursive: true, force: true })
  }
}

test('delivery fixture commits and commit-tree objects do not depend on a host git identity', () => {
  withNoHostGitIdentity(() => {
    const delivery = createDeliveryRepo()
    try {
      const orphanSibling = delivery.git('commit-tree', `${delivery.base}^{tree}`, '-p', delivery.base, '-m', 'sibling')
      assert.match(orphanSibling, /^[0-9a-f]{40}$/)
      assert.match(delivery.git('log', '-1', '--format=%an <%ae> | %cn <%ce>', orphanSibling), /^test <test@example\.invalid> \| test <test@example\.invalid>$/)
      assert.equal(delivery.git('rev-parse', `${delivery.commit}^`), delivery.base)
    } finally {
      delivery.cleanup()
    }
  })
})
