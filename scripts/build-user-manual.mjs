#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(import.meta.dirname, '..')
const mdPath = resolve(rootDir, process.argv[2] ?? 'docs/user/USER_MANUAL.md')
const htmlPath = resolve(rootDir, process.argv[3] ?? 'docs/user/USER_MANUAL.html')

// Links to these Markdown sources point at their generated HTML; every other document is served
// as Markdown, so its link stays as written.
const recipientMode = process.argv.includes('--recipient')
const HTML_RENDERED_DOCS = new Set(['USER_MANUAL.md', 'QUICK_START.md'])

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function rewriteLink(url) {
  const match = url.match(/^(?:\.\/)?([A-Z0-9_]+\.md)(#.*)?$/)
  if (!match || !HTML_RENDERED_DOCS.has(match[1])) return url
  if (recipientMode && match[1] === 'QUICK_START.md') return 'docs/user/QUICK_START.html' + (match[2] || '')
  return match[1].replace(/\.md$/, '.html') + (match[2] || '')
}

function formatText(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\s][^*]*)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${rewriteLink(url)}">${label}</a>`)
}

/** Code spans are taken out first so their content is escaped but never formatted. */
function inlineFormat(text) {
  return text.split(/(`[^`]+`)/).map((part) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`')
      ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
      : formatText(part)
  ).join('')
}

const indentOf = (line) => line.match(/^ */)[0].length
const LIST_ITEM = /^( *)([-*]|\d+\.) +(.*)$/
const isTableRow = (line) => line.trim().startsWith('|') && line.trim().endsWith('|')

function dedent(lines, width) {
  return lines.map((line) => line.slice(Math.min(width, indentOf(line))))
}

