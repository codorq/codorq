import { conversationCodeSpans, conversationDisplayTextSpans } from './conversation-display-text.js'

// Pure transcript markup handling, shared by capture and display. Local paths are never URLs.
export interface ConversationImagePart {
  kind: 'image'
  ordinal: number
  sourceOrdinal: number
  sourceStart: number
  sourcePath?: string
}
export type ConversationContentPart = { kind: 'text'; text: string } | ConversationImagePart

export function conversationContentParts(content: string): ConversationContentPart[] {
  const parts: ConversationContentPart[] = []
  const openings = /<image\b/gi
  const code = conversationCodeSpans(content)
  let copied = 0
  let ordinal = 0
  let sourceOrdinal = 0
  for (let match = openings.exec(content); match; match = openings.exec(content)) {
    const start = match.index
    let end = openings.lastIndex
    let quote = ''
    let complete = false
    while (end < content.length) {
      const char = content[end]
      if (char === '\n' || char === '\r') break
      if (quote) { if (char === quote) quote = '' }
      else if (char === '"' || char === "'") quote = char
      else if (char === '>') { end++; complete = true; break }
      end++
    }
    const metadata = content.slice(openings.lastIndex, end)
    if (!/(?:\b(?:name|path)\s*=|\[REDACTED\])/i.test(metadata)) continue
    const closing = content.slice(end).match(/^\s*<\/image\s*>/i)
    if (closing) end += closing[0].length
    // Keep raw source ordinals for existing stored descriptors, but code stays text.
    const rawOrdinal = sourceOrdinal++
    if (code.some(span => start >= span.start && start < span.end)) { openings.lastIndex = end; continue }
    if (start > copied) parts.push({ kind: 'text', text: content.slice(copied, start) })
    const path = complete ? metadata.match(/\bpath\s*=\s*(?:"([^"]*)"|'([^']*)')/i) : undefined
    parts.push({ kind: 'image', ordinal: ordinal++, sourceOrdinal: rawOrdinal, sourceStart: start, sourcePath: path?.[1] || path?.[2] || undefined })
    copied = end
    openings.lastIndex = end
  }
  if (copied < content.length) parts.push({ kind: 'text', text: content.slice(copied) })
  return parts
}

/** Display-only removal of path/name metadata; stored redacted source content stays intact. */
export function conversationDisplayContent(content: string): string {
  return conversationContentParts(content).map(part => part.kind === 'text' ? part.text : '<image name="attachment"/>').join('')
}

/** Normalize whole source before display segmentation, retaining stored attachment identity. */
export function conversationDisplayMessage<T extends { ordinal: number }>(content: string, attachments: T[]): { content: string; attachments: T[] } {
  const spans = conversationDisplayTextSpans(content)
  const visibleImages = conversationContentParts(content).filter((part): part is ConversationImagePart =>
    part.kind === 'image' && spans.some(span => part.sourceStart >= span.start && part.sourceStart < span.end))
  const displayAttachments: T[] = []
  for (const [ordinal, part] of visibleImages.entries()) {
    const attachment = attachments.find(attachment => attachment.ordinal === part.sourceOrdinal)
    if (attachment) displayAttachments.push({ ...attachment, ordinal })
  }
  return {
    content: conversationDisplayContent(spans.map(span => content.slice(span.start, span.end)).join('')),
    attachments: displayAttachments
  }
}
