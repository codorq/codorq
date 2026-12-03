import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildManualLaunchPlan,
  formatManualLaunchPlan
} from '../src/terminal/manual-launch-planner.js'

const baseInput = {
  env: {},
  workspaceId: 'demo workspace',
  workspaceTitle: 'Demo Workspace',
  projectPath: "/tmp/codorq demo's",
  taskId: 'task-123',
  taskTitle: 'Demo launch slice',
  runtimeRoot: '/codorq-runtime',
  roster: [
    {
      label: 'Lead One',
      family: 'claude',
      role: 'lead',
      model: 'sonnet-4.6'
    },
    {
      label: 'Codex Dev',
      family: 'codex',
      role: 'frontend_dev',
      model: 'gpt-5.3-codex',
      effort: 'high'
    },
    {
      label: 'QA Agent',
      family: 'antigravity',
      role: 'qa',
      model: 'Gemini 3.5 Flash (Medium)',
      projectPath: '/tmp/qa'
    },
    {
      label: 'OpenCode Local',
      family: 'opencode',
      role: 'dev',
      model: 'ollama/qwen3-coder:30b-a3b'
    }
  ]
}

test('buildManualLaunchPlan generates safe deterministic tmux commands', () => {
  const plan = buildManualLaunchPlan(baseInput)

  assert.equal(plan.tmuxSessionName, 'codorq-ws-demo-workspace')
  assert.equal(plan.tmuxWindowName, 'agents')
  assert.equal(plan.panes.length, 4)
  assert.equal(plan.commands[0], "tmux new-session -d -s codorq-ws-demo-workspace -n agents -c '/tmp/codorq demo'\\''s'")
  assert.ok(plan.commands.includes("tmux set-option -t codorq-ws-demo-workspace pane-border-status top"))
  assert.ok(plan.commands.includes("tmux set-option -t codorq-ws-demo-workspace pane-border-style 'fg=colour39'"))
  assert.ok(plan.commands.includes("tmux set-option -t codorq-ws-demo-workspace pane-active-border-style 'fg=colour214,bold'"))
  assert.ok(plan.commands.includes("tmux set-option -t codorq-ws-demo-workspace pane-border-format '#{?pane_active,#[fg=colour214 bold],#[fg=colour39]} #{pane_index} #{pane_id}: #{pane_title} '"))
  assert.ok(plan.commands.some(command => command.includes('split-window -v')))
  assert.ok(plan.commands.some(command => command.includes('split-window -h')))
  assert.ok(plan.commands.some(command => command.includes('select-pane') && command.includes("'Lead One lead s46 · idle'")))
  assert.ok(plan.commands.every(command => !command.includes('kill-session')))
  assert.ok(plan.commands.every(command => !command.includes('send-keys')))
})

test('buildManualLaunchPlan builds per-pane commands and role prompts', () => {
  const plan = buildManualLaunchPlan(baseInput)
  const codexPane = plan.panes.find(pane => pane.label === 'Codex Dev')
  const qaPane = plan.panes.find(pane => pane.label === 'QA Agent')
  const openCodePane = plan.panes.find(pane => pane.label === 'OpenCode Local')

  assert.ok(codexPane)
  assert.ok(codexPane.launchCommand.startsWith("cd '/tmp/codorq demo'\\''s' && env CODORQ_WORKSPACE_ID='demo workspace' codex "))
  assert.match(codexPane.launchCommand, /shell_environment_policy\.set\.CODORQ_WORKSPACE_ID="demo workspace"/)
  assert.match(codexPane.launchCommand, /-m gpt-5\.3-codex -p high$/)
  assert.match(codexPane.startupPrompt, /workspace demo workspace/)
  assert.match(codexPane.startupPrompt, /Demo launch slice \(task-123\)/)
  assert.match(codexPane.startupPrompt, /workspace_my_work/)

  assert.ok(qaPane)
  assert.equal(qaPane.launchCommand, "cd /tmp/qa && agy --model 'Gemini 3.5 Flash (Medium)'")

  assert.ok(openCodePane)
  assert.match(openCodePane.launchCommand, /^cd .* && opencode -m ollama\/qwen3-coder:30b-a3b$/)
  assert.doesNotMatch(openCodePane.launchCommand, /opencode-terminal-adapter/)
})

test('buildManualLaunchPlan defaults OpenCode to the native TUI and keeps linear explicit', () => {
  const native = buildManualLaunchPlan({
    env: {},
    workspaceId: 'demo',
    projectPath: '/tmp/demo',
    roster: [{ label: 'OpenCode TUI', family: 'opencode', role: 'dev' }]
  })
  assert.equal(native.panes[0].launchCommand, 'cd /tmp/demo && opencode')

  const explicitNative = buildManualLaunchPlan({
    env: {},
    workspaceId: 'demo',
    projectPath: '/tmp/demo',
    roster: [{ label: 'OpenCode TUI', family: 'opencode', role: 'dev', openCodeMode: 'native-tui' }]
  })
  assert.equal(explicitNative.panes[0].launchCommand, 'cd /tmp/demo && opencode')

  const linear = buildManualLaunchPlan({
    env: {},
    workspaceId: 'demo',
    projectPath: '/tmp/demo',
    roster: [{ label: 'OpenCode Linear', family: 'opencode', role: 'dev', openCodeMode: 'linear' }]
  })
  assert.match(linear.panes[0].launchCommand, /^cd \/tmp\/demo && node .*scripts\/opencode-terminal-adapter\.mjs/)
  assert.match(linear.panes[0].launchCommand, /--workspace demo/)
  assert.match(linear.panes[0].launchCommand, /--adapter-key 'OpenCode Linear'/)
})

test('formatManualLaunchPlan labels output as manual launch assistant', () => {
  const plan = buildManualLaunchPlan(baseInput)
  const text = formatManualLaunchPlan(plan)

  assert.match(text, /Manual Codorq launch assistant/)
  assert.match(text, /Manual launch assistant only/)
  assert.match(text, /Tmux setup commands:/)
  assert.match(text, /Launch command to type manually:/)
  assert.match(text, /Startup prompt:/)
  assert.ok(plan.commands.every(command => !command.includes('kill-session')))
})

test('buildManualLaunchPlan rejects missing roster entries', () => {
  assert.throws(
    () => buildManualLaunchPlan({ workspaceId: 'w', projectPath: '/tmp', roster: [] }),
    /roster must include at least one entry/
  )
  assert.throws(
    () => buildManualLaunchPlan({
      workspaceId: 'w',
      projectPath: '/tmp',
      roster: [{ label: '', family: 'codex', role: 'dev' }]
    }),
    /roster\[0\]\.label is required/
  )
})