function renderTable(rows) {
  const cells = (row) => row.split('|').map((cell) => cell.trim()).slice(1, -1)
  const headers = cells(rows[0])
  // A wide table scrolls inside its own focusable region instead of widening the page.
  const label = escapeHtml(`Table: ${headers.map((cell) => cell.replace(/[`*]/g, '')).join(', ')}`)
  const out = [`<div class="table-wrap" role="region" tabindex="0" aria-label="${label}">`, '<table>', '  <thead><tr>' + headers.map((cell) => `<th>${inlineFormat(cell)}</th>`).join('') + '</tr></thead>', '  <tbody>']
  for (const row of rows.slice(2)) {
    const values = cells(row)
    if (values.length > 0) out.push('    <tr>' + values.map((cell) => `<td>${inlineFormat(cell)}</td>`).join('') + '</tr>')
  }
  out.push('  </tbody>', '</table>', '</div>')
  return out.join('\n')
}

/**
 * Renders Markdown blocks. List items own every following line indented past their marker, so
 * hard-wrapped item text, nested lists, tables and code fences stay inside the item they belong to.
 */
function renderBlocks(lines, toc) {
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    if (line.trimStart().startsWith('```')) {
      const fenceIndent = indentOf(line)
      const code = []
      for (i++; i < lines.length && !lines[i].trimStart().startsWith('```'); i++) code.push(lines[i])
      i++
      out.push('<pre><button class="copy" type="button">Copy</button><code>' + escapeHtml(dedent(code, fenceIndent).join('\n')) + '</code></pre>')
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      let title = heading[2].trim()
      const custom = title.match(/\{#([^}]+)\}$/)
      const id = custom ? custom[1] : slugify(title)
      if (custom) title = title.replace(/\{#[^}]+\}$/, '').trim()
      toc.push({ level: heading[1].length, title, id })
      out.push(`<h${heading[1].length} id="${id}">${inlineFormat(title)}</h${heading[1].length}>`)
      i++
      continue
    }

    if (isTableRow(line)) {
      const rows = []
      for (; i < lines.length && isTableRow(lines[i]); i++) rows.push(lines[i].trim())
      if (rows.length >= 2) out.push(renderTable(rows))
      continue
    }

    if (line.startsWith('>')) {
      const quote = []
      for (; i < lines.length && lines[i].startsWith('>'); i++) quote.push(lines[i].replace(/^>\s?/, ''))
      out.push('<blockquote>' + quote.map(inlineFormat).join('<br>') + '</blockquote>')
      continue
    }

    const first = line.match(LIST_ITEM)
    if (first) {
      const listIndent = first[1].length
      const ordered = /\d/.test(first[2])
      const items = []
      while (i < lines.length) {
        const item = lines[i].match(LIST_ITEM)
        if (!item || item[1].length !== listIndent || /\d/.test(item[2]) !== ordered) break
        const body = [item[3]]
        for (i++; i < lines.length; i++) {
          const next = lines[i]
          if (next.trim() && indentOf(next) <= listIndent) break
          if (!next.trim() && !(lines[i + 1] && lines[i + 1].trim() && indentOf(lines[i + 1]) > listIndent)) break
          body.push(next)
        }
        const continuation = body.slice(1).filter((entry) => entry.trim())
        const width = continuation.length ? Math.min(...continuation.map(indentOf)) : 0
        const inner = renderBlocks([body[0], ...dedent(body.slice(1), width)], toc)
        const single = inner.length === 1 && inner[0].startsWith('<p>') ? inner[0].slice(3, -4) : inner.join('\n')
        items.push(`  <li>${single}</li>`)
      }
      const start = ordered ? Number.parseInt(first[2], 10) : 1
      const tag = ordered ? 'ol' : 'ul'
      out.push(`<${tag}${start !== 1 ? ` start="${start}"` : ''}>\n${items.join('\n')}\n</${tag}>`)
      continue
    }

    const paragraph = []
    for (; i < lines.length; i++) {
      const next = lines[i]
      if (!next.trim() || LIST_ITEM.test(next) || /^#{1,6}\s/.test(next) || next.trimStart().startsWith('```') || isTableRow(next) || next.startsWith('>')) break
      paragraph.push(next.trim())
    }
    out.push(`<p>${inlineFormat(paragraph.join(' '))}</p>`)
  }
  return out
}

export function renderUserManual(md) {
  const toc = []
  const htmlChunks = renderBlocks(md.split('\n'), toc)

  let tocHtml = ''
  for (const item of toc) {
    if (item.level === 2) {
      tocHtml += `<a href="#${item.id}" class="toc-h2">${escapeHtml(item.title)}</a>\n`
    } else if (item.level === 3) {
      tocHtml += `<a href="#${item.id}" class="toc-h3">${escapeHtml(item.title)}</a>\n`
    }
  }

  const lightPalette = `color-scheme: light;
        --bg: #f5f8f8;
        --rail: #e6eded;
        --surface: #ffffff;
        --soft: #eef4f3;
        --deep: #dfe9e8;
        --input: #ffffff;
        --text: #142325;
        --muted: #4e6567;
        --mint: #0a7058;
        --info: #026ca3;
        --amber: #945300;
        --danger: #b3261e;
        --line: #c1d2d0;`

  const finalHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark light">
  <title>Codorq User Manual</title>
  <script>
    (() => {
      try {
        const theme = localStorage.getItem('codorq-theme')
        if (theme === 'light' || theme === 'dark' || theme === 'dark-blue') {
          document.documentElement.setAttribute('data-theme', theme)
        }
      } catch {
        // Standalone or storage-restricted browsers can use the system preference.
      }
    })()
  </script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #081a1d;
      --rail: #0f2a2c;
      --surface: #0c2023;
      --soft: #112c30;
      --deep: #0b1b1d;
      --input: #0a181a;
      --text: #eaf7f3;
      --muted: #a7c8c3;
      --mint: #7ef1cc;
      --info: #64c9ff;
      --amber: #ffad48;
      --danger: #ff6b6b;
      --line: #285055;
    }
    :root[data-theme="light"] {
        ${lightPalette}
    }
    :root[data-theme="dark-blue"] {
      --bg: #1c1c3e;
      --rail: #252550;
      --surface: #222244;
      --soft: #30305d;
      --deep: #1c1c39;
      --input: #17172f;
      --text: #eaf0ff;
      --muted: #b8c8e5;
      --mint: #7edcf0;
      --info: #8dc8ff;
      --line: #515780;
    }
    @media (prefers-color-scheme: light) {
      :root:not([data-theme]) {
        ${lightPalette}
      }
    }
    * { box-sizing: border-box; }
    html { background: var(--bg); scroll-behavior: smooth; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 16px/1.55 "IBM Plex Sans", "Avenir Next", system-ui, -apple-system, sans-serif;
    }
    a { color: var(--info); text-decoration-thickness: 1px; }
    a:hover { color: var(--mint); }
    :focus-visible { outline: 3px solid var(--amber); outline-offset: 3px; }
    .skip {
      position: absolute;
      left: 1rem;
      top: -4rem;
      background: var(--amber);
      color: var(--deep);
      padding: .5rem .75rem;
      font-weight: 700;
      z-index: 100;
      text-decoration: none;
    }
    .skip:focus { top: 1rem; }
    code, pre, th { font-family: "IBM Plex Mono", Menlo, Consolas, monospace; }
    code { color: var(--mint); background: var(--deep); padding: 0.15em 0.35em; font-size: 0.9em; overflow-wrap: anywhere; }
    .shell {
      max-width: 1400px;
      margin: 0 auto;
      padding: 1.25rem;
      display: grid;
      grid-template-columns: 280px minmax(0, 1fr);
      gap: 1.5rem;
    }
    header {
      grid-column: 1 / -1;
      border: 1px solid var(--line);
      background: var(--surface);
      padding: 1.25rem 1.5rem;
      display: flex;
      justify-content: space-between;
      gap: 1.5rem;
      align-items: flex-end;
      flex-wrap: wrap;
    }
    h1, h2, h3, h4 { line-height: 1.2; margin: 0 0 .75rem; letter-spacing: -.02em; }
    h1 { font-size: clamp(2rem, 4vw, 3rem); }
    h2 { color: var(--mint); font-size: 1.6rem; padding-top: 1.2rem; margin-top: 1.8rem; border-top: 1px solid var(--line); }
    h2:first-of-type { border-top: 0; margin-top: 0; padding-top: 0; }
    h3 { color: var(--text); font-size: 1.2rem; margin-top: 1.5rem; }
    h4 { color: var(--muted); font-size: 1.05rem; margin-top: 1.2rem; }
    p { margin: .65rem 0 1rem; max-width: 82ch; }
    .eyebrow { color: var(--amber); font-size: .75rem; letter-spacing: .12em; text-transform: uppercase; font-weight: 700; }
    .lede { max-width: 75ch; color: var(--muted); font-size: 1.08rem; }
    .readout { min-width: 220px; border: 1px solid var(--line); padding: .8rem 1rem; background: var(--deep); }
    .readout strong { display: block; color: var(--mint); font-size: 1.15rem; }
    .readout span { font-size: 0.85rem; color: var(--muted); }
    nav#manual-toc {
      align-self: start;
      position: sticky;
      top: 1rem;
      border: 1px solid var(--line);
      background: var(--rail);
      padding: 1rem;
      max-height: calc(100vh - 2rem);
      overflow-y: auto;
      font-size: 0.88rem;
    }
    nav#manual-toc strong { display: block; margin-bottom: .6rem; font-size: 0.95rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--amber); }
    nav#manual-toc a { display: block; padding: .25rem .3rem; text-decoration: none; color: var(--muted); border-left: 2px solid transparent; }
    nav#manual-toc a:hover, nav#manual-toc a:focus-visible { color: var(--mint); border-left-color: var(--mint); background: var(--soft); }
    nav#manual-toc a.toc-h3 { padding-left: 0.9rem; font-size: 0.82rem; }
    main { min-width: 0; }
    pre {
      position: relative;
      overflow-x: auto;
      margin: .8rem 0 1rem;
      padding: 1.2rem;
      padding-top: 2.4rem;
      background: var(--input);
      border: 1px solid var(--line);
      color: var(--text);
      font-size: .88rem;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    pre code { background: none; padding: 0; color: inherit; }
    .copy {
      position: absolute;
      top: .45rem;
      right: .45rem;
      border: 1px solid var(--amber);
      background: var(--deep);
      color: var(--amber);
      padding: .2rem .55rem;
      cursor: pointer;
      font: .75rem "IBM Plex Mono", Menlo, monospace;
    }
    .copy:hover { background: var(--amber); color: var(--deep); }
    .copy-status { color: var(--muted); min-height: 1.5em; font-size: .85rem; margin-left: 0.5rem; }
    table { width: 100%; border-collapse: collapse; background: var(--surface); margin: 1rem 0 1.5rem; font-size: 0.9rem; }
    th, td { border: 1px solid var(--line); padding: .65rem .8rem; text-align: left; vertical-align: top; }
    th { color: var(--amber); font-size: .75rem; text-transform: uppercase; letter-spacing: .06em; background: var(--deep); }
    .table-wrap { max-width: 100%; overflow-x: auto; margin: 1rem 0 1.5rem; }
    .table-wrap table { margin: 0; }
    ol, ul { padding-left: 1.4rem; max-width: 82ch; }
    li { margin: .4rem 0; }
    footer { border-top: 1px solid var(--line); color: var(--muted); padding: 1.5rem 0; font-size: 0.9rem; }
    @media (max-width: 860px) {
      .shell { display: block; padding: .75rem; }
      header { display: block; }
      .readout { margin-top: 1rem; }
      nav#manual-toc { position: static; max-height: none; margin: 1rem 0; }
    }
    @media print {
      :root[data-theme], :root:not([data-theme]) { color-scheme: light; }
      body { background: white; color: #111; }
      header, nav#manual-toc, table, pre { background: white; border-color: #777; }
      a, code, h2, th, td { color: #111; }
      nav#manual-toc { display: none; }
      .shell { display: block; max-width: none; }
      .copy { display: none; }
    }
    @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
  </style>
</head>
<body>
  <a class="skip" href="#main-content">Skip to manual content</a>
  <div class="shell">
    <header>
      <div>
        <span class="eyebrow">Codorq Documentation</span>
        <h1>Operator Manual</h1>
        <p class="lede">
          Canonical page-structured operator manual generated deterministically from <code>USER_MANUAL.md</code>.
        </p>
      </div>
      <div class="readout">
        <strong>Offline Accessible</strong>
        <span>Zero remote assets &middot; Generated from canonical source</span>
      </div>
    </header>

    <nav id="manual-toc" aria-label="Manual Table of Contents">
      <strong>Table of Contents</strong>
      ${tocHtml}
    </nav>

    <main id="main-content">
      ${htmlChunks.join('\n      ')}
      <footer>
        Standalone offline operator manual. Generated from <code>docs/user/USER_MANUAL.md</code>.
      </footer>
    </main>
  </div>

  <script>
    (() => {
      const statusFor = (button) => {
        let status = button.parentElement.querySelector('.copy-status')
        if (!status) {
          status = document.createElement('span')
          status.className = 'copy-status'
          status.setAttribute('aria-live', 'polite')
          button.parentElement.append(status)
        }
        return status
      }
      const fallback = (value, status) => {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.append(area)
        area.select()
        let copied = false
        try { copied = document.execCommand('copy') } catch (_) { copied = false }
        area.remove()
        status.textContent = copied ? 'Copied.' : 'Clipboard unavailable. Select text manually.'
        return copied
      }
      document.querySelectorAll('.copy').forEach((button) => {
        button.addEventListener('click', async () => {
          const block = button.parentElement.cloneNode(true)
          block.querySelector('.copy')?.remove()
          block.querySelector('.copy-status')?.remove()
          const value = block.textContent.trim()
          const status = statusFor(button)
          if (navigator.clipboard && window.isSecureContext) {
            try {
              await navigator.clipboard.writeText(value)
              status.textContent = 'Copied.'
              return
            } catch (_) {}
          }
          fallback(value, status)
        })
      })
    })()
  </script>
</body>
</html>
`
  return finalHtml
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = renderUserManual(readFileSync(mdPath, 'utf8'))
  writeFileSync(htmlPath, html, 'utf8')
  console.log(`Generated ${htmlPath} successfully (${html.length} bytes)`)
}
