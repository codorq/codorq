import * as React from 'react'
import type { ReactNode } from 'react'

// A small Markdown subset rendered as React elements only: no HTML string is ever injected, so
// message text cannot add markup or script. Supported: paragraphs, line breaks, fenced code, - and
// 1. lists, # headings (shown bold), **bold**, *italic* / _italic_, `code` and http(s) links.

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)/g

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  let index = 0
  for (const match of text.matchAll(INLINE)) {
    const token = match[0]
    const start = match.index ?? 0
    if (start > last) out.push(text.slice(last, start))
    const key = `${keyPrefix}-${index++}`
    if (token.startsWith('`')) out.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('**')) out.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith('[')) {
      const link = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/)
      out.push(link ? <a key={key} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a> : token)
    } else out.push(<em key={key}>{token.slice(1, -1)}</em>)
    last = start + token.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function renderLines(lines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  lines.forEach((line, index) => {
    if (index > 0) out.push(<br key={`${keyPrefix}-br-${index}`} />)
    out.push(...renderInline(line, `${keyPrefix}-${index}`))
  })
  return out
}

export function SafeMarkdown({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push(<p key={`p-${blocks.length}`}>{renderLines(paragraph, `p-${blocks.length}`)}</p>)
    paragraph = []
  }
  const flushList = () => {
    if (!list) return
    const key = `l-${blocks.length}`
    const items = list.items.map((item, index) => <li key={`${key}-${index}`}>{renderInline(item, `${key}-${index}`)}</li>)
    blocks.push(list.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>)
    list = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      flushParagraph()
      flushList()
      const code: string[] = []
      for (i++; i < lines.length && !lines[i].trimStart().startsWith('```'); i++) code.push(lines[i])
      blocks.push(<pre key={`c-${blocks.length}`}><code>{code.join('\n')}</code></pre>)
      continue
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/)
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (bullet || numbered) {
      flushParagraph()
      const ordered = Boolean(numbered)
      if (list && list.ordered !== ordered) flushList()
      if (!list) list = { ordered, items: [] }
      list.items.push((bullet ?? numbered)![1])
      continue
    }
    flushList()
    if (!line.trim()) {
      flushParagraph()
      continue
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/)
    if (heading) {
      flushParagraph()
      blocks.push(<p key={`h-${blocks.length}`}><strong>{renderInline(heading[1], `h-${blocks.length}`)}</strong></p>)
      continue
    }
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return <div className={className}>{blocks}</div>
}
