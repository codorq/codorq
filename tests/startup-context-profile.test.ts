import test from 'node:test'
import assert from 'node:assert/strict'
import {
  approxTokensFromBytes,
  buildStartupContextProfile,
  formatStartupContextProfile,
  parseCompactResumeBaselineTokens,
  parseFirstRequestBaselineTokens,
  parseInjectedStartupComponents,
  parseLoadedSkillComponents,
  parseOpeningCheckInToolCost
} from '../src/core/startup-context-profile.js'

test('owned tokens count only codorq-owned components', () => {
  const profile = buildStartupContextProfile({
    components: [
      { key: 'codorq_mcp_manifest', bytes: 40000, owner: 'codorq' },
      { key: 'codorq_skill_bodies', bytes: 40000, owner: 'codorq' },
      { key: 'claude_guidance_chain', bytes: 8000, owner: 'operator' }
    ]
  })
  assert.equal(profile.attributedTokens, 22000)
  assert.equal(profile.ownedTokens, 20000, 'operator-owned guidance must not be claimed as codorq-owned')
})

test('the remainder is reported rather than folded into the owned total', () => {
  const profile = buildStartupContextProfile({
    components: [{ key: 'codorq_mcp_manifest', bytes: 40000, owner: 'codorq' }],
    observedBaselineTokens: 66680
  })
  assert.equal(profile.ownedTokens, 10000)
  assert.equal(profile.unattributedTokens, 56680)
  assert.equal(profile.overAttributed, false)
})

test('over-attribution is surfaced instead of clamped away silently', () => {
  const profile = buildStartupContextProfile({
    components: [{ key: 'huge', bytes: 400000, owner: 'codorq' }],
    observedBaselineTokens: 10000
  })
  assert.equal(profile.overAttributed, true, 'a profile claiming more than the measured baseline must say so')
  assert.equal(profile.unattributedTokens, 0)
  assert.match(formatStartupContextProfile(profile), /approximation drifted/)
})

test('a profile without an observed baseline still attributes components', () => {
  const profile = buildStartupContextProfile({
    components: [{ key: 'codorq_mcp_manifest', bytes: 40058, owner: 'codorq' }]
  })
  assert.equal(profile.observedBaselineTokens, undefined)
  assert.equal(profile.unattributedTokens, undefined)
  assert.equal(profile.overAttributed, false)
  assert.equal(profile.ownedTokens, 10015)
})

test('approxTokensFromBytes is defensive about non-sizes', () => {
  assert.equal(approxTokensFromBytes(0), 0)
  assert.equal(approxTokensFromBytes(-5), 0)
  assert.equal(approxTokensFromBytes(Number.NaN), 0)
  assert.equal(approxTokensFromBytes(4), 1)
})

test('baseline comes from the first assistant turn and counts cached tokens', () => {
  const transcript = [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: 2, cache_creation_input_tokens: 19793, cache_read_input_tokens: 21318 } }
    }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 90000 } } })
  ].join('\n')
  assert.equal(parseFirstRequestBaselineTokens(transcript), 41113, 'cached tokens still occupy the window')
})

test('malformed and usage-free transcript lines are skipped, not fatal', () => {
  const transcript = [
    'not json at all',
    '',
    JSON.stringify({ type: 'summary', leafUuid: 'x' }),
    JSON.stringify({ type: 'assistant', message: {} }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 0 } } }),
    JSON.stringify({ type: 'assistant', message: { usage: { cache_read_input_tokens: 500 } } })
  ].join('\n')
  assert.equal(parseFirstRequestBaselineTokens(transcript), 500)
})

test('a transcript with no assistant usage yields null rather than a fabricated zero', () => {
  assert.equal(parseFirstRequestBaselineTokens(JSON.stringify({ type: 'user' })), null)
})

test('each compaction gets its own post-compact baseline, distinct from the session-start one', () => {
  const transcript = [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 30_000 } } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 90_000 } } }),
    JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'summary' } }),
    JSON.stringify({ type: 'assistant', message: {} }),
    JSON.stringify({ type: 'assistant', message: { usage: { cache_read_input_tokens: 66_680 } } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 80_000 } } }),
    JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'summary' } }),
    JSON.stringify({ type: 'assistant', message: { usage: { cache_creation_input_tokens: 64_100 } } })
  ].join('\n')
  assert.deepEqual(parseCompactResumeBaselineTokens(transcript), [66_680, 64_100])
  assert.equal(parseFirstRequestBaselineTokens(transcript), 30_000, 'session start is a different number')
})

test('a session that never compacted reports no post-compact baseline', () => {
  const transcript = JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 30_000 } } })
  assert.deepEqual(parseCompactResumeBaselineTokens(transcript), [])
})

