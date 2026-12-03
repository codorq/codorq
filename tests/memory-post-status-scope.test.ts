import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveMemoryProjectPath } from '../src/mcp/server.js'

// resolveMemoryProjectPath only reads getWorkspaceByIdAsync / getSessionByIdAsync,
// so a narrow stub exercises the project-path selection that scopes memory_post_status
// writes (project-scoped collaboration doc vs the global collaboration hot spot).
function stubService(opts: {
  workspaces?: Record<string, { primaryPath?: string; paths?: string[] }>
  sessions?: Record<string, { projectPath?: string }>
} = {}): any {
  return {
    async getWorkspaceByIdAsync(id: string) {
      return opts.workspaces?.[id]
    },
    async getSessionByIdAsync(id: string) {
      return opts.sessions?.[id]
    }
  }
}

test('memory_post_status scope: explicit projectPath wins', async () => {
  const service = stubService()
  assert.equal(await resolveMemoryProjectPath(service, { projectPath: '/tmp/explicit' }), '/tmp/explicit')
})

test('memory_post_status scope: workspaceId resolves to the workspace project path (no global hot spot)', async () => {
  const service = stubService({ workspaces: { ws1: { primaryPath: '/tmp/ws1', paths: ['/tmp/ws1'] } } })
  assert.equal(await resolveMemoryProjectPath(service, { workspaceId: 'ws1' }), '/tmp/ws1')
})

test('memory_post_status scope: workspaceId falls back to first workspace path when primaryPath is unset', async () => {
  const service = stubService({ workspaces: { ws1: { paths: ['/tmp/ws1-first'] } } })
  assert.equal(await resolveMemoryProjectPath(service, { workspaceId: 'ws1' }), '/tmp/ws1-first')
})

test('memory_post_status scope: a project-bound sessionId takes precedence over workspaceId', async () => {
  const service = stubService({
    sessions: { s1: { projectPath: '/tmp/from-session' } },
    workspaces: { ws1: { primaryPath: '/tmp/ws1' } }
  })
  assert.equal(await resolveMemoryProjectPath(service, { sessionId: 's1', workspaceId: 'ws1' }), '/tmp/from-session')
})

test('memory_post_status scope: no project/workspace context resolves to undefined (intentional global)', async () => {
  const service = stubService({ workspaces: { ws1: { primaryPath: '/tmp/ws1' } } })
  assert.equal(await resolveMemoryProjectPath(service, { agent: 'claude', status: 'x' } as any), undefined)
})
