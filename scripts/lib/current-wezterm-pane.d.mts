export interface CurrentWeztermPaneOptions {
  env?: Record<string, string | undefined>
  weztermBin?: string
  tmuxBin?: string
  tmuxPane?: string | null
  spawnSync?: (command: string, args: string[], options?: { encoding: string; timeout?: number }) => {
    status?: number | null
    stdout?: string | Buffer | null
  }
  ttyPath?: string | null
  readlinkSync?: (path: string) => string
}

export function resolveCurrentWeztermPane(options?: CurrentWeztermPaneOptions): string
export function resolveCurrentWeztermPaneTarget(options?: CurrentWeztermPaneOptions): {
  paneId: string
  tmuxSessionId: string
} | null
