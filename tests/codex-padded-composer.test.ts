import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { formatClearDirective } from '../src/core/context-policy.js'
import { classifyPaneForRedrive, inspectPaneInput, sendTextToTargetWithEnterVerification, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
const fixture = (name: string) => readFileSync(new URL(`./fixtures/codex-delivery-0.162.1/${name}`, import.meta.url), 'utf8')
const recorded = fixture('padded-wake-pane.txt')
const prompt = fixture('wake-prompt.txt')

test('Codex checkpoint nudge fits its composer and separates checkpoint from reset authority', () => {
  const cycleId = '11111111-2222-4333-8444-555555555555'
  const directive = formatClearDirective(74, 'codex', { id: cycleId, driver: 'operator' })
  assert.ok(Buffer.byteLength(directive, 'utf8') <= 288)
  assert.ok(directive.includes(`contextLifecycleCycleId ${cycleId}; contextLifecycleAction clear`))
  assert.match(directive, /capture_checkpoint \+ memory_post_status/)
  assert.match(directive, /Wait for runtime\/operator reset; then re-onboard with c/)
  assert.doesNotMatch(directive, /start.*reset|\/clear|\/compact/)
})

test('native Codex 0.162.1 padded viewport recognises and protects its current intact composer', () => {
  const facts = classifyPaneForRedrive({ lines: recorded.split('\n'), styledLines: null }, prompt, { strictPrompt: true })
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
  const runner: TmuxRunner = () => ({ status: 0, stdout: recorded, stderr: '' })
  assert.equal(inspectPaneInput('%recorded', runner, { tuiOnly: true }).status, 'user_input')
})

test('native padded viewport gets exactly one verified Enter-only recovery', () => {
  let submits = 0
  const runner: TmuxRunner = args => {
    if (args[0] === 'send-keys') submits++
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
      ? submits ? recorded.replace(`› ${prompt}`, `› ${prompt}\n\n• Working (1s • esc to interrupt)\n\n› `) : recorded : '' }
  }
  const result = sendTextToTargetWithEnterVerification('%recorded', prompt, runner, { family: 'codex', settleMs: 0, submitOnly: true })
  assert.equal(result.status, 'delivered')
  assert.equal(submits, 1)
})

test('padded viewport never hides an operator edit, paragraph, or truncated runtime prompt', () => {
  for (const text of [`${prompt} wait`, `${prompt}\n\n  operator paragraph`, prompt.slice(0, 50)]) {
    const capture = recorded.replace(prompt, text)
    const facts = classifyPaneForRedrive({ lines: capture.split('\n'), styledLines: null }, prompt, { strictPrompt: true })
    assert.equal(facts.readable && facts.userInput, true)
    assert.notEqual(facts.readable && facts.composer, 'exact_prompt')
  }
})

// The short wire is an opaque lookup signal, not a self-contained checkpoint.
// Keep all original full-directive assertions above; protocol lookup/ACK meaning
// is exercised by context-directive-protocol.test.ts with actual owned storage.
test('padded Codex composer requires whole ownership for an opaque lifecycle selector', () => {
  const signal = 'codorq-clear: @a1b2c3d4'
  const capture = (input: string) => ({ lines: ['Worked for 1m', '', `›   ${input}   `, '', '  GPT-6.1-Sol · Context 85% used', '  ? for shortcuts'], styledLines: null })
  const exact = classifyPaneForRedrive(capture(signal), signal, { strictPrompt: true })
  assert.equal(exact.readable && exact.composer, 'exact_prompt')
  const edited = classifyPaneForRedrive(capture(`${signal} edited`), signal, { strictPrompt: true })
  assert.notEqual(edited.readable && edited.composer, 'exact_prompt')
  const transcript = { lines: [`assistant quoted ${signal}`, 'Worked for 1m', '', '› Ask Codex to do anything', '', '  GPT-6.1-Sol · Context 85% used'], styledLines: null }
  const quoted = classifyPaneForRedrive(transcript, signal, { strictPrompt: true })
  assert.notEqual(quoted.readable && quoted.composer, 'exact_prompt')
  assert.ok(Buffer.byteLength(signal, 'utf8') <= 28)
  assert.doesNotMatch(signal, /contextLifecycleCycleId|capture_checkpoint/, 'selector cannot be decoded by guessing missing checkpoint fields')
})
