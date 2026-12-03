export interface VisibleDistillCommandInput {
  sessionName: string
  title: string
  command: string[]
  env: Record<string, string | undefined>
  logPath: string
}

export function buildVisibleDistillTitle(workspaceId: string, scope: string, family: string): string {
  return `distill:${workspaceId || 'global'}:${scope || 'workspace'}:${family || 'manual'}`
}

export function buildVisibleDistillSessionName(workspaceId: string, scope: string): string {
  const workspacePart = slugForTmux(workspaceId || 'global')
  const scopePart = slugForTmux(scope || 'workspace')
  return `codorq-distill-${workspacePart}-${scopePart}`.slice(0, 80)
}

export function buildVisibleDistillTmuxCommand(input: VisibleDistillCommandInput): string[] {
  if (input.command.length === 0) {
    throw new Error('Visible distillation command requires at least one command token.')
  }

  // DREAM env keys are legacy aliases passed through for old distillation wrappers.
  const envExports = Object.entries(input.env)
    .filter(([key, value]) => /^CODORQ_(DISTILL|DREAM)_/.test(key) && typeof value === 'string')
    .map(([key, value]) => `export ${key}=${shellQuote(value ?? '')}`)
    .join('\n')
  const command = input.command.map(shellQuote).join(' ')
  const logPath = shellQuote(input.logPath)
  const title = shellQuote(input.title)
  const script = [
    `tmux select-pane -T ${title} 2>/dev/null || true`,
    `echo ${shellQuote(`[visible-distill] ${input.title}`)} | tee -a ${logPath}`,
    envExports,
    `${command} 2>&1 | tee -a ${logPath}`,
    'command_status=${pipestatus[1]}',
    `echo "[visible-distill] command exited $command_status" | tee -a ${logPath}`,
    'exit $command_status'
  ].filter(Boolean).join('\n')

  return [
    'tmux',
    'new-session',
    '-A',
    '-s',
    input.sessionName,
    '-n',
    'distill',
    `zsh -lc ${shellQuote(script)}`
  ]
}

function slugForTmux(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'default'
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
