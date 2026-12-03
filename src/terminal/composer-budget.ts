/** Same conservative visible-composer bound used before any Codex wake write. */
export function codexPromptFitsComposer(prompt: string, geometry: string): boolean | null {
  const match = /^(\d+):(\d+)$/.exec(geometry.trim())
  if (!match || Number(match[1]) <= 0 || Number(match[2]) <= 0) return null
  const columns = Math.max(1, Math.floor((Number(match[1]) - 4) / 2))
  const rows = Math.max(1, Math.min(6, Number(match[2]) - 8))
  const needed = prompt.split(/\r?\n/).reduce((sum, line) =>
    sum + Math.max(1, Math.ceil(Buffer.byteLength(line.replace(/\t/g, '        '), 'utf8') / columns)), 0)
  return needed <= rows
}
