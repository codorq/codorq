import type { MemoryService } from '../../src/core/service.js'
import { IDENTITY_PANE_FORMAT, type AsyncTmuxRunner, type TmuxRunResult } from '../../src/terminal/tmux-orchestrator.js'

type Pane = { id: string; session: string; family: string; index: number; window?: number; rootPid?: number; providerPid?: number; socketPath?: string }

// Explicit positive process evidence for these unit fixtures. Only the test process and its
// driver are live PIDs, so they are the provider children; each declared pane gets its own
// virtual root (shell) PID. Commands/ancestry are injected, never native client processes.
// A pane exists only once a fixture declares it: nothing here answers for an undeclared pane.
export function providerProcessFixture(panes: Pane[] = []) {
  type Row = Pane & { window: number; rootPid: number; pid: number }
  const rows: Row[] = []
  let nextRoot = 790000
  const declare = (pane: Pane) => {
    const existing = rows.find(row => row.id === pane.id)
    if (existing) return void Object.assign(existing, pane, { window: pane.window ?? existing.window })
    rows.push({ ...pane, window: pane.window ?? 0, rootPid: pane.rootPid ?? nextRoot++, pid: pane.providerPid ?? (rows.length % 2 === 0 ? process.pid : process.ppid) })
  }
  panes.forEach(declare)
  let starting = 0
  return {
    get starting() { return starting > 0 },
    declare,
    /** The declared family of the pane a tmux target names (pane id or session:window.index). */
    familyOf(target: string): string | undefined {
      return rows.find(row => target === row.id || target === `${row.session}:${row.window}.${row.index}`)?.family
    },
    // Preselection is a separate read-only capture, never a call through a phaseful
    // paste/Enter recorder. Only explicitly declared, current fixture panes can answer.
    observationRunner(capture: (pane: Readonly<Pane>) => TmuxRunResult = () => ({ status: 0, stdout: '› \n', stderr: '' })): AsyncTmuxRunner {
      return async (args, options) => {
        const refused = { status: 1, stdout: '', stderr: 'undeclared or unavailable fixture observation' }
        const commandIndex = args[0] === '-S' ? 2 : 0
        if (options.signal.aborted || args[commandIndex] !== 'capture-pane' || !args.includes('-t')) return refused
        const target = args[args.indexOf('-t') + 1]
        const socket = args.includes('-S') ? args[args.indexOf('-S') + 1] : undefined
        const pane = rows.find(row => row.socketPath === socket &&
          (target === row.id || target === `${row.session}:${row.window}.${row.index}`))
        return pane ? capture(pane) : refused
      }
    },
    // Models a pane that has since closed: it disappears from every tmux and process answer.
    retire(id: string) {
      const at = rows.findIndex(pane => pane.id === id)
      if (at >= 0) rows.splice(at, 1)
    },
    configure(id: string, patch: Partial<Pick<Pane, 'family' | 'session' | 'index' | 'window'>>) {
      const pane = rows.find(pane => pane.id === id)
      if (!pane) throw new Error('Unknown fixture pane')
      Object.assign(pane, patch)
    },
    // Panes share the two live provider pids, so a lookup by a pane's root answers with that
    // pane's tree alone; otherwise another pane's family could be read for the same child pid.
    processLister: (pid?: number) => rows.filter(pane => pane.rootPid === pid).concat(rows.some(pane => pane.rootPid === pid) ? [] : rows).flatMap(pane => [
      { pid: pane.rootPid, ppid: 1, command: 'zsh' },
      { pid: pane.pid, ppid: pane.rootPid, command: pane.family }
    ]),
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z',
    evidence(args: readonly string[]) {
      if (args[0] === 'list-panes') return { status: 0, stderr: '', stdout: rows.map(pane =>
        args.includes(IDENTITY_PANE_FORMAT)
          ? `${pane.id}|${pane.window}|${pane.index}|${pane.rootPid}|0|${pane.session}\n`
          : `${pane.id}\t${pane.session}\t${pane.window}\t${pane.index}\tfixture\t/tmp\t${pane.family}\t${pane.rootPid}\t0\n`
      ).join('') }
      const target = args[args.indexOf('-t') + 1]
      const pane = rows.find(pane => target === pane.id || target === `${pane.session}:${pane.window}.${pane.index}`)
      if (args[0] === 'display-message' && pane) {
        if (args.includes('#{pane_id}|#{pane_pid}')) return { status: 0, stderr: '', stdout: `${pane.id}|${pane.rootPid}` }
        if (args.includes('#{pane_pid}')) return { status: 0, stderr: '', stdout: String(pane.rootPid) }
      }
      return null
    },
    // For suites whose own runner records or sequences tmux calls: the suite runner always runs.
    // Declared panes are the explicit topology, listed first and replacing any same-id row, so a
    // coordinate lookup resolves to them; the runner's other rows follow. A pane_pid lookup the
    // runner left unanswered falls back to the declared pane. Retire a pane to model it gone.
    merge(args: readonly string[], result: TmuxRunResult): TmuxRunResult {
      const evidence = this.evidence(args)
      if (!evidence) return result
      if (args[0] === 'list-panes') {
        const declared = new Set(rows.map(row => row.id))
        const own = result.status === 0 ? result.stdout.split('\n').filter(line => line && !declared.has(line.split(args.includes(IDENTITY_PANE_FORMAT) ? '|' : '\t')[0])) : []
        return { status: 0, stderr: '', stdout: evidence.stdout + own.map(line => `${line}\n`).join('') }
      }
      return result.status === 0 && result.stdout.trim() ? result : evidence
    },
    // A missing-pane delivery scenario still needs a legitimate earlier registration.
    // Show declared setup evidence only for those writes, then restore the scenario.
    bindStartup(service: MemoryService) {
      const start = service.startRuntimeSessionAsync.bind(service)
      service.startRuntimeSessionAsync = async input => {
        starting++
        try { return await start(input) }
        finally { starting-- }
      }
      const bind = service.createTerminalBinding.bind(service)
      service.createTerminalBinding = async input => {
        starting++
        try { return await bind(input) }
        finally { starting-- }
      }
    }
  }
}
