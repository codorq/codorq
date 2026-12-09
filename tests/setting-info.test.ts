import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { SettingInfo } from '../web/src/settings/SettingInfo.js'
import { LEAD_WAKE_BACKOFF_MAX_MULTIPLIER, LEAD_WAKE_FLOOR_SEC, TIMING_HELP, WORKER_WAKE_FLOOR_SEC, wakeIntervalHelp, type SettingHelp } from '../web/src/settings/timingHelp.js'
import { CONTEXT_POLICY_FIELDS, ContextPolicyForm, draftFromPolicy, type ContextPolicyValues, type ContextPolicyView } from '../web/src/admin/ContextPolicyPanel.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS, MAX_AGENT_HEARTBEAT_TTL_MS, MIN_AGENT_HEARTBEAT_TTL_MS } from '../src/config.js'
import { LEAD_RECOVERY_INTERVAL_MIN_DEFAULT, LEAD_RECOVERY_INTERVAL_MIN_MAX, LEAD_RECOVERY_INTERVAL_MIN_MIN } from '../src/core/workspaces.js'
import { CONTEXT_POLICY_MAX_COOLDOWN_MINUTES, DEFAULT_CONTEXT_POLICY } from '../src/core/context-policy.js'

// Task 1fc39d92: info dialogs for the timing settings the operator UI exposes.

async function mount(element: React.ReactElement) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    React: (globalThis as { React?: unknown }).React,
    window: globalThis.window,
    document: globalThis.document,
    actEnvironment: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  }
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = dom.window.document.getElementById('root')!
  let root!: Root
  await act(async () => {
    root = createRoot(container)
    root.render(element)
  })
  const press = async (target: Element, key: string, shiftKey = false) => {
    const event = new dom.window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    await act(async () => {
      target.dispatchEvent(event)
    })
    return event.defaultPrevented
  }
  const click = async (target: Element) => {
    await act(async () => {
      (target as HTMLElement).click()
    })
  }
  return {
    document: dom.window.document,
    press,
    click,
    cleanup: async () => {
      await act(async () => root.unmount())
      dom.window.close()
      Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: saved.React })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: saved.window })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: saved.document })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = saved.actEnvironment
    }
  }
}

test('the info button opens an accessible dialog that keeps and returns focus', async () => {
  const ui = await mount(React.createElement(SettingInfo, { help: TIMING_HELP.leadWakeIntervalSec }))
  try {
    const button = ui.document.querySelector('button.setting-info-button')!
    assert.equal(button.getAttribute('aria-label'), 'About Lead idle-supervision period')
    assert.equal(button.getAttribute('aria-haspopup'), 'dialog')
    assert.equal(ui.document.querySelector('[role="dialog"]'), null)

    await ui.click(button)
    const dialog = ui.document.querySelector('[role="dialog"]')!
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    const title = ui.document.getElementById(dialog.getAttribute('aria-labelledby')!)
    assert.equal(title?.textContent, 'Lead idle-supervision period')
    const close = Array.from(dialog.querySelectorAll('button')).find((element) => element.textContent === 'Close')!
    assert.equal(ui.document.activeElement, close, 'focus moves into the dialog')
    for (const label of ['Unit', 'Default', 'Allowed values', 'Shorter or lower', 'Longer or higher', 'Turning it off', 'When it applies']) {
      assert.match(dialog.textContent || '', new RegExp(label), label)
    }

    // jsdom never moves focus on Tab itself, so the trap is proven by the dialog claiming the key.
    assert.equal(await ui.press(close, 'Tab'), true, 'Tab from the last control is held inside the dialog')
    assert.equal(ui.document.activeElement, close)
    assert.equal(await ui.press(close, 'Tab', true), true, 'Shift+Tab from the first control is held inside the dialog')
    assert.equal(ui.document.activeElement, close)

    await ui.press(close, 'Escape')
    assert.equal(ui.document.querySelector('[role="dialog"]'), null, 'Escape closes')
    assert.equal(ui.document.activeElement, button, 'focus returns to the info button')

    await ui.click(button)
    await ui.click(Array.from(ui.document.querySelectorAll('[role="dialog"] button')).find((element) => element.textContent === 'Close')!)
    assert.equal(ui.document.querySelector('[role="dialog"]'), null, 'Close closes')
    assert.equal(ui.document.activeElement, button)

    await ui.click(button)
    await ui.click(ui.document.querySelector('.modal-backdrop')!)
    assert.equal(ui.document.querySelector('[role="dialog"]'), null, 'a click outside closes')
    assert.equal(ui.document.activeElement, button)
  } finally {
    await ui.cleanup()
  }
})

