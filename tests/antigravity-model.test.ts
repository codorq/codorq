import test from 'node:test'
import assert from 'node:assert/strict'
// @ts-ignore Hook helpers are JavaScript consumed by installed Node scripts.
import { resolveAntigravityProfile, canonicalizeAntigravityModel } from '../scripts/lib/antigravity-model.mjs'

test('Antigravity picker labels and CLI ids resolve to the same capability keys with explicit effort', () => {
  for (const [id, label, canonical, efforts] of [
    ['gemini-4-neon', 'Gemini 4 Neon', 'gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-carbon', 'Gemini 4 Carbon', 'gemini-4-carbon', ['low', 'medium', 'high']],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash', 'Gemini 3.8 Flash (Medium)', ['low', 'medium', 'high']],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'claude-opus-5-5', ['low', 'medium', 'high', 'max']],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 'claude-sonnet-5-5', ['low', 'medium', 'high', 'max']],
    ['gpt-oss-120b', 'GPT-OSS 120B', 'GPT-OSS 120B (Medium)', ['medium']]
  ] as const) {
    for (const value of [id, label]) {
      assert.deepEqual(resolveAntigravityProfile(value), { model: canonical, effortLevel: null }, value)
    }
    for (const effortLevel of efforts) {
      for (const value of [`${id}-${effortLevel}`, `${label} (${effortLevel.toUpperCase()})`]) {
        assert.deepEqual(resolveAntigravityProfile(value), { model: canonical, effortLevel }, value)
      }
    }
  }
  assert.deepEqual(resolveAntigravityProfile('Gemini 4 Neon (Extra)'), { model: 'gemini-4-neon', effortLevel: 'xhigh' })
  assert.deepEqual(resolveAntigravityProfile('Gemini 4 Hydrogen (Extra High)'), { model: 'gemini-4-hydrogen', effortLevel: 'xhigh' })
  for (const [value, model] of [
    ['Orchestrator', 'orchestrator'],
    ['Orchestrator (Neon)', 'gemini-pro-orchestrator-neon'],
    ['Orchestrator (Carbon)', 'gemini-pro-orchestrator'],
    ['Orchestrator (Argon)', 'gemini-pro-orchestrator-argon'],
    ['gemini-pro-orchestrator-g1-pro', 'gemini-pro-orchestrator-argon'],
    ['Claude Opus 5.5 (Thinking)', 'claude-opus-5-5'],
    ['Claude Sonnet 5.5 (Thinking)', 'claude-sonnet-5-5']
  ]) {
    assert.deepEqual(resolveAntigravityProfile(value), { model, effortLevel: null }, value)
  }
  for (const value of ['gemini-4-carbon-xhigh', 'Gemini 4 Neon (Max)', 'gemini-4-neon-preview',
    'Orchestrator (Hydrogen)', 'gemini-pro-orchestrator-neon-high', 'claude-sonnet-5-6-max', 'gpt-oss-120b-high']) {
    assert.deepEqual(resolveAntigravityProfile(value), { model: value, effortLevel: null }, value)
  }
})

test('Gemini 4 Argon CLI ids, effort variants and picker labels name one model with effort separate', () => {
  assert.deepEqual(resolveAntigravityProfile('gemini-4-argon'), { model: 'gemini-4-argon', effortLevel: null })
  assert.deepEqual(resolveAntigravityProfile('Gemini 4 Argon'), { model: 'gemini-4-argon', effortLevel: null })
  for (const effort of ['low', 'medium', 'high']) {
    assert.deepEqual(resolveAntigravityProfile(`gemini-4-argon-${effort}`), { model: 'gemini-4-argon', effortLevel: effort })
    const label = `${effort[0].toUpperCase()}${effort.slice(1)}`
    assert.deepEqual(resolveAntigravityProfile(`Gemini 4 Argon (${label})`), { model: 'gemini-4-argon', effortLevel: effort })
  }
  assert.equal(canonicalizeAntigravityModel('  GEMINI-4-ARGON-HIGH  '), 'gemini-4-argon')
})

test('Hydrogen exact CLI and picker spellings preserve each documented effort separately', () => {
  for (const model of ['gemini-4-hydrogen', 'Gemini 4 Hydrogen']) {
    assert.deepEqual(resolveAntigravityProfile(model), { model: 'gemini-4-hydrogen', effortLevel: null })
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh']) {
    for (const reported of [`gemini-4-hydrogen-${effort}`, `Gemini 4 Hydrogen (${effort.toUpperCase()})`]) {
      assert.deepEqual(resolveAntigravityProfile(reported), { model: 'gemini-4-hydrogen', effortLevel: effort })
      assert.equal(canonicalizeAntigravityModel(reported), 'gemini-4-hydrogen')
    }
  }
  assert.deepEqual(resolveAntigravityProfile('  GEMINI-4-HYDROGEN-MEDIUM  '),
    { model: 'gemini-4-hydrogen', effortLevel: 'medium' })
})

test('other and unknown Antigravity labels pass through unchanged and gain no recognized Gemini tier', () => {
  for (const other of [
    'Gemini 3.5 Flash (High)', 'gemini-4-argon-xhigh', 'gemini-4-argon-preview',
    'gemini-4', 'gemini-4-flash', 'Gemini 4 Argon Pro', 'gemini-4-argonaut',
    'gemini-4-hydrogen-preview', 'gemini-4-hydrogen-ultra', 'gemini-4-hydrogen-high-extra',
    'gemini-4-hydrogenic', 'gemini-5-hydrogen', 'Gemini 4 Hydrogen Pro', 'Gemini 4 Hydrogen (Thinking)'
  ]) {
    assert.deepEqual(resolveAntigravityProfile(other), { model: other, effortLevel: null }, other)
  }
  assert.deepEqual(resolveAntigravityProfile('   '), { model: null, effortLevel: null })
  assert.deepEqual(resolveAntigravityProfile(undefined), { model: null, effortLevel: null })
})
