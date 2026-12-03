import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeLogger } from '../src/runtime/logger.js'

test('keeps info evidence in JSONL but defaults the console to warnings and errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-runtime-logger-'))
  const originalError = console.error
  const originalWarn = console.warn
  const output: string[] = []
  console.error = (line: string) => output.push(line)
  console.warn = (line: string) => output.push(line)

  try {
    const logger = createRuntimeLogger({ dir })
    logger.info('memory-service', 'terminal-binding-self-healed')
    logger.warn('memory-service', 'binding-ack-timeout')

    assert.deepEqual(output, ['[codorq][warn][memory-service:binding-ack-timeout]'])
    const contents = readFileSync(join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8')
    assert.match(contents, /terminal-binding-self-healed/)
    assert.match(contents, /binding-ack-timeout/)
  } finally {
    console.error = originalError
    console.warn = originalWarn
    rmSync(dir, { recursive: true, force: true })
  }
})

test('allows an operator to opt in to info-level console logs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-runtime-logger-'))
  const originalError = console.error
  const output: string[] = []
  console.error = (line: string) => output.push(line)

  try {
    const logger = createRuntimeLogger({ dir, consoleMinLevel: 'info' })
    logger.info('memory-service', 'terminal-binding-self-healed')
    assert.deepEqual(output, ['[codorq][info][memory-service:terminal-binding-self-healed]'])
  } finally {
    console.error = originalError
    rmSync(dir, { recursive: true, force: true })
  }
})
