export interface ResolveCurrentTmuxPaneOptions {
  env?: Record<string, string | undefined>
  tmuxBin?: string
  psBin?: string
  spawnSync?: (command: string, args: string[], options?: { encoding: string; timeout?: number }) => {
    status?: number | null
    stdout?: string | Buffer | null
  }
  pid?: number
  ppid?: number
  allowMissingTmuxEnv?: boolean
}

export function resolveCurrentTmuxPane(options?: ResolveCurrentTmuxPaneOptions): string

export function resolveCurrentTmuxPaneEvidence(options?: ResolveCurrentTmuxPaneOptions): {
  paneId: string
  source: 'environment' | 'process-ancestry' | null
  reason: 'tmux_unavailable' | 'process_table_unavailable' | 'no_owned_pane' | null
}
