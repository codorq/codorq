import test from 'node:test'
import assert from 'node:assert/strict'
import {
  findUnexpectedlyActive,
  formatMcpExposure,
  resolveMcpExposure,
  type McpExposureInput
} from '../src/core/mcp-exposure.js'

const macHome = ['', 'Users', 'x'].join('/')

const CODORQ_DIR = `${macHome}/work/codorq`
const OTHER_DIR = `${macHome}/work/storefront-web-v2`

// The shape the host configuration actually has after Figma was scoped to the project that needs
// it and Serena was stashed and denied: both are absent from a fresh session here, while the
// runtime's own server arrives from a walked-up .mcp.json under enableAllProjectMcpServers.
const input: McpExposureInput = {
  enableAllProjectMcpServers: true,
  mcpJson: [{ path: '~/.mcp.json', servers: { codorq: { type: 'http' } } }],
  hostConfig: {
    mcpServers: { bitbucket: {}, playwright: {}, figma: { disabled: true } },
    mcpServersStashed: { serena: {}, [`atlassian@${macHome}/work/confluence`]: {} },
    projects: {
      [CODORQ_DIR]: { disabledMcpServers: ['serena'] },
      [OTHER_DIR]: { mcpServers: { figma: {}, 'angular-cli': {} } }
    }
  }
}

function serversOf(exposure: ReturnType<typeof resolveMcpExposure>): string[] {
  return exposure.active.map((entry) => entry.server)
}

test('a walked-up .mcp.json server counts toward the baseline, a project-scoped one does not', () => {
  const exposure = resolveMcpExposure(input, CODORQ_DIR)
  assert.deepEqual(serversOf(exposure), ['bitbucket', 'codorq', 'playwright'])
  assert.equal(exposure.active.find((entry) => entry.server === 'codorq')?.source, '~/.mcp.json')
  assert.deepEqual(exposure.scopedElsewhere, [
    { server: 'angular-cli', directories: [OTHER_DIR] },
    { server: 'figma', directories: [OTHER_DIR] }
  ])
})

test('a .mcp.json server is not live when it is neither auto-enabled nor named', () => {
  const exposure = resolveMcpExposure({ ...input, enableAllProjectMcpServers: false }, CODORQ_DIR)
  assert.ok(!serversOf(exposure).includes('codorq'), 'enableAllProjectMcpServers is what makes it live')
  assert.match(exposure.onDemand.find((entry) => entry.server === 'codorq')?.reason ?? '', /not enabled/)

  const named = resolveMcpExposure(
    {
      ...input,
      enableAllProjectMcpServers: false,
      hostConfig: {
        ...input.hostConfig,
        projects: { ...input.hostConfig.projects, [CODORQ_DIR]: { enabledMcpjsonServers: ['codorq'] } }
      }
    },
    CODORQ_DIR
  )
  assert.ok(serversOf(named).includes('codorq'), 'naming it in enabledMcpjsonServers is the other way in')
})

test('an entry marked disabled is off even though it sits in the global server map', () => {
  const exposure = resolveMcpExposure(input, CODORQ_DIR)
  assert.ok(!serversOf(exposure).includes('figma'))
  assert.equal(exposure.onDemand.find((entry) => entry.server === 'figma')?.reason, 'entry marked disabled')
})

test('a stashed server and a directory-denied server both report as off with their reason', () => {
  const exposure = resolveMcpExposure(input, CODORQ_DIR)
  const reasons = new Map(exposure.onDemand.map((entry) => [entry.server, entry.reason]))
  assert.equal(reasons.get('atlassian'), 'stashed', 'a path-qualified stash key still names its server')
  assert.equal(reasons.get('serena'), 'stashed', 'stashing is the stronger statement when both apply')
  assert.ok(!serversOf(exposure).includes('serena'))
})

test('a directory that configures a server overrides a globally disabled entry', () => {
  assert.deepEqual(serversOf(resolveMcpExposure(input, OTHER_DIR)), [
    'angular-cli',
    'bitbucket',
    'codorq',
    'figma',
    'playwright'
  ])
})

test('a server that was supposed to be gone but is still enabled is reported as a regression', () => {
  const regressed = resolveMcpExposure(
    { hostConfig: { mcpServers: { figma: {}, accesslint: {}, bitbucket: {} } } },
    CODORQ_DIR
  )
  assert.deepEqual(findUnexpectedlyActive(regressed, ['accesslint', 'figma', 'serena']), ['accesslint', 'figma'])
  assert.deepEqual(findUnexpectedlyActive(resolveMcpExposure(input, CODORQ_DIR), ['accesslint', 'figma', 'serena']), [])
})

test('an unknown directory falls back to the global set rather than throwing', () => {
  const exposure = resolveMcpExposure(input, `${macHome}/somewhere-new`)
  assert.deepEqual(serversOf(exposure), ['bitbucket', 'codorq', 'playwright'])
  const rendered = formatMcpExposure(exposure, `${macHome}/somewhere-new`)
  assert.match(rendered, /off .*serena \[stashed\]/)
  assert.match(rendered, /not resolvable from configuration/, 'the report must state what it cannot see')
})