test('on/off settings omit the duration rows instead of showing filler', async () => {
  const ui = await mount(React.createElement(SettingInfo, { help: TIMING_HELP.routineWorkerWakeEnabled }))
  try {
    await ui.click(ui.document.querySelector('button.setting-info-button')!)
    const text = ui.document.querySelector('[role="dialog"]')!.textContent || ''
    assert.doesNotMatch(text, /Shorter or lower|Longer or higher/)
    assert.match(text, /Turning it off/)
  } finally {
    await ui.cleanup()
  }
})

test('help states the same bounds and defaults the runtime validates', () => {
  // Built-in production floors live in the runtime config; read them from its source so a change there fails here.
  const config = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8')
  const floors = [...config.matchAll(/\?\? \(nodeEnv === 'test' \? 0 : (\d+)_000\)/g)].map((match) => Number(match[1]))
  assert.deepEqual(floors, [LEAD_WAKE_FLOOR_SEC, WORKER_WAKE_FLOOR_SEC])
  assert.match(config, new RegExp(`'CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER'[^\\n]*\\n\\s*\\?\\? ${LEAD_WAKE_BACKOFF_MAX_MULTIPLIER}\\n`))
  assert.equal(TIMING_HELP.leadWakeIntervalSec.min, 120)
  assert.equal(TIMING_HELP.workerWakeIntervalSec.min, 240)

  assert.equal(TIMING_HELP.leadRecoveryIntervalMin.min, LEAD_RECOVERY_INTERVAL_MIN_MIN)
  assert.equal(TIMING_HELP.leadRecoveryIntervalMin.max, LEAD_RECOVERY_INTERVAL_MIN_MAX)
  assert.equal(TIMING_HELP.leadRecoveryIntervalMin.defaultValue, LEAD_RECOVERY_INTERVAL_MIN_DEFAULT)

  assert.equal(TIMING_HELP.agentHeartbeatTtlMinutes.min, MIN_AGENT_HEARTBEAT_TTL_MS / 60_000)
  assert.equal(TIMING_HELP.agentHeartbeatTtlMinutes.max, MAX_AGENT_HEARTBEAT_TTL_MS / 60_000)
  assert.equal(TIMING_HELP.agentHeartbeatTtlMinutes.defaultValue, DEFAULT_AGENT_HEARTBEAT_TTL_MS / 60_000)

  for (const field of CONTEXT_POLICY_FIELDS) {
    const help = TIMING_HELP[field.key]
    assert.equal(help.max, field.max, `${field.key} max matches the form`)
    assert.equal(help.min, 0, `${field.key} min`)
    assert.equal(help.defaultValue, DEFAULT_CONTEXT_POLICY[field.key], `${field.key} default`)
  }
  assert.equal(TIMING_HELP.cooldownMinutes.max, CONTEXT_POLICY_MAX_COOLDOWN_MINUTES)

  for (const [key, help] of Object.entries(TIMING_HELP) as Array<[string, SettingHelp]>) {
    for (const bound of [help.min, help.max].filter((value): value is number => typeof value === 'number')) {
      assert.match(help.range, new RegExp(`\\b${bound}\\b`), `${key} range text names ${bound}`)
    }
  }
})