test('the SessionStart hook output is attributed to codorq rather than left unattributed', () => {
  const transcript = [
    JSON.stringify({
      type: 'attachment',
      attachment: { type: 'hook_success', hookEvent: 'SessionStart', stdout: 'x'.repeat(846) }
    }),
    JSON.stringify({ type: 'user', message: { content: 'c' } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1 } } })
  ].join('\n')
  const components = parseInjectedStartupComponents(transcript)
  const hook = components.find((component) => component.key === 'codorq_session_start_hook')
  assert.ok(hook, 'hook output must be measured')
  assert.equal(hook.bytes, 846)
  assert.equal(hook.owner, 'codorq', 'our own hook output is not host cost')
})

test('the skill listing is split by who ships each entry', () => {
  const content = ['- codorq-mcp: a description', '- codorq-worker', '- unrelated-skill'].join('\n')
  const components = parseInjectedStartupComponents(
    JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content } })
  )
  const ours = components.find((component) => component.key === 'codorq_skill_listing_entries')
  const theirs = components.find((component) => component.key === 'other_skill_listing_entries')
  assert.equal(ours?.owner, 'codorq')
  assert.ok(ours && ours.bytes > 0 && ours.bytes < content.length, 'only the codorq entries are ours')
  assert.equal(theirs?.owner, 'host')
})

test('a reinjected compact summary is measured and owned by the host', () => {
  const components = parseInjectedStartupComponents(
    JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'y'.repeat(14_000) } })
  )
  const summary = components.find((component) => component.key === 'compact_summary')
  assert.equal(summary?.bytes, 14_000)
  assert.equal(summary?.owner, 'host')
})

test('opening check-in tool responses are attributed but kept out of the fixed baseline', () => {
  const transcript = [
    JSON.stringify({ type: 'user', message: { content: 'c' } }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'a1', name: 'mcp__codorq__workspace_my_work' }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'z'.repeat(4000) }] }
    }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'b1', name: 'Read' }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'q'.repeat(9000) }] }
    })
  ].join('\n')
  const opening = parseOpeningCheckInToolCost(transcript)
  assert.equal(opening?.bytes, 4000, 'only codorq tool responses count')
  assert.equal(opening?.incremental, true)

  const profile = buildStartupContextProfile({
    components: [{ key: 'codorq_mcp_manifest', bytes: 40_000, owner: 'codorq' }, opening!]
  })
  assert.equal(profile.attributedTokens, 10_000, 'incremental cost must not inflate the fixed baseline')
  assert.equal(profile.ownedTokens, 10_000)
  assert.equal(profile.incrementalTokens, 1000)
  assert.equal(profile.incrementalOwnedTokens, 1000)
})

test('the second operator message ends the opening check-in', () => {
  const transcript = [
    JSON.stringify({ type: 'user', message: { content: 'c' } }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'a1', name: 'mcp__codorq__workspace_my_work' }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'z'.repeat(400) }] }
    }),
    JSON.stringify({ type: 'user', message: { content: 'now do something else' } }),
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'c1', name: 'mcp__codorq__task_get' }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'z'.repeat(50_000) }] }
    })
  ].join('\n')
  assert.equal(parseOpeningCheckInToolCost(transcript)?.bytes, 400)
})

test('a skill invoked after the first request is once-per-session cost, not fixed baseline', () => {
  const transcript = [
    JSON.stringify({ type: 'attachment', attachment: { type: 'invoked_skills', skills: [{ name: 'codorq' }] } }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 30_000 } } }),
    JSON.stringify({
      type: 'attachment',
      attachment: { type: 'invoked_skills', skills: [{ name: 'codorq' }, { name: 'codorq-worker' }, { name: 'ss' }] }
    })
  ].join('\n')
  const sizes: Record<string, number> = { codorq: 6924, 'codorq-worker': 8470, ss: 400 }
  const components = parseLoadedSkillComponents(transcript, (name) => sizes[name] ?? 0)

  const canonical = components.find((component) => component.key === 'skill:codorq')
  assert.equal(canonical?.incremental, undefined, 'a skill present before the first request is in the baseline')
  assert.equal(canonical?.bytes, 6924, 'size comes from the installed file, which the transcript copy may clip')
  assert.equal(components.find((component) => component.key === 'skill:codorq-worker')?.incremental, true)
  assert.equal(components.find((component) => component.key === 'skill:ss')?.owner, 'host')
})

test('a transcript without skill records yields no skill components rather than zeroes', () => {
  assert.deepEqual(parseLoadedSkillComponents(JSON.stringify({ type: 'assistant' }), () => 100), [])
})

test('the unattributed line does not claim to be only host and other MCP servers', () => {
  const rendered = formatStartupContextProfile(
    buildStartupContextProfile({
      components: [{ key: 'codorq_mcp_manifest', bytes: 40_000, owner: 'codorq' }],
      observedBaselineTokens: 60_000
    })
  )
  assert.match(rendered, /unattributed/)
  assert.ok(
    !/unattributed.*\(host system prompt \+ other MCP servers\)/.test(rendered),
    'the remainder also holds startup material this profile does not measure'
  )
})
