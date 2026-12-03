import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isStyledContentDim, stripAnsi } from './terminal-styles.mjs'

const EFFORT = '(?:low|medium|high|xhigh|max|ultra|ultracode)'
// Displayed labels of these models ("GPT-6.1-Sol medium", "GPT-6.1 Terra high") name one canonical
// key; the effort stays separate. Exact spellings only, so preview or unknown ids never match.
const PROFILE_MODEL = new RegExp(`^(gpt-(?:5\\.6|6(?:\\.[12])?)-sol|gpt-6\\.1[- ]terra|gpt-6(?:\\.2)?-astra)(?:\\s*(?:\\(${EFFORT}\\)|\\[${EFFORT}\\]|[-/:]\\s*${EFFORT}|\\s+${EFFORT}))?$`, 'i')
const MAX_ROLLOUT_BYTES = 2 * 1024 * 1024

export function canonicalizeCodexModel(value) {
  if (typeof value !== 'string') return null
  const model = value.trim()
  if (!model) return null
  const known = PROFILE_MODEL.exec(model)
  return known ? known[1].toLowerCase().replace(' ', '-') : model
}

export function resolveCodexModel({ sessionId, payloadModel, envModel, codexHome } = {}) {
  return resolveCodexProfile({ sessionId, payloadModel, envModel, codexHome }).model
}

export function readCodexRolloutModel(sessionId, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  return readCodexRolloutProfile(sessionId, codexHome)?.model || null
}

export function resolveCodexProfile({ sessionId, payloadModel, payloadEffort, envModel, codexHome } = {}) {
  const rollout = readCodexRolloutProfile(sessionId, codexHome)
  const rawModel = rollout?.model || payloadModel || envModel
  const explicitEffort = rollout ? rollout.effort : payloadModel ? payloadEffort : null
  const suffix = typeof rawModel === 'string' && PROFILE_MODEL.test(rawModel.trim())
    ? rawModel.trim().match(new RegExp(`(${EFFORT})[)\\]]?$`, 'i'))?.[1]
    : null
  const effort = typeof explicitEffort === 'string' ? explicitEffort.trim().toLowerCase() : suffix?.toLowerCase()
  return {
    model: canonicalizeCodexModel(rawModel),
    effortLevel: effort && new RegExp(`^${EFFORT}$`).test(effort) ? effort : null
  }
}

function readCodexRolloutProfile(sessionId, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const path = findCodexRolloutPath(sessionId, codexHome)
  return path ? readTurnContextProfile(path) : null
}

export function findCodexRolloutPath(sessionId, codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null
  const sessions = join(codexHome, 'sessions')
  for (const year of directoriesDescending(sessions)) {
    for (const month of directoriesDescending(join(sessions, year))) {
      for (const day of directoriesDescending(join(sessions, year, month))) {
        const dir = join(sessions, year, month, day)
        let files
        try { files = readdirSync(dir) } catch { continue }
        const file = files.find((name) => name.startsWith('rollout-') && name.endsWith(`-${sessionId}.jsonl`))
        if (file) return join(dir, file)
      }
    }
  }
  return null
}

function directoriesDescending(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

function readTurnContextProfile(path) {
  let fd
  try {
    const size = statSync(path).size
    fd = openSync(path, 'r')
    const length = Math.min(size, MAX_ROLLOUT_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (!line.includes('"turn_context"')) continue
      try {
        const record = JSON.parse(line)
        const model = record?.type === 'turn_context' ? record.payload?.model : null
        if (typeof model === 'string' && model.trim()) return {
          model: model.trim(),
          effort: record.payload?.effortLevel ?? record.payload?.effort ?? record.payload?.reasoning_effort
        }
      } catch { /* The first tail line can begin in the middle of a record. */ }
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return null
}

// Read only the current status footer, never a model mention in conversation text.
// Both fields must be present in the same supported footer; ambiguity is unknown.
export function readCodexFooterProfile(text) {
  if (typeof text !== 'string') return null
  const styled = text.split('\n')
  const visible = styled.map(line => stripAnsi(line).trim())
  const end = visible.findLastIndex(Boolean) + 1
  const lines = visible.filter(Boolean).slice(-8)
  const footer = /^(gpt-(?:6(?:\.1)?-(?:sol|luna|astra)|6\.2-(?:sol|astra)|6\.1[- ]terra|5\.6-(?:sol|terra|luna)|5\.5))\s+(low|medium|high|xhigh|max|ultra|ultracode)\s+·\s+Context\s+\d+%\s+(?:used|left)(?:\s+·\s+[^\n]+)?$/i
  // The native two-row footer follows the empty composer and its blank separator.
  const shortcuts = /^\? for shortcuts(?:[ \t]+⚠\uFE0F? \d+ warnings? · f2 to view)?$/
  const hasShortcuts = shortcuts.test(lines.at(-1) ?? '')
  if (hasShortcuts) {
    const composer = visible[end - 4]
    const styledComposer = styled[end - 4] ?? ''
    const marker = styledComposer.indexOf('›')
    const nativeHint = /^›\s+Ask Codex to do anything$/.test(composer ?? '') &&
      marker >= 0 && isStyledContentDim(styledComposer.slice(marker + 1))
    if (visible[end - 3] !== '' || (composer !== '›' && !nativeHint)) return null
  }
  const current = footer.exec(visible[end - (hasShortcuts ? 2 : 1)] ?? '')
  if (!current || lines.filter(line => footer.test(line)).length !== 1) return null
  return { model: canonicalizeCodexModel(current[1].toLowerCase()), effortLevel: current[2].toLowerCase() }
}
