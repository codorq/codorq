import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseCheckInRoleRequest, resolveOnboardingRoles } from '../src/agents/onboarding.js'

const repoRoot = new URL('..', import.meta.url).pathname

// Task 0e4b4de3, live reproduction 2026-09-16: an operator started a new session with
// `c - kot reviewer`. The first registration persisted roles=[dev] and the agent had to mutate
// itself to reviewer afterwards. In the window between the two writes the roster says the agent is
// an implementer, so role-routed work can reach an agent whose role was meant to exclude it.
//
// resolveOnboardingRoles already honoured an explicit role; nothing between the typed words and
// agent_register ever produced one. These cover that boundary.

test('the reproduction: "c - kot reviewer" registers reviewer, not the dev default', () => {
  const parsed = parseCheckInRoleRequest('c - kot reviewer')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['reviewer'])

  // End to end: what the parser produces must survive role resolution unsupplemented.
  assert.deepEqual(
    resolveOnboardingRoles({ requestedRoles: parsed.roles, model: 'claude-fable-5-1' }),
    { roles: ['reviewer'], roleSource: 'explicit' },
    'an explicit role must never be supplemented with the generic dev default'
  )
})

test('an explicit role outranks a launch roster and a helper-model default', () => {
  const parsed = parseCheckInRoleRequest('c as qa')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(
    resolveOnboardingRoles({
      requestedRoles: parsed.roles,
      launchRosterRoles: ['dev'],
      model: 'claude-haiku-4-5'
    }),
    { roles: ['qa'], roleSource: 'explicit' }
  )
})

test('the phrasings an operator actually types all resolve to the same role', () => {
  for (const text of ['c reviewer', 'c as reviewer', 'c - kot reviewer', 'c — kot reviewer', 'c, role: reviewer']) {
    const parsed = parseCheckInRoleRequest(text)
    assert.equal(parsed.ok, true, `${text} must parse`)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.roles, ['reviewer'], `${text} must resolve to reviewer`)
  }
})

test('several named roles are all registered, in the order given', () => {
  const parsed = parseCheckInRoleRequest('c - kot docs_dev, maintenance_dev na tem codorq ws')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['docs_dev', 'maintenance_dev'])
})

test('plain c names no role, so the documented default still applies', () => {
  for (const text of ['c', '', '   ']) {
    const parsed = parseCheckInRoleRequest(text)
    assert.equal(parsed.ok, true)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.roles, [], `"${text}" must not invent a role`)
  }
  // The default is reached only because nothing was requested.
  const plain = parseCheckInRoleRequest('c')
  assert.equal(plain.ok, true)
  assert.deepEqual(
    resolveOnboardingRoles({ requestedRoles: plain.ok ? plain.roles : undefined, model: 'gpt-5.5' }),
    { roles: ['dev'], roleSource: 'general_default', modelClass: 'general' }
  )
})

test('prose that names no role does not become a role request', () => {
  const parsed = parseCheckInRoleRequest('c and then look at the build')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, [], 'ordinary words must not be read as a role request')
})

test('ordinary prose containing "as" is not a role request (finding 2831400f)', () => {
  // `as` is an English word before it is a marker. Scanning the whole line for leftover tokens made
  // `c as soon as the build finishes` exit 1 complaining that "soon, the, build, finishes" are not
  // roles. Only the word directly after a marker is read as the intended role.
  for (const text of [
    'c as soon as the build finishes',
    'c as discussed, pick up where you left off',
    'c and carry on as before'
  ]) {
    const parsed = parseCheckInRoleRequest(text)
    assert.equal(parsed.ok, true, `${text} must not hard-fail`)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.roles, [], `${text} must not be read as a role request`)
  }
})

test('a role named after the marker still wins inside a longer sentence', () => {
  const parsed = parseCheckInRoleRequest('c as reviewer, and check the build as soon as you can')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['reviewer'])
})

test('a role request naming nothing valid fails loudly instead of defaulting', () => {
  const parsed = parseCheckInRoleRequest('c as auditor')
  assert.equal(parsed.ok, false, 'defaulting here is the defect this task exists for')
  if (parsed.ok) return
  assert.deepEqual(parsed.unknown, ['auditor'])
  assert.match(parsed.message, /not Codorq roles/)
  assert.match(parsed.message, /reviewer/, 'the correction must name the valid roles')
})

