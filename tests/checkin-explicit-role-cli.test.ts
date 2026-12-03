import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname

// The CLI finds its pane through process ancestry with the real tmux client, so a test launched from
// an agent pane would bind to that pane (and fail its provider provenance). A private, empty tmux
// socket directory (short path: socket paths are length-limited) gives the child no tmux server,
// as on CI. Production pane discovery is unchanged.
function isolatedTmuxDir() {
  return mkdtempSync('/tmp/cq-tmux-')
}

function cliWith(args: string[], dataDir: string, tmuxDir: string) {
  return spawnSync('npx', ['tsx', 'src/index.ts', ...args], {
    cwd: repoRoot,
    encoding: 'utf-8',
    env: {
      ...process.env,
      TMUX_TMPDIR: tmuxDir,
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_AGENT_FAMILY: 'codex',
      CODORQ_AGENT_ROLES: 'dev',
      CODORQ_AGENT_ID: '',
      CODORQ_SESSION_ID: '',
      TMUX: '',
      TMUX_PANE: '',
      NODE_ENV: 'test'
    }
  })
}

test('CLI c registers the role named in the request instead of the launch roster', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-checkin-role-cli-'))
  const tmuxDir = isolatedTmuxDir()
  const cli = (args: string[], dir: string) => cliWith(args, dir, tmuxDir)
  try {
    const workspace = cli([
      'workspace-upsert',
      '--id', 'ws-explicit-role',
      '--title', 'Explicit role check-in',
      '--path', join(dataDir, 'project')
    ], dataDir)
    assert.equal(workspace.status, 0, `workspace setup failed: ${workspace.stdout}${workspace.stderr}`)

    const checkIn = cli(['c', 'as', 'reviewer', '--workspace', 'ws-explicit-role'], dataDir)
    assert.equal(checkIn.status, 0, `check-in failed: ${checkIn.stdout}${checkIn.stderr}`)
    assert.match(checkIn.stdout, /"roles"\s*:\s*\[\s*"reviewer"\s*\]/)
    assert.doesNotMatch(checkIn.stdout, /"roles"\s*:\s*\[\s*"dev"\s*\]/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(tmuxDir, { recursive: true, force: true })
  }
})

test('CLI c refuses an equally claimed cwd instead of following the inherited workspace hint', () => {
  // Task 86c67ae1: two workspaces register the same project path; CODORQ_WORKSPACE_ID is only a hint.
  // realpath: the child's process.cwd() reports /private/var on macOS, not the /var tmpdir alias.
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-checkin-ambiguous-cli-')))
  const project = join(dataDir, 'shared')
  mkdirSync(project)
  const tmuxDir = isolatedTmuxDir()
  const run = (args: string[], cwd: string, env: Record<string, string> = {}) =>
    spawnSync(join(repoRoot, 'node_modules/.bin/tsx'), [join(repoRoot, 'src/index.ts'), ...args], {
      cwd, encoding: 'utf-8',
      env: { ...process.env, CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite', CODORQ_AGENT_FAMILY: 'codex', CODORQ_AGENT_ROLES: 'dev',
        CODORQ_AGENT_ID: '', CODORQ_SESSION_ID: '', CODORQ_WORKSPACE_ID: '', TMUX: '', TMUX_PANE: '', TMUX_TMPDIR: tmuxDir, NODE_ENV: 'test', ...env }
    })
  try {
    for (const id of ['tns-amb-a', 'tns-amb-b']) {
      const created = run(['workspace-upsert', '--id', id, '--title', id, '--path', project], repoRoot)
      assert.equal(created.status, 0, `workspace setup failed: ${created.stdout}${created.stderr}`)
    }
    const resolved = run(['workspace-resolve', '--project', project], repoRoot)
    assert.deepEqual(JSON.parse(resolved.stdout).ambiguousWorkspaceIds, ['tns-amb-a', 'tns-amb-b'])

    const hinted = run(['c'], project, { CODORQ_WORKSPACE_ID: 'tns-amb-b' })
    assert.equal(hinted.status, 1, hinted.stdout)
    assert.match(hinted.stderr, /belongs equally to workspaces tns-amb-a, tns-amb-b\. Pass --workspace <id> explicitly/)
    assert.doesNotMatch(hinted.stdout, /"agentId"|"roles"/, 'nothing was registered')

    const explicit = run(['c', '--workspace', 'tns-amb-a'], project)
    assert.equal(explicit.status, 0, `explicit check-in failed: ${explicit.stdout}${explicit.stderr}`)
    assert.match(explicit.stdout, /tns-amb-a/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(tmuxDir, { recursive: true, force: true })
  }
})
