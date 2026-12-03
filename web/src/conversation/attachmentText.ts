import { conversationCodeSpans } from '../../../src/core/conversation-display-text.js'

export const CLIPBOARD_IMAGE_LABEL = 'Image from clipboard — preview unavailable.'

/** Render-only treatment of known CLI attachment metadata. Never turn a local path into a URL. */
export function conversationAttachmentText(content: string): string {
  // A quoted filename can contain `>`; finding the delimiter must respect attribute quotes.
  const openings = /<image\b/gi
  const code = conversationCodeSpans(content)
  let output = ''
  let copied = 0
  for (let match = openings.exec(content); match; match = openings.exec(content)) {
    const start = match.index
    if (code.some(span => start >= span.start && start < span.end)) continue
    let end = openings.lastIndex
    let quote = ''
    while (end < content.length) {
      const character = content[end]
      if (character === '\n' || character === '\r') break
      if (quote) {
        if (character === quote) quote = ''
      } else if (character === '"' || character === "'") quote = character
      else if (character === '>') { end++; break }
      end++
    }
    const metadata = content.slice(openings.lastIndex, end)
    if (!/(?:\b(?:name|path)\s*=|\[REDACTED\])/i.test(metadata)) continue
    // The known paired form has an empty body. Preserve adjacent prose for malformed tags.
    const closing = content.slice(end).match(/^\s*<\/image\s*>/i)
    if (closing) end += closing[0].length
    output += content.slice(copied, start) + `\n\n${CLIPBOARD_IMAGE_LABEL}\n\n`
    copied = end
    openings.lastIndex = end
  }
  const display = output + content.slice(copied)
  const displayCode = conversationCodeSpans(display)
  return display.replace(/<\/image\s*>/gi, (token, offset: number) =>
    displayCode.some(span => offset >= span.start && offset < span.end) ? token : '').trim()
}
