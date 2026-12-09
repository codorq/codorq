import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createCodexRolloutReader,
  createTranscriptReader,
  extractConversationFromCodexRollout,
  extractConversationFromTranscript,
  isGenericAutomaticWakePrompt,
  isStandaloneNoChangeReply
} from '../src/core/conversation-log.js'
import {
  readAppendedLines,
  readCheckpoint,
  writeCheckpoint
} from '../src/core/conversation-tail.js'

const line = (entry: Record<string, unknown>) => JSON.stringify(entry)

test('generic automatic wake and standalone no-change helpers restrict suppression to exact lead wakes and explicit no-news text', () => {
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: lead'), true)
  assert.equal(isGenericAutomaticWakePrompt('  codorq-wake: lead  '), true)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: check-in'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: check-in — read channel'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: lead review PR'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work'), false)
  assert.equal(isGenericAutomaticWakePrompt('wake:auto'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: directed runtime prompt (not operator-typed) — c'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: approval abc-123 approved — recorded'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-wake: revival — re-adopt identity'), false)
  assert.equal(isGenericAutomaticWakePrompt('codorq-compact: resume'), false)
  assert.equal(isGenericAutomaticWakePrompt('c'), false)

  assert.equal(isStandaloneNoChangeReply('Nothing new.'), true)
  assert.equal(isStandaloneNoChangeReply('  nothing   NEW!! '), true)
  assert.equal(isStandaloneNoChangeReply('Brez novih opravil za leada.'), true)
  assert.equal(isStandaloneNoChangeReply('Still waiting.'), false)
  assert.equal(isStandaloneNoChangeReply('Nothing new. Task abc moved to review.'), false)
})

