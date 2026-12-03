import { readFileSync } from 'node:fs'
import { parseOpenCodeTuiComposer } from '../../src/terminal/tmux-orchestrator.js'

// Emulates the native OpenCode TUI after a paste (task 611ce507). The generic pane stub renders a
// prompt-glyph input line, which the OpenCode box never shows; tests that swapped it in after the
// paste therefore never exercised the native insertion verifier. This keeps the real box geometry:
// pasted text is appended to whatever the box already held, and a submit key turns the screen into
// the captured busy frame.

export function openCodeFixture(name: string): string {
  return readFileSync(new URL(`../fixtures/opencode-tui/${name}.txt`, import.meta.url), 'utf8')
}

const BORDER = /^(\s*)┃/
const BOTTOM = /^\s*╹▀/

// Replaces the typed rows of the box in `screen` with `text`, keeping the border, the separator and
// the model indicator row exactly as the fixture drew them.
export function renderOpenCodeBox(screen: string, text: string): string {
  const lines = screen.split('\n')
  const bottom = lines.findIndex((line) => BOTTOM.test(line))
  if (bottom < 1) throw new Error('fixture has no OpenCode input box')
  let top = bottom - 1
  while (top - 1 >= 0 && BORDER.test(lines[top - 1])) top--
  const indent = BORDER.exec(lines[bottom - 1])?.[1] ?? '  '
  const model = lines[bottom - 1]
  const typed = text ? [`${indent}┃`, `${indent}┃  ${text}`] : [`${indent}┃`]
  return [...lines.slice(0, top), ...typed, `${indent}┃`, model, ...lines.slice(bottom)].join('\n')
}

export function createOpenCodeNativePane(options: {
  screen: () => string
  busyScreen?: string
  // Called with the box text after each paste; return a different text to model an operator edit.
  afterPaste?: (box: string) => string
  // When false, a submit key leaves the box untouched (a TUI that ignored the key).
  acceptsSubmit?: boolean
  // What a submit key shows: the running-turn frame (default), an emptied box, or an emptied box
  // with the given transcript text above it.
  afterSubmit?: 'busy' | 'cleared' | { transcript: string }
}) {
  const buffers = new Map<string, string>()
  let box: string | null = null
  let submitted = false
  return (args: readonly string[]): { status: number; stdout: string; stderr: string } | null => {
    if (args[0] === 'set-buffer') {
      buffers.set(args[2], args[args.length - 1])
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'paste-buffer') {
      const prior = box ?? parseOpenCodeTuiComposer(options.screen().split('\n')).typed ?? ''
      const pasted = buffers.get(args[args.indexOf('-b') + 1]) ?? ''
      box = prior ? `${prior} ${pasted}` : pasted
      if (options.afterPaste) box = options.afterPaste(box)
      submitted = false
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      if (box !== null && options.acceptsSubmit !== false) submitted = true
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'capture-pane' && box !== null) {
      if (!submitted) return { status: 0, stdout: renderOpenCodeBox(options.screen(), box), stderr: '' }
      const after = options.afterSubmit ?? 'busy'
      const emptied = renderOpenCodeBox(options.screen(), '')
      const stdout = after === 'busy' ? (options.busyScreen ?? openCodeFixture('busy'))
        : after === 'cleared' ? emptied
        : `${after.transcript}\n\n${emptied}`
      return { status: 0, stdout, stderr: '' }
    }
    return null
  }
}