test('every exposed timing setting renders its info button', () => {
  const defaults: ContextPolicyValues = { mode: 'advisory', hardWallRecovery: true, softPct: 60, leadSoftPct: 60, hardPct: 90, cooldownMinutes: 20, boundaryClearPct: 45, waitingCompactPct: 80 }
  const view: ContextPolicyView = {
    workspaceId: 'ws-demo',
    policy: { ...defaults, families: {} },
    defaults,
    effective: { claude: defaults, codex: defaults, antigravity: defaults, opencode: defaults },
    commandCapabilities: {
      claude: { compact: true, clear: true },
      codex: { compact: false, clear: false },
      antigravity: { compact: false, clear: false },
      opencode: { compact: false, clear: false }
    },
    source: 'default',
    configuredKeys: [],
    applyMode: 'next-idle-tick'
  }
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React })
  const html = renderToStaticMarkup(React.createElement(ContextPolicyForm, {
    view, draft: draftFromPolicy(view.policy), errors: {}, busy: false, onChange: () => {}, onSave: () => {}, onReset: () => {}
  }))
  for (const field of CONTEXT_POLICY_FIELDS) {
    assert.match(html, new RegExp(`aria-label="About ${TIMING_HELP[field.key].title}"`), field.key)
  }

  // The Workspaces and Admin tabs need a live API to render, so check their wiring at the source.
  const workspaces = readFileSync(new URL('../web/src/WorkspacesTab.tsx', import.meta.url), 'utf8')
  for (const key of ['routineLeadWakeEnabled', 'routineWorkerWakeEnabled', 'leadRecoveryIntervalMin']) {
    assert.match(workspaces, new RegExp(`<SettingInfo help=\\{TIMING_HELP\\.${key}\\} />`), key)
  }
  // The two wake intervals describe the installation's configured floors, not the built-in ones.
  assert.match(workspaces, /const wakeHelp = useMemo\(\(\) => wakeIntervalHelp\(wakeFloors\), \[wakeFloors\]\)/)
  for (const key of ['leadWakeIntervalSec', 'workerWakeIntervalSec']) {
    assert.match(workspaces, new RegExp(`<SettingInfo help=\\{wakeHelp\\.${key}\\} />`), key)
  }
  assert.doesNotMatch(workspaces, /TIMING_HELP\.(lead|worker)WakeIntervalSec/)
  assert.doesNotMatch(workspaces, /min="(120|240)"|Math\.max\((120|240),/, 'floors come from the help module')
  const admin = readFileSync(new URL('../web/src/AdminTab.tsx', import.meta.url), 'utf8')
  assert.match(admin, /<SettingInfo help=\{TIMING_HELP\.agentHeartbeatTtlMinutes\} \/>/)
  assert.match(admin, /<label htmlFor="agent-heartbeat-ttl-minutes">/)
})

test('wake interval help states the configured installation floors and supervision watchdog', () => {
  const help = wakeIntervalHelp({ leadSec: 180, workerSec: 300, leadBackoffMaxMultiplier: 12 })
  assert.equal(help.leadWakeIntervalSec.min, 180)
  assert.equal(help.leadWakeIntervalSec.defaultValue, 180)
  assert.match(help.leadWakeIntervalSec.range, /^180 seconds or more\. Lower values are raised to 180\./)
  assert.match(help.leadWakeIntervalSec.range, /After two quiet periods, a forced check bypasses no-op backoff/)
  assert.match(help.leadWakeIntervalSec.range, /No check resubmits attention the lead has already acknowledged\./)
  assert.equal(help.workerWakeIntervalSec.min, 300)
  assert.match(help.workerWakeIntervalSec.range, /^300 seconds or more\. Lower values are raised to 300\./)
  for (const entry of [help.leadWakeIntervalSec, help.workerWakeIntervalSec]) {
    assert.doesNotMatch(entry.range, /\b(120|240|30)\b/, 'no built-in floor or cap leaks into configured help')
  }
})
