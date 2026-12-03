import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

const TRANSCRIPT_TAIL_BYTES = 262144

// The model a Claude session is running right now is the one on its newest assistant message.
// SessionStart only knows the model the session began with, so a later /model switch is
// visible here and nowhere else. `<synthetic>` marks harness-written messages, not a model.
export function readClaudeTranscriptModel(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return null
  let fd
  try {
    fd = openSync(transcriptPath, 'r')
    const { size } = fstatSync(fd)
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString('utf-8').split('\n')
    for (let index = lines.length - 1; index >= 0; index--) {
      let record
      try { record = JSON.parse(lines[index]) } catch { continue }
      const model = record?.type === 'assistant' ? record.message?.model : null
      if (typeof model === 'string' && model.trim() && model !== '<synthetic>') return model.trim()
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
