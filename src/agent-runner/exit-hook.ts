export type ExitReason = 'exit' | 'crash' | 'rotate' | 'operator' | 'unknown'

export interface AgentExitHookOptions {
  agentId: string
  reason?: ExitReason
  signals?: NodeJS.Signals[]
  onError?: (error: unknown) => void
  unregister: (input: { agentId: string; reason: ExitReason }) => unknown | Promise<unknown>
}

export interface AgentExitHookHandle {
  fire: (reason?: ExitReason) => Promise<void>
  dispose: () => void
}

const DEFAULT_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

export function installAgentExitHook(opts: AgentExitHookOptions): AgentExitHookHandle {
  const signals = opts.signals && opts.signals.length > 0 ? opts.signals : DEFAULT_SIGNALS
  let fired = false

  const fire = async (reason?: ExitReason) => {
    if (fired) return
    fired = true
    try {
      await opts.unregister({ agentId: opts.agentId, reason: reason ?? opts.reason ?? 'exit' })
    } catch (error) {
      opts.onError?.(error)
    }
  }

  const signalHandler = (signal: NodeJS.Signals) => {
    const reason: ExitReason = signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP' ? 'exit' : 'crash'
    void fire(reason)
  }

  const beforeExitHandler = () => { void fire('exit') }

  for (const signal of signals) process.on(signal, signalHandler)
  process.on('beforeExit', beforeExitHandler)

  return {
    fire,
    dispose: () => {
      for (const signal of signals) process.off(signal, signalHandler)
      process.off('beforeExit', beforeExitHandler)
    }
  }
}