test('a partly valid request keeps the valid roles rather than stalling', () => {
  const parsed = parseCheckInRoleRequest('c as reviewer and auditor')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['reviewer'])
})

test('a typed lead request is honoured exactly like --roles lead, and no more', () => {
  const parsed = parseCheckInRoleRequest('c as lead')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['lead'])
  // Stated plainly rather than implied: an operator typing the word does grant the role, which is
  // the same authority `--roles lead` already carried. What this must NOT do is reach lead through
  // any other path, so an inherited roster or a model default still cannot produce it.
  assert.deepEqual(
    resolveOnboardingRoles({ requestedRoles: parsed.roles, model: 'gpt-5.5' }),
    { roles: ['lead'], roleSource: 'explicit' }
  )
  assert.deepEqual(
    resolveOnboardingRoles({ reclaimedRoles: ['lead', 'dev'], model: 'gpt-5.5' }),
    { roles: ['dev'], roleSource: 'reclaimed' },
    'lead must still be stripped from a role set that was not typed by the operator'
  )
})

// Finding 3c2b5e56. Recognising a role name anywhere in the line is right for text already known to
// be a check-in, and wrong for an arbitrary prompt. A caller handling prompts must ask for the gate.
test('requireCheckInPrefix refuses ordinary work instructions that happen to name a role', () => {
  for (const prompt of [
    'make the dev server start',
    'run qa on this branch please',
    'review the docs_dev handoff',
    'fix the reviewer comments on PR 12',
    'can you check the reviewer feedback'
  ]) {
    const parsed = parseCheckInRoleRequest(prompt, { requireCheckInPrefix: true })
    assert.equal(parsed.ok, true)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.roles, [], `"${prompt}" is not a check-in`)
  }
})

test('requireCheckInPrefix still accepts every real check-in shape', () => {
  const cases: Array<[string, string[]]> = [
    ['c', []],
    ['c reviewer', ['reviewer']],
    ['c as reviewer', ['reviewer']],
    ['c - kot reviewer', ['reviewer']],
    ['C — kot reviewer', ['reviewer']],
    ['c, role: qa', ['qa']],
    ['c - kot docs_dev, maintenance_dev na tem codorq ws', ['docs_dev', 'maintenance_dev']]
  ]
  for (const [prompt, expected] of cases) {
    const parsed = parseCheckInRoleRequest(prompt, { requireCheckInPrefix: true })
    assert.equal(parsed.ok, true, `${prompt} must parse`)
    if (!parsed.ok) continue
    assert.deepEqual(parsed.roles, expected, `${prompt}`)
  }
})

test('without the gate the parser is unchanged, so the CLI c path keeps working', () => {
  // The CLI passes only the words AFTER the `c`, so it must not require the prefix.
  const parsed = parseCheckInRoleRequest('as reviewer')
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.roles, ['reviewer'])
})

test('the contract tells a fresh agent to register the named role, not correct it afterwards', () => {
  const skill = readFileSync(join(repoRoot, 'templates/skills/codorq/SKILL.md'), 'utf8')
  const guidelines = readFileSync(join(repoRoot, 'docs/agents/AGENT_GUIDELINES.md'), 'utf8')

  assert.match(skill, /register with exactly that role set/i, 'the no-identity case')
  assert.match(
    skill,
    /apply the full named set with `agent_update` in the\s+same turn/i,
    'the hook-bound case must have a legal move, not only a prohibition'
  )
  assert.match(
    skill,
    /Do not `agent_register` a second time/i,
    'and it must still forbid the duplicate-minting move'
  )
  assert.match(
    guidelines,
    /named roles belong in that first `agent_register` call/i,
    'the new-agent case must be documented, not only the already-bound one'
  )
})

// Live task 03dbae4c: a dispatch mentions QA, but never requests a new role.
test('check-in prose never scans later words for roles', () => {
  for (const text of [
    'c — lead: ... went to delta for source QA ...',
    'c — lead: went to delta for source QA and dev review',
    'c and review the QA handoff with the dev lead',
    'c dev server needs attention from qa',
    'c continue as reviewer',
    'c and then roles: qa',
    'c\nqa'
  ]) {
    assert.deepEqual(parseCheckInRoleRequest(text, { requireCheckInPrefix: true }),
      { ok: true, roles: [] }, text)
  }
})

