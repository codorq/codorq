import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_OPENCODE_TERMINAL_MODE, buildAgentLaunchCommand as buildCommand, type AgentLaunchOptions } from '../src/terminal/command-builder.js'

// These string-format cases have no explicit database launch configuration.
const buildAgentLaunchCommand = (options: AgentLaunchOptions) => buildCommand({ ...options, env: {} })

test('buildAgentLaunchCommand builds basic commands', () => {
  assert.strictEqual(buildAgentLaunchCommand({ family: 'claude' }), 'claude')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'antigravity' }), 'agy')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'codex' }), 'codex --no-daemon')
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'opencode', openCodeMode: 'linear', runtimeRoot: '/codorq' }),
    'node /codorq/scripts/opencode-terminal-adapter.mjs --enable-presence-claim true'
  )
})

test('buildAgentLaunchCommand handles models', () => {
  assert.strictEqual(buildAgentLaunchCommand({ family: 'claude', model: 'sonnet' }), 'claude --model sonnet')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'antigravity', model: 'pro' }), 'agy --model pro')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'codex', model: 'gpt-5' }), 'codex --no-daemon -m gpt-5')
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'opencode', openCodeMode: 'linear', model: 'ollama/qwen3-coder:30b-a3b', runtimeRoot: '/codorq' }),
    'node /codorq/scripts/opencode-terminal-adapter.mjs --model ollama/qwen3-coder:30b-a3b --enable-presence-claim true'
  )
})

test('buildAgentLaunchCommand handles effort/profile for codex', () => {
  assert.strictEqual(buildAgentLaunchCommand({ family: 'codex', effort: 'high' }), 'codex --no-daemon -p high')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'codex', profile: 'custom' }), 'codex --no-daemon -p custom')
})

test('buildAgentLaunchCommand handles resumeId', () => {
  assert.strictEqual(buildAgentLaunchCommand({ family: 'claude', resumeId: 'abc-123' }), 'claude --resume abc-123')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'antigravity', resumeId: 'def-456', model: 'pro' }), 'agy --model pro --conversation def-456')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'codex', resumeId: '0199-codex' }), 'codex --no-daemon resume 0199-codex')
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'opencode', openCodeMode: 'linear', resumeId: 'ses_123', runtimeRoot: '/codorq' }),
    'node /codorq/scripts/opencode-terminal-adapter.mjs --session ses_123 --enable-presence-claim true'
  )
})

test('buildAgentLaunchCommand defaults OpenCode to the native TUI', () => {
  assert.strictEqual(DEFAULT_OPENCODE_TERMINAL_MODE, 'native-tui')
  assert.strictEqual(buildAgentLaunchCommand({ family: 'opencode', runtimeRoot: '/codorq' }), 'opencode')
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'opencode', model: 'openai/gpt-5', resumeId: 'ses_123', runtimeRoot: '/codorq' }),
    'opencode -m openai/gpt-5 --session ses_123'
  )
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'opencode', openCodeMode: 'native-tui', model: 'openai/gpt-5', resumeId: 'ses_123' }),
    'opencode -m openai/gpt-5 --session ses_123'
  )
})

test('buildAgentLaunchCommand keeps Codorq and OpenCode identities distinct', () => {
  assert.strictEqual(
    buildAgentLaunchCommand({
      family: 'opencode',
      openCodeMode: 'linear',
      runtimeRoot: '/codorq',
      workspaceId: 'workspace-a',
      adapterKey: 'tier-one',
      agentId: 'codorq-agent-7',
      codorqSessionId: 'codorq-session-9',
      model: 'provider/model'
    }),
    'node /codorq/scripts/opencode-terminal-adapter.mjs --workspace workspace-a --adapter-key tier-one --agent-id codorq-agent-7 --codorq-session codorq-session-9 --model provider/model --enable-presence-claim true'
  )
})

test('buildAgentLaunchCommand handles cwd with quoting', () => {
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'claude', cwd: '/path/to/project' }),
    'cd /path/to/project && claude'
  )
  assert.strictEqual(
    buildAgentLaunchCommand({ family: 'claude', cwd: "/path/with space's" }),
    "cd '/path/with space'\\''s' && claude"
  )
})

test('buildAgentLaunchCommand handles unknown family', () => {
  assert.strictEqual(buildAgentLaunchCommand({ family: 'unknown-agent' }), 'unknown-agent')
})
