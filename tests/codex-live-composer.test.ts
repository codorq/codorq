import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classifyPaneForRedrive, sendTextToTargetWithEnterVerification, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
const fixture = (name: string) => readFileSync(new URL(`./fixtures/codex-delivery-0.160.0/${name}`, import.meta.url), 'utf8')
test('recorded installed Codex lifecycle composer is recognised intact', () => {
  const facts = classifyPaneForRedrive({ lines: fixture('lifecycle-pane.txt').split('\n'), styledLines: null }, fixture('lifecycle-prompt.txt'))
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
})

for (const edit of ['\n  wait, do not submit yet', '\n\n  operator paragraph']) {
  test(`recorded wrapped composer rejects appended operator text ${JSON.stringify(edit)}`, () => {
    const capture = fixture('lifecycle-pane.txt').replace('\n  GPT-', `${edit}\n  GPT-`)
    const facts = classifyPaneForRedrive({ lines: capture.split('\n'), styledLines: null }, fixture('lifecycle-prompt.txt'))
    assert.notEqual(facts.readable && facts.composer, 'exact_prompt')
  })
}

test('recorded lifecycle capture permits exactly one verified submission', () => {
  let enters = 0
  const runner: TmuxRunner = args => {
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) enters++
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
      ? enters ? '• Working (1s • esc to interrupt)\n\n› \n\n  GPT-6.1-Sol default · /private/tmp/…\n' : fixture('lifecycle-pane.txt') : '' }
  }
  sendTextToTargetWithEnterVerification('%recorded-fixture', fixture('lifecycle-prompt.txt'), runner, { family: 'codex', settleMs: 0, delayedRetryMs: 0 })
  assert.equal(enters, 1)
})
