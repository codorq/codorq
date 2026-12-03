import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-ignore Hook helpers are JavaScript consumed by installed Node scripts.
import { resolveCodexProfile, resolveCodexModel, findCodexRolloutPath, canonicalizeCodexModel, readCodexFooterProfile } from '../scripts/lib/codex-model.mjs'

test('GPT-6.1 Terra labels share one model key with effort separate, without touching 5.6 Terra or unknown ids', () => {
  for (const label of ['gpt-6.1-terra', 'GPT-6.1-Terra', 'GPT-6.1 Terra']) {
    assert.equal(canonicalizeCodexModel(label), 'gpt-6.1-terra', label)
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.deepEqual(resolveCodexProfile({ payloadModel: `GPT-6.1 Terra ${effort}`, codexHome: '/nonexistent' }), { model: 'gpt-6.1-terra', effortLevel: effort })
    assert.deepEqual(resolveCodexProfile({ payloadModel: `GPT-6.1-Terra (${effort})`, codexHome: '/nonexistent' }), { model: 'gpt-6.1-terra', effortLevel: effort })
  }
  assert.deepEqual(resolveCodexProfile({ payloadModel: 'gpt-6.1-terra', payloadEffort: 'ultra', codexHome: '/nonexistent' }), { model: 'gpt-6.1-terra', effortLevel: 'ultra' })
  for (const other of ['gpt-5.6-terra', 'gpt-6-terra', 'gpt-6.1-terra-preview', 'unknown-gpt-6.1-terra', 'gpt-6.1-terrace']) {
    assert.equal(canonicalizeCodexModel(other), other, other)
  }

  for (const footer of ['GPT-6.1 Terra ultra · Context 12% used', 'GPT-6.1-Terra ultra · Context 12% used · weekly 80% left']) {
    assert.deepEqual(readCodexFooterProfile(`Worked for 1m\n\n› \n\n  ${footer}\n`), { model: 'gpt-6.1-terra', effortLevel: 'ultra' }, footer)
  }
  assert.deepEqual(readCodexFooterProfile('  gpt-5.6-terra high · Context 5% used\n'), { model: 'gpt-5.6-terra', effortLevel: 'high' })
  assert.equal(readCodexFooterProfile('  GPT-6.1 Terrace high · Context 5% used\n'), null)
})

test('Codex profile separates displayed model suffix effort and preserves fallback priority', () => {
  for (const suffix of ['medium', '(medium)', '[medium]', '-medium', '/medium', ': medium']) {
    assert.deepEqual(resolveCodexProfile({ payloadModel: `GPT-6.1-Sol ${suffix}`, codexHome: '/nonexistent' }), { model: 'gpt-6.1-sol', effortLevel: 'medium' })
  }
  assert.deepEqual(resolveCodexProfile({ payloadModel: 'GPT-5.6-Sol high', payloadEffort: 'low' }), { model: 'gpt-5.6-sol', effortLevel: 'low' })
  assert.deepEqual(resolveCodexProfile({ envModel: 'GPT-6-Sol (high)' }), { model: 'gpt-6-sol', effortLevel: 'high' })
  assert.deepEqual(resolveCodexProfile({ payloadModel: 'custom-medium' }), { model: 'custom-medium', effortLevel: null })
  assert.equal(resolveCodexProfile({ payloadModel: 'GPT-6.1-Sol high', payloadEffort: 'invalid' }).effortLevel, null)
})

test('GPT-6.2 Sol and Astra resolve from a picker label or footer without matching variants', () => {
  for (const [label, model] of [['GPT-6.2-Sol', 'gpt-6.2-sol'], ['GPT-6.2-Astra', 'gpt-6.2-astra']]) {
    assert.deepEqual(resolveCodexProfile({ payloadModel: `${label} (xhigh)` }), { model, effortLevel: 'xhigh' })
    assert.deepEqual(readCodexFooterProfile(`  ${label} ultra · Context 8% used\n`), { model, effortLevel: 'ultra' })
    assert.equal(canonicalizeCodexModel(`${label}-preview`), `${label}-preview`)
  }
})

test('a native shortcut row can follow the current Codex model footer', () => {
  const footer = '  GPT-6.2-Sol high · Context 45% used · weekly 92% left'
  const help = '? for shortcuts                           ⚠ 5 warnings · f2 to view'
  const nativeHint = '\x1b[1m›\x1b[0m\x1b[48;2;62;65;82m \x1b[2mAsk Codex to do anything\x1b[0m\x1b[48;2;62;65;82m'
  for (const shortcutRow of [help, '? for shortcuts']) {
    for (const composer of ['› ', nativeHint]) {
      assert.deepEqual(readCodexFooterProfile(`${composer}\n\n${footer}\n  ${shortcutRow}\n\x1b[0m\n`), {
        model: 'gpt-6.2-sol',
        effortLevel: 'high'
      })
    }
  }
  for (const capture of [
    help,
    `historical output\n${footer}\n${help}`,
    `› unsent operator draft\n\n${footer}\n${help}`,
    `› Ask Codex to do anything\n\n${footer}\n${help}`,
    `› \x1b[38;2;62;65;82mAsk Codex to do anything\n\n${footer}\n${help}`,
    `› \x1b[2mAsk Codex\x1b[22m to do anything\n\n${footer}\n${help}`,
    `› first line of draft\n  second line of draft\n\n${footer}\n${help}`,
    `› Ask Codex to do anything\n\n${footer}\n\n${help}`,
    `${footer}\n› ? for shortcuts`,
    `${footer}\n? for shortcuts and extra input`,
    `${footer}\nassistant conversation after old footer\n${help}`,
    `${footer}\n${footer}\n${help}`,
    `${footer}\n${help}\n${help}`
  ]) {
    assert.equal(readCodexFooterProfile(capture), null, capture)
  }
})

test('latest rollout supplies model and effort atomically without mixing fallback or prior turn effort', () => {
  const home = mkdtempSync(join(tmpdir(), 'codorq-model-'))
  try {
    const dir = join(home, 'sessions', '2026', '09', '30')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-test-profile-session.jsonl')
    const old = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.6-sol', effort: 'high' } })
    writeFileSync(file, `${old}\n${JSON.stringify({ type: 'turn_context', payload: { model: 'GPT-6.1-Sol medium', effort: 'low' } })}\n`)
    const args = { sessionId: 'profile-session', codexHome: home, payloadModel: 'gpt-6-sol', payloadEffort: 'max' }
    assert.equal(findCodexRolloutPath(args.sessionId, home), file, 'context notify and model profile must resolve the same thread rollout')
    assert.equal(findCodexRolloutPath('another-session', home), null)
    assert.equal(findCodexRolloutPath('../profile-session', home), null)
    assert.deepEqual(resolveCodexProfile(args), { model: 'gpt-6.1-sol', effortLevel: 'low' })
    assert.equal(resolveCodexModel(args), 'gpt-6.1-sol')
    writeFileSync(file, `${old}\n${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } })}\n`)
    assert.deepEqual(resolveCodexProfile(args), { model: 'gpt-6.1-sol', effortLevel: null })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
