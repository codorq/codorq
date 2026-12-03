/**
 * Wake delivery is verified against the pane: the injected text must be observable in a
 * capture after the paste, and the pane must visibly change after Enter. A tmux runner that
 * answers every capture-pane with an empty string therefore fails that verification and
 * records `delivery_failed` instead of `sent`, however healthy the rest of the fixture is.
 *
 * This emulates the minimum a live pane shows — a shell prompt, then a redraw once the
 * prompt is submitted — so a fixture exercises the real verification path instead of
 * weakening it. Returns null for arguments it does not model, letting a suite keep its own
 * handling for display-message, list-panes and the like.
 */
const CLAUDE_RULE = '─'.repeat(62)
const CLAUDE_FOOTER = [' [Claude Opus] · codorq', ' ⏵⏵ auto mode on (shift+tab to cycle)']

/**
 * A Claude Code screen: transcript, then the composer between two full-width rules, then the
 * status footer. A Claude routine wake is delivered only into a proven-empty composer of this
 * shape (task 4965d4c5), so a fixture that drives one must render it.
 */
export function claudeComposerCapture(composer: string[] = ['❯ '], transcript: string[] = ['⏺ Prior turn ended.', '']): string {
  return [...transcript, CLAUDE_RULE, ...composer, CLAUDE_RULE, ...CLAUDE_FOOTER, ''].join('\n')
}

/** Puts `composer` into the prompt row of a Claude screen and inserts rows above its composer. */
export function withClaudeComposer(screen: string, composer: string, rowsAbove: string[] = []): string {
  const lines = screen.split('\n')
  let prompt = -1
  lines.forEach((line, index) => { if (/^❯(?: |$)/.test(line)) prompt = index })
  if (prompt < 1) return screen
  return [...lines.slice(0, prompt - 1), ...rowsAbove, lines[prompt - 1], `❯ ${composer}`, ...lines.slice(prompt + 1)].join('\n')
}

/**
 * The composer of a Claude screen a suite renders itself: the pasted prompt shows in the prompt
 * row, Enter starts a turn that one capture shows as working, after which the turn has finished.
 */
export function createClaudeComposerState() {
  let composer = ''
  let submitted: string[] = []
  let working = 0
  return {
    render(screen: string): string {
      if (working > 0) {
        working--
        return withClaudeComposer(screen, composer, [...submitted, '✻ Working…'])
      }
      return withClaudeComposer(screen, composer, submitted.length ? [...submitted, '⏺ Done.', ''] : [])
    },
    paste(text: string) { composer = text },
    submit() {
      if (!composer) return
      submitted = [`> ${composer}`]
      working = 1
      composer = ''
    },
    reset() { composer = ''; submitted = []; working = 0 }
  }
}

export function createPaneCaptureStub(options: {
  codexTurnEvidence?: boolean
  /** With codexTurnEvidence: the submitted turn shows once, then finishes back to an idle composer. */
  codexTurnFinishes?: boolean
  /** Targets that run Claude Code: rendered as a Claude composer and reported out of copy mode. */
  claudeTargets?: boolean | ((target: string) => boolean)
} = {}) {
  const isClaudeTarget = (target: string) =>
    typeof options.claudeTargets === 'function' ? options.claudeTargets(target) : options.claudeTargets === true
  const workingCaptures = new Map<string, number>()
  const buffers = new Map<string, string>()
  const pastedText = new Map<string, string>()
  const submittedTargets = new Set<string>()
  const pastedTargets = new Set<string>()
  const captureCounts = new Map<string, number>()
  return (args: readonly string[]): { status: number; stdout: string; stderr: string } | null => {
    if (args[0] === 'set-buffer') buffers.set(args[2], args[args.length - 1])
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      const target = args[args.indexOf('-t') + 1]
      submittedTargets.add(target)
      if ((isClaudeTarget(target) || (options.codexTurnEvidence && options.codexTurnFinishes)) && pastedTargets.has(target)) workingCaptures.set(target, 1)
    }
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}') && isClaudeTarget(args[args.indexOf('-t') + 1] ?? '')) {
      return { status: 0, stdout: '0\n', stderr: '' }
    }
    if (args[0] === 'paste-buffer') {
      const target = args[args.indexOf('-t') + 1]
      if (target) {
        pastedTargets.add(target)
        pastedText.set(target, buffers.get(args[args.indexOf('-b') + 1]) ?? '')
        submittedTargets.delete(target)
        if (!captureCounts.has(target)) captureCounts.set(target, 0)
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1] ?? 'default'
      if (isClaudeTarget(target)) {
        // Idle composer, then the pasted prompt, then one capture of the started turn, after which
        // the turn has finished and the composer is empty again for the next wake.
        if (!pastedTargets.has(target)) return { status: 0, stdout: claudeComposerCapture(), stderr: '' }
        const pasted = pastedText.get(target) ?? ''
        if (!submittedTargets.has(target)) return { status: 0, stdout: claudeComposerCapture([`❯ ${pasted}`]), stderr: '' }
        const working = workingCaptures.get(target) ?? 0
        if (working > 0) {
          workingCaptures.set(target, working - 1)
          return { status: 0, stdout: claudeComposerCapture(['❯ '], [`> ${pasted}`, '✻ Working…']), stderr: '' }
        }
        return { status: 0, stdout: claudeComposerCapture(['❯ '], [`> ${pasted}`, '⏺ Done.', '']), stderr: '' }
      }
      // An idle agent pane shows its composer; lead attention requires a receptive one (task 1cf26b74).
      if (!pastedTargets.has(target)) return { status: 0, stdout: '› \n', stderr: '' }
      // Codex must show the actual buffer before Enter, then positive turn evidence.
      // Counting captures alone must never manufacture a submitted turn.
      if (options.codexTurnEvidence && options.codexTurnFinishes && submittedTargets.has(target)) {
        const working = workingCaptures.get(target) ?? 0
        if (working > 0) workingCaptures.set(target, working - 1)
        return { status: 0, stdout: working > 0 ? '• Working (0s • esc to interrupt)\n› \n' : '› \n', stderr: '' }
      }
      if (options.codexTurnEvidence) return { status: 0, stdout: submittedTargets.has(target)
        ? '• Working (0s • esc to interrupt)\n› \n'
        : `› ${pastedText.get(target) ?? ''}\n`, stderr: '' }
      const prior = captureCounts.get(target) ?? 0
      captureCounts.set(target, prior + 1)
      // Codex requires positive turn-start evidence rather than merely a changed composer. Its
      // live status row reads "Running …"; callers exercising Codex delivery opt into that
      // stricter capture while the default remains a settled generic provider redraw.
      const submittedTurn = options.codexTurnEvidence ? 'Running 1 command…' : `running command ${prior}`
      return { status: 0, stdout: prior === 0 ? '› \n' : `${submittedTurn}\n› \n`, stderr: '' }
    }
    return null
  }
}