test('Claude transcript hides standalone no-change replies only for exact codorq-wake: lead across tool-only turns', () => {
  const transcript = [
    // Unknown/legacy origin at start of stream -> kept (fail open)
    line({ type: 'assistant', uuid: 'a-0', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Exact lead wake + tool turns + standalone no-change -> suppressed
    line({ type: 'user', uuid: 'u-1', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'assistant', uuid: 'a-1a', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'checking' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
    line({ type: 'user', uuid: 'u-1r', sessionId: 's1', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
    line({ type: 'user', uuid: 'u-meta', sessionId: 's1', isMeta: true, message: { role: 'user', content: 'meta note' } }),
    line({ type: 'assistant', uuid: 'a-side', sessionId: 's1', isSidechain: true, message: { role: 'assistant', content: 'sidechain' } }),
    line({ type: 'assistant', uuid: 'a-1b', sessionId: 's1', message: { role: 'assistant', content: '  Brez novih opravil za leada.  ' } }),
    // Exact lead wake + Still waiting. -> kept
    line({ type: 'user', uuid: 'u-sw', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'assistant', uuid: 'a-sw', sessionId: 's1', message: { role: 'assistant', content: 'Still waiting.' } }),
    // Ordinary check-in + Nothing new. -> kept
    line({ type: 'user', uuid: 'u-ci', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: check-in' } }),
    line({ type: 'assistant', uuid: 'a-ci', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Directed lead prompt + Nothing new. -> kept
    line({ type: 'user', uuid: 'u-ld', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead review PR' } }),
    line({ type: 'assistant', uuid: 'a-ld', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Exact lead wake + substantive reply -> kept
    line({ type: 'user', uuid: 'u-2', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'assistant', uuid: 'a-2', sessionId: 's1', message: { role: 'assistant', content: 'Task 5d85e3ac moved to ready_for_review.' } }),
    // Exact lead wake + attachment -> kept
    line({ type: 'user', uuid: 'u-3', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'assistant', uuid: 'a-3', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'Nothing new.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } }] } }),
    // Approval wake + Nothing new. -> kept
    line({ type: 'user', uuid: 'u-4', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: approval app-1 approved — recorded' } }),
    line({ type: 'assistant', uuid: 'a-4', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Genuine manual operator turn + Nothing new. -> both kept
    line({ type: 'user', uuid: 'u-6', sessionId: 's1', message: { role: 'user', content: 'Any updates?' } }),
    line({ type: 'assistant', uuid: 'a-6', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Compaction boundary clears pending wake -> fail open
    line({ type: 'user', uuid: 'u-7', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'system', subtype: 'compact_boundary', sessionId: 's1' }),
    line({ type: 'assistant', uuid: 'a-7', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
    // Session change clears pending wake -> fail open
    line({ type: 'user', uuid: 'u-8', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
    line({ type: 'assistant', uuid: 'a-8', sessionId: 's2', message: { role: 'assistant', content: 'Nothing new.' } })
  ].join('\n')

  const extracted = extractConversationFromTranscript(transcript)
  assert.deepEqual(
    extracted.map(m => `${m.role}:${m.content}`),
    [
      'agent:Nothing new.',
      'agent:Still waiting.',
      'agent:Nothing new.',
      'agent:Nothing new.',
      'agent:Task 5d85e3ac moved to ready_for_review.',
      'agent:Nothing new.\n\n<image name="attachment"/>',
      'agent:Nothing new.',
      'operator:Any updates?',
      'agent:Nothing new.',
      'agent:Nothing new.',
      'agent:Nothing new.'
    ]
  )
})

test('Codex rollout hides standalone no-change replies only for exact codorq-wake: lead', () => {
  const rollout = [
    line({ type: 'session_meta', payload: { id: 'codex-s1' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-ctx', content: [{ type: 'input_text', text: '<environment_context>cwd=/repo</environment_context>' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-w1', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } }),
    line({ type: 'response_item', payload: { type: 'function_call', name: 'workspace_my_work' } }),
    line({ type: 'response_item', payload: { type: 'function_call_output', output: '{}' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a-w1', content: [{ type: 'output_text', text: 'Nothing new.' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-ci', content: [{ type: 'input_text', text: 'codorq-wake: check-in' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a-ci', content: [{ type: 'output_text', text: 'Nothing new.' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-app', content: [{ type: 'input_text', text: 'codorq-wake: approval ap-9 rejected' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a-app', content: [{ type: 'output_text', text: 'Nothing new.' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-op', content: [{ type: 'input_text', text: 'Status?' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a-op', content: [{ type: 'output_text', text: 'Brez novih opravil za leada.' }] } }),
    // Codex commentary before final_answer: commentary is kept and wake stays pending until final_answer
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-wcom', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', id: 'a-com1', content: [{ type: 'output_text', text: 'Preverjam nova opravila za leada.' }] } }),
    line({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'workspace_my_work' } }),
    line({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: '{}' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', id: 'a-fin1', content: [{ type: 'output_text', text: 'Brez novih opravil za leada.' }] } }),
    // Substantive final_answer after commentary is kept
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-wsub', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', id: 'a-com2', content: [{ type: 'output_text', text: 'Preverjam nova opravila za leada.' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', id: 'a-fin2', content: [{ type: 'output_text', text: 'Routed task 5d85e3ac to ready_for_review.' }] } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'u-w2', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } }),
    line({ type: 'compaction' }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a-w2', content: [{ type: 'output_text', text: 'Nothing new.' }] } })
  ].join('\n')

  const extracted = extractConversationFromCodexRollout(rollout)
  assert.deepEqual(
    extracted.map(m => `${m.role}:${m.content}`),
    [
      'agent:Nothing new.',
      'agent:Nothing new.',
      'operator:Status?',
      'agent:Brez novih opravil za leada.',
      'agent:Preverjam nova opravila za leada.',
      'agent:Preverjam nova opravila za leada.',
      'agent:Routed task 5d85e3ac to ready_for_review.',
      'agent:Nothing new.'
    ]
  )
})

test('incremental capture correlates wake by native session ID across checkpoints and fails open on mismatch, missing provenance, or rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-wake-filter-'))
  try {
    const transcriptPath = join(dir, 'transcript.jsonl')
    const cpPath = join(dir, 'checkpoint.json')

    // Pass 1: generic wake in s1 + tool call -> checkpoint stores pendingGenericWake + sessionId s1
    writeFileSync(transcriptPath, [
      line({ type: 'user', uuid: 'u-1', sessionId: 's1', message: { role: 'user', content: 'codorq-wake: lead' } }),
      line({ type: 'assistant', uuid: 'a-1', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } })
    ].join('\n') + '\n')

    const cp0 = readCheckpoint(cpPath)
    const reader1 = createTranscriptReader({
      pendingGenericWake: cp0?.pendingGenericWake,
      pendingGenericWakeSessionId: cp0?.pendingGenericWakeSessionId
    })
    const pass1 = readAppendedLines({
      path: transcriptPath,
      checkpoint: cp0,
      onRestart: () => reader1.resetWakeState?.(),
      onLine: (l, pos) => reader1.push(l, pos)
    })
    if (reader1.pendingGenericWake && reader1.pendingGenericWakeSessionId) {
      pass1.checkpoint.pendingGenericWake = true
      pass1.checkpoint.pendingGenericWakeSessionId = reader1.pendingGenericWakeSessionId
    }
    writeCheckpoint(cpPath, pass1.checkpoint)
    assert.equal(readCheckpoint(cpPath)?.pendingGenericWake, true)
    assert.equal(readCheckpoint(cpPath)?.pendingGenericWakeSessionId, 's1')

    // Pass 2: matching session s1 standalone "Nothing new." -> suppressed and checkpoint cleared
    appendFileSync(transcriptPath, [
      line({ type: 'user', uuid: 'u-1r', sessionId: 's1', message: { role: 'user', content: [{ type: 'tool_result', content: 'done' }] } }),
      line({ type: 'assistant', uuid: 'a-2', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } })
    ].join('\n') + '\n')

    const cp1 = readCheckpoint(cpPath)
    const reader2 = createTranscriptReader({
      pendingGenericWake: cp1?.pendingGenericWake,
      pendingGenericWakeSessionId: cp1?.pendingGenericWakeSessionId
    })
    const msgs2: string[] = []
    const pass2 = readAppendedLines({
      path: transcriptPath,
      checkpoint: cp1,
      onRestart: () => reader2.resetWakeState?.(),
      onLine: (l, pos) => {
        const m = reader2.push(l, pos)
        if (m) msgs2.push(m.content)
      }
    })
    if (reader2.pendingGenericWake && reader2.pendingGenericWakeSessionId) {
      pass2.checkpoint.pendingGenericWake = true
      pass2.checkpoint.pendingGenericWakeSessionId = reader2.pendingGenericWakeSessionId
    }
    writeCheckpoint(cpPath, pass2.checkpoint)
    assert.deepEqual(msgs2, [])
    assert.equal(readCheckpoint(cpPath)?.pendingGenericWake, undefined)
    assert.equal(readCheckpoint(cpPath)?.pendingGenericWakeSessionId, undefined)

    // Pass 3 (mismatched native session across resume): wake in s1 -> checkpoint -> reply in s2 -> kept (fail open)
    const readerMismatch = createTranscriptReader({
      pendingGenericWake: true,
      pendingGenericWakeSessionId: 's1'
    })
    const mismatchMsg = readerMismatch.push(
      line({ type: 'assistant', uuid: 'a-mis', sessionId: 's2', message: { role: 'assistant', content: 'Nothing new.' } }),
      100
    )
    assert.equal(mismatchMsg?.content, 'Nothing new.')

    // Pass 4 (missing provenance on checkpoint or reply across resume): kept (fail open)
    const readerMissingCpSession = createTranscriptReader({ pendingGenericWake: true })
    assert.equal(
      readerMissingCpSession.push(
        line({ type: 'assistant', uuid: 'a-miss1', sessionId: 's1', message: { role: 'assistant', content: 'Nothing new.' } }),
        100
      )?.content,
      'Nothing new.'
    )
    const readerMissingReplySession = createTranscriptReader({
      pendingGenericWake: true,
      pendingGenericWakeSessionId: 's1'
    })
    assert.equal(
      readerMissingReplySession.push(
        line({ type: 'assistant', uuid: 'a-miss2', message: { role: 'assistant', content: 'Nothing new.' } }),
        100
      )?.content,
      'Nothing new.'
    )

    // Pass 5: Codex rollout commentary + custom_tool_call in Pass 1 -> checkpoint keeps wake;
    // Pass 2 reads final_answer "Brez novih opravil za leada." -> hidden and checkpoint cleared
    const codexSplitPath = join(dir, 'rollout-split.jsonl')
    const codexSplitCpPath = join(dir, 'codex-split-checkpoint.json')
    writeFileSync(codexSplitPath, [
      line({ type: 'session_meta', payload: { id: 'c-split' } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'su1', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', id: 'sa1', content: [{ type: 'output_text', text: 'Preverjam nova opravila za leada.' }] } }),
      line({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'workspace_my_work' } })
    ].join('\n') + '\n')
    const csReader1 = createCodexRolloutReader('c-split')
    const csMsgs1: string[] = []
    const csPass1 = readAppendedLines({
      path: codexSplitPath,
      checkpoint: readCheckpoint(codexSplitCpPath),
      onRestart: () => csReader1.resetWakeState?.(),
      onLine: (l, pos) => {
        const m = csReader1.push(l, pos)
        if (m) csMsgs1.push(m.content)
      }
    })
    if (csReader1.pendingGenericWake && csReader1.pendingGenericWakeSessionId) {
      csPass1.checkpoint.pendingGenericWake = true
      csPass1.checkpoint.pendingGenericWakeSessionId = csReader1.pendingGenericWakeSessionId
    }
    writeCheckpoint(codexSplitCpPath, csPass1.checkpoint)
    assert.deepEqual(csMsgs1, ['Preverjam nova opravila za leada.'])
    assert.equal(readCheckpoint(codexSplitCpPath)?.pendingGenericWake, true)
    assert.equal(readCheckpoint(codexSplitCpPath)?.pendingGenericWakeSessionId, 'c-split')

    appendFileSync(codexSplitPath, [
      line({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: '{}' } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', id: 'sa2', content: [{ type: 'output_text', text: 'Brez novih opravil za leada.' }] } })
    ].join('\n') + '\n')
    const csLoaded = readCheckpoint(codexSplitCpPath)
    const csReader2 = createCodexRolloutReader('c-split', {
      pendingGenericWake: csLoaded?.pendingGenericWake,
      pendingGenericWakeSessionId: csLoaded?.pendingGenericWakeSessionId
    })
    const csMsgs2: string[] = []
    const csPass2 = readAppendedLines({
      path: codexSplitPath,
      checkpoint: csLoaded,
      onRestart: () => csReader2.resetWakeState?.(),
      onLine: (l, pos) => {
        const m = csReader2.push(l, pos)
        if (m) csMsgs2.push(m.content)
      }
    })
    if (csReader2.pendingGenericWake && csReader2.pendingGenericWakeSessionId) {
      csPass2.checkpoint.pendingGenericWake = true
      csPass2.checkpoint.pendingGenericWakeSessionId = csReader2.pendingGenericWakeSessionId
    }
    writeCheckpoint(codexSplitCpPath, csPass2.checkpoint)
    assert.deepEqual(csMsgs2, [])
    assert.equal(readCheckpoint(codexSplitCpPath)?.pendingGenericWake, undefined)
    assert.equal(readCheckpoint(codexSplitCpPath)?.pendingGenericWakeSessionId, undefined)

    // Pass 6: Codex rollout wake persisted, then file truncated -> onRestart clears wake (fail open)
    const codexPath = join(dir, 'rollout.jsonl')
    const codexCpPath = join(dir, 'codex-checkpoint.json')
    writeFileSync(codexPath, [
      line({ type: 'session_meta', payload: { id: 'c1' } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'user', id: 'cu1', content: [{ type: 'input_text', text: 'codorq-wake: lead' }] } })
    ].join('\n') + '\n')
    const cReader1 = createCodexRolloutReader('c1')
    const cPass1 = readAppendedLines({
      path: codexPath,
      checkpoint: readCheckpoint(codexCpPath),
      onRestart: () => cReader1.resetWakeState?.(),
      onLine: (l, pos) => cReader1.push(l, pos)
    })
    if (cReader1.pendingGenericWake && cReader1.pendingGenericWakeSessionId) {
      cPass1.checkpoint.pendingGenericWake = true
      cPass1.checkpoint.pendingGenericWakeSessionId = cReader1.pendingGenericWakeSessionId
    }
    writeCheckpoint(codexCpPath, cPass1.checkpoint)
    assert.equal(readCheckpoint(codexCpPath)?.pendingGenericWake, true)
    assert.equal(readCheckpoint(codexCpPath)?.pendingGenericWakeSessionId, 'c1')

    writeFileSync(codexPath, line({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'ca2', content: [{ type: 'output_text', text: 'Nothing new.' }] } }) + '\n')
    const cLoaded = readCheckpoint(codexCpPath)
    const cReader2 = createCodexRolloutReader('c1', {
      pendingGenericWake: cLoaded?.pendingGenericWake,
      pendingGenericWakeSessionId: cLoaded?.pendingGenericWakeSessionId
    })
    const cMsgs2: string[] = []
    readAppendedLines({
      path: codexPath,
      checkpoint: cLoaded,
      onRestart: () => cReader2.resetWakeState?.(),
      onLine: (l, pos) => {
        const m = cReader2.push(l, pos)
        if (m) cMsgs2.push(m.content)
      }
    })
    assert.deepEqual(cMsgs2, ['Nothing new.'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