test('only the initial explicit declaration applies roles', () => {
  const cases: Array<[string, string[]]> = [
    ['c qa', ['qa']],
    ['c roles: qa,dev', ['qa', 'dev']],
    ['c --roles reviewer,qa', ['reviewer', 'qa']],
    ['c - dev,backend_dev', ['dev', 'backend_dev']],
    ['CODORQ_AGENT_ROLES=qa,dev', ['qa', 'dev']],
    ['c CODORQ_AGENT_ROLES="qa,dev"', ['qa', 'dev']],
    ['c as reviewer, and ask qa to check the dev build', ['reviewer']],
    ['c roles: dev; QA reviews later', ['dev']]
  ]
  for (const [text, roles] of cases) {
    assert.deepEqual(parseCheckInRoleRequest(text, { requireCheckInPrefix: true }),
      { ok: true, roles }, text)
  }
})

test('runtime check-ins never apply even an embedded explicit role', () => {
  for (const text of [
    'codorq-wake: automated runtime check-in — c qa',
    'codorq-wake: directed runtime prompt (not operator-typed) — c roles: qa,dev',
    'codorq-wake: lead\nc qa',
    'wake:auto c as reviewer'
  ]) {
    assert.deepEqual(parseCheckInRoleRequest(text), { ok: true, roles: [] }, text)
  }
})


test('marked declarations stop before instruction clauses starting with a role (dd57112d)', () => {
  for (const text of [
    'c as reviewer, and qa should inspect the build',
    'c as reviewer, and dev should fix the build',
    'c as reviewer, and lead should route the work',
    'c as reviewer, qa should inspect the build',
    'c as reviewer and qa should inspect the build',
    'c as reviewer, qa and dev should inspect the build',
    'c roles: reviewer, and qa should inspect the build',
    'c roles: reviewer,qa; dev should fix the build'
  ]) {
    const expected = text.includes('reviewer,qa;') ? ['reviewer', 'qa'] : ['reviewer']
    assert.deepEqual(parseCheckInRoleRequest(text, { requireCheckInPrefix: true }),
      { ok: true, roles: expected }, text)
  }
  for (const text of ['c roles: qa and dev', 'c roles: qa,dev', 'c as qa and dev']) {
    assert.deepEqual(parseCheckInRoleRequest(text), { ok: true, roles: ['qa', 'dev'] }, text)
  }
})

test('pure slash-separated declarations preserve explicit roles (e0510315)', () => {
  const cases: Array<[string, string[]]> = [
    ['c - dev/reviewer', ['dev', 'reviewer']],
    ['c - dev/reviewer/QA', ['dev', 'reviewer', 'qa']],
    ['c qa/reviewer', ['qa', 'reviewer']],
    ['c roles: qa/dev', ['qa', 'dev']],
    ['c roles: qa / dev', ['qa', 'dev']],
    ['c as qa/dev,reviewer', ['qa', 'dev', 'reviewer']],
    ['c roles: qa/dev and reviewer', ['qa', 'dev', 'reviewer']],
    ['c roles: qa/dev/qa', ['qa', 'dev']],
    ['CODORQ_AGENT_ROLES="qa/dev"', ['qa', 'dev']]
  ]
  for (const [text, roles] of cases) {
    const parsed = parseCheckInRoleRequest(text, { requireCheckInPrefix: true })
    assert.deepEqual(parsed, { ok: true, roles }, text)
    if (!parsed.ok) continue
    assert.deepEqual(resolveOnboardingRoles({ requestedRoles: parsed.roles, model: 'claude-haiku-4-5' }),
      { roles, roleSource: 'explicit' }, text)
  }
})

test('slash separators never consume role-led prose or runtime instructions (e0510315)', () => {
  const cases: Array<[string, string[]]> = [
    ['c dev/reviewer should inspect the qa build', []],
    ['c and ask qa/dev to inspect', []],
    ['c roles: reviewer/qa should inspect the dev build', ['reviewer']],
    ['c as reviewer, and qa/dev should inspect the build', ['reviewer']],
    ['c roles: reviewer/qa; dev/lead should route the work', ['reviewer', 'qa']],
    ['c roles: reviewer/qa, and dev/lead should route the work', ['reviewer', 'qa']],
    ['codorq-wake: directed runtime prompt (not operator-typed) — c roles: qa/dev', []],
    ['wake:auto c - dev/reviewer', []]
  ]
  for (const [text, roles] of cases) {
    assert.deepEqual(parseCheckInRoleRequest(text, { requireCheckInPrefix: true }),
      { ok: true, roles }, text)
  }
})
