import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const adminTab = readFileSync(join(repoRoot, 'web/src/AdminTab.tsx'), 'utf-8')

test('the Jira sync toggle is a labelled, keyboard-accessible checkbox', () => {
  assert.match(adminTab, /id="jira-in-progress-sync"/, 'the control carries a stable id')
  assert.match(adminTab, /htmlFor="jira-in-progress-sync"/, 'and a label bound to it, so it is reachable and announced')
  assert.match(adminTab, /type="checkbox"[\s\S]{0,200}id="jira-in-progress-sync"|id="jira-in-progress-sync"[\s\S]{0,200}type="checkbox"/,
    'a native checkbox is used rather than a click-only element')
})

test('the toggle reflects server state and saves through the admin config endpoint', () => {
  assert.match(adminTab, /checked=\{runtimeConfig\.jiraInProgressSync\.enabled\}/,
    'the rendered state comes from the server config, not from local component state')
  assert.match(adminTab, /saveJiraInProgressSync/, 'changing it triggers a save')
  assert.match(adminTab, /body: \{ jiraInProgressSyncEnabled: enabled \}/, 'the save posts the documented field')
  assert.match(adminTab, /disabled=\{configBusy\}/, 'the control is disabled while a save is in flight')
  assert.match(adminTab, /setConfigMessage\(data\.config\.message[\s\S]{0,60}\)/, 'and save feedback is surfaced to the operator')
})

test('the help text states the Jira access requirement and the default-off boundary', () => {
  const helpText = adminTab.slice(adminTab.indexOf('jira-in-progress-sync'))
  assert.match(helpText, /Off by default/, 'the copy states the default')
  assert.match(helpText, /agent has its own Jira access/, 'and that it only works when the agent has Jira access')
  assert.match(helpText, /stores no Jira credentials/, 'and that Codorq holds no credentials')
  assert.match(helpText, /never blocks or rolls\s*\n?\s*back the Codorq transition/, 'and that a Jira outage is not destructive')
})

test('the Admin config surface offers no Jira secret or token field', () => {
  // The feature must never grow a credential input: agents bring their own Jira access.
  for (const forbidden of [/jiraToken/i, /jiraPassword/i, /jiraApiKey/i, /type="password"/]) {
    assert.equal(forbidden.test(adminTab), false, `AdminTab must not contain ${forbidden}`)
  }
})
