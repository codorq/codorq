import { spawnSync } from 'node:child_process'
import { resolveCurrentTmuxPane } from '../../scripts/lib/current-tmux-pane.mjs'

export interface ManualTmuxBinding {
  inTmux: boolean
  binding?: {
    backend: 'tmux'
    tmuxSessionName?: string
    primaryWindowIndex?: number
    primaryPaneId: string
  }
}

export type TmuxProbe = (
  command: string,
  args: string[],
  options: { encoding: 'utf-8'; timeout?: number }
) => { status?: number | null; stdout?: string | Buffer | null; error?: { code?: string } | null }

export function detectManualTmuxBinding(
  env: NodeJS.ProcessEnv = process.env,
  probe: TmuxProbe = spawnSync as TmuxProbe,
  allowMissingTmuxEnv = false
): ManualTmuxBinding {
  const primaryPaneId = resolveCurrentTmuxPane({ env, allowMissingTmuxEnv, spawnSync: (command, args, options) => probe(command, args, { encoding: 'utf-8', timeout: options?.timeout }) })
  if (!primaryPaneId) return { inTmux: false }

  const envSessionName = readNonEmpty(env.CODORQ_TMUX_SESSION_NAME) || readNonEmpty(env.TMUX_SESSION_NAME)
  const envWindowIndex = parseNonNegativeInt(env.CODORQ_TMUX_WINDOW_INDEX) ?? parseNonNegativeInt(env.TMUX_WINDOW_INDEX)
  const probed = (!envSessionName || envWindowIndex === undefined)
    ? probeCurrentPane(primaryPaneId, probe)
    : {}

  return {
    inTmux: true,
    binding: {
      backend: 'tmux',
      primaryPaneId,
      ...(envSessionName || probed.tmuxSessionName ? { tmuxSessionName: envSessionName || probed.tmuxSessionName } : {}),
      ...(envWindowIndex !== undefined || probed.primaryWindowIndex !== undefined
        ? { primaryWindowIndex: envWindowIndex ?? probed.primaryWindowIndex }
        : {})
    }
  }
}

function probeCurrentPane(primaryPaneId: string, probe: TmuxProbe): { tmuxSessionName?: string; primaryWindowIndex?: number } {
  try {
    const session = probe('tmux', ['display-message', '-p', '-t', primaryPaneId, '#S'], { encoding: 'utf-8', timeout: 2000 })
    const window = probe('tmux', ['display-message', '-p', '-t', primaryPaneId, '#I'], { encoding: 'utf-8', timeout: 2000 })
    if (session.error || window.error || (session.status ?? 1) !== 0 || (window.status ?? 1) !== 0) return {}
    const sessionName = String(session.stdout || '').replace(/\n$/, '')
    const windowIndexRaw = String(window.stdout || '').replace(/\n$/, '')
    if (!sessionName || /[\x00-\x1f\x7f]/.test(sessionName) || !/^\d+$/.test(windowIndexRaw)) return {}
    const windowIndex = parseNonNegativeInt(windowIndexRaw)
    return {
      ...(readNonEmpty(sessionName) ? { tmuxSessionName: sessionName } : {}),
      ...(windowIndex !== undefined ? { primaryWindowIndex: windowIndex } : {})
    }
  } catch {
    return {}
  }
}

function readNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (!/^\d+$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}
