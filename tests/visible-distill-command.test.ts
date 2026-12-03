import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildVisibleDistillSessionName,
  buildVisibleDistillTitle,
  buildVisibleDistillTmuxCommand
} from '../src/execution/visible-distill.js'

test('builds readable visible distillation title and stable tmux session name', () => {
  assert.equal(
    buildVisibleDistillTitle('codorq-runtime', 'workspace', 'codex'),
    'distill:codorq-runtime:workspace:codex'
  )
  assert.equal(
    buildVisibleDistillTitle('', 'global', 'manual'),
    'distill:global:global:manual'
  )
  assert.equal(
    buildVisibleDistillSessionName('Codorq Runtime!', 'workspace'),
    'codorq-distill-codorq-runtime-workspace'
  )
})

test('wraps a distillation command in tmux without leaking unrelated environment exports', () => {
  const parts = buildVisibleDistillTmuxCommand({
    sessionName: 'codorq-distill-demo-workspace',
    title: 'distill:demo:workspace:codex',
    command: ['node', '-e', 'console.log("visible")'],
    env: {
      PATH: '/usr/bin',
      CODORQ_DISTILL_RUN_ID: 'run 1',
      CODORQ_DISTILL_WORKSPACE: 'demo',
      CODORQ_DISTILL_VISIBLE: 'true',
      CODORQ_DREAM_RUN_ID: 'run 1'
    },
    logPath: '/tmp/codorq distill/run.log'
  })

  assert.equal(parts[0], 'tmux')
  assert.deepEqual(parts.slice(1, 5), ['new-session', '-A', '-s', 'codorq-distill-demo-workspace'])
  const script = parts.at(-1) ?? ''
  assert.match(script, /tmux select-pane -T/)
  assert.match(script, /distill:demo:workspace:codex/)
  assert.match(script, /export CODORQ_DISTILL_RUN_ID=.*run 1/)
  assert.match(script, /export CODORQ_DISTILL_VISIBLE=.*true/)
  assert.doesNotMatch(script, /export PATH=/)
  assert.match(script, /\/tmp\/codorq distill\/run\.log/)
  assert.match(script, /node.*-e.*console\.log\("visible"\)/)
  assert.match(script, /command_status=\$\{pipestatus\[1\]\}/)
  assert.doesNotMatch(script, /(^|\n)status=\$\{pipestatus\[1\]\}/)
  assert.match(script, /exit \$command_status/)
})

test('rejects an empty visible distillation command', () => {
  assert.throws(
    () => buildVisibleDistillTmuxCommand({
      sessionName: 'codorq-distill-demo-workspace',
      title: 'distill:demo:workspace:codex',
      command: [],
      env: {},
      logPath: '/tmp/run.log'
    }),
    /requires at least one command token/
  )
})
