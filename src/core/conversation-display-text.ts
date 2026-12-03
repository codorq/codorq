/** Literal code spans supported by SafeMarkdown, including an unfinished fence. */
export function conversationCodeSpans(content: string): { start: number; end: number }[] {
  const tokens = /^[ \t]*```[^\n]*(?:\n|$)|`[^`\n]+`/gm
  const spans: { start: number; end: number }[] = []
  for (let match = tokens.exec(content); match; match = tokens.exec(content)) {
    let end = tokens.lastIndex
    if (match[0].trimStart().startsWith('```')) {
      const fenceEnd = /^[ \t]*```[^\n]*(?:\n|$)/gm
      fenceEnd.lastIndex = end
      end = fenceEnd.exec(content) ? fenceEnd.lastIndex : content.length
      tokens.lastIndex = end
    }
    spans.push({ start: match.index, end })
  }
  return spans
}

/** Source spans retained for display. Stored source and redaction stay unchanged. */
export function conversationDisplayTextSpans(content: string): { start: number; end: number }[] {
  const tokens = /<\/?oai-mem-citation>|<(?:citation_entries|rollout_ids)>/g
  const code = conversationCodeSpans(content)
  const closingTag = '</oai-mem-citation>'
  const spans: { start: number; end: number }[] = []
  let copied = 0
  for (let match = tokens.exec(content); match; match = tokens.exec(content)) {
    const token = match[0]
    if (code.some(span => match.index >= span.start && match.index < span.end)) continue
    // A closer by itself is ordinary literal prose, not evidence of a metadata tail.
    // Paired closers are consumed together with their recognized opening below.
    if (token === closingTag) continue

    let end = tokens.lastIndex
    if (token !== closingTag) {
      const closing = content.indexOf(closingTag, end)
      if (closing !== -1) end = closing + closingTag.length
      else if (token === '<oai-mem-citation>' && /^\s*<(?:citation_entries|rollout_ids)>/.test(content.slice(end))) {
        // A truncated capture can omit the closing wrapper. Only a recognized metadata
        // body permits dropping the tail; a lone tag discussed in prose stays visible.
        end = content.length
      } else continue
    }
    if (copied < match.index) spans.push({ start: copied, end: match.index })
    copied = end
    tokens.lastIndex = end
  }
  if (copied < content.length) spans.push({ start: copied, end: content.length })
  return spans
}

/** Display-only removal of native citation metadata, shared by API and frontend. */
export function normalizeConversationDisplayText(content: string): string {
  return conversationDisplayTextSpans(content).map(span => content.slice(span.start, span.end)).join('')
}
