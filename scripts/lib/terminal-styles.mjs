const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;:?]*[A-Za-z]/g

export function stripAnsi(line) {
  return line.replace(ANSI_ESCAPE_PATTERN, '')
}

// A Codex/agent ghost suggestion is rendered with the dim/faint SGR attribute
// (ESC[2m) across the whole input content, while real typed input is bright.
// Returns true only when the styled input content has at least one visible
// glyph and every visible glyph is dim, so any rotating (non-allowlisted) hint
// is recognized as a placeholder without depending on its literal text.
export function isStyledContentDim(styledContent) {
  let dimActive = false
  let sawVisible = false
  let index = 0
  while (index < styledContent.length) {
    const ch = styledContent[index]
    if (ch === '\x1b' && styledContent[index + 1] === '[') {
      let end = index + 2
      while (end < styledContent.length && !/[A-Za-z]/.test(styledContent[end])) end++
      if (styledContent[end] === 'm') {
        const params = styledContent.slice(index + 2, end).split(';')
        for (let i = 0; i < params.length; i++) {
          const raw = params[i]
          if (raw.includes(':')) continue
          const code = raw === '' ? 0 : Number(raw)
          if (code === 38 || code === 48 || code === 58) {
            const mode = params[i + 1]
            if (mode === '5') {
              i += 2
            } else if (mode === '2') {
              i += 4
            } else if (mode !== undefined && (mode.startsWith('5:') || mode.startsWith('2:'))) {
              i += 1
            }
            continue
          }
          if (code === 2) dimActive = true
          else if (code === 0 || code === 22) dimActive = false
        }
      }
      index = end + 1
      continue
    }
    // Box-drawing borders carry their own (often bright) styling and are not
    // part of the typed content, so they must not count as visible input.
    if (!/\s/.test(ch) && ch !== '│' && ch !== '┃') {
      sawVisible = true
      if (!dimActive) return false
    }
    index++
  }
  return sawVisible
}
