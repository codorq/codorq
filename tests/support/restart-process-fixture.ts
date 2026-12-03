import { beforeEach } from 'node:test'
import { MemoryService } from '../../src/core/service.js'
import type { PaneProcessLister, TmuxRunner } from '../../src/terminal/tmux-orchestrator.js'

type Pane = { paneId: string; paneIndex: number; family: string; providerPid?: number }
const fixtures = new WeakMap<TmuxRunner, PaneProcessLister>()

export const restartPaneRootPid = (paneIndex: number) => 910000 + paneIndex

export function registerRestartProcessFixture(runner: TmuxRunner, panes: () => Pane[]) {
  // Each queried shell root has exactly one provider child. A fixture may distinguish its live
  // parent before launch from the live test PID after launch; these are injected topology rows.
  // The original process-generation assertions still run; no Node command
  // is accepted as provider evidence and undeclared/moved panes have no retained topology.
  fixtures.set(runner, (rootPid?: number) => panes()
    .filter(pane => rootPid === undefined || restartPaneRootPid(pane.paneIndex) === rootPid)
    .flatMap(pane => [
      { pid: restartPaneRootPid(pane.paneIndex), ppid: 1, command: 'bash' },
      { pid: pane.providerPid ?? process.pid, ppid: restartPaneRootPid(pane.paneIndex), command: pane.family }
    ]))
}

export function installRestartProcessFixtures() {
  // Web boot/routes construct their own services and expose only the runner test seam.
  // Attach raw process dependencies only to an exactly registered fixture runner, then call
  // the original dependency builder. The real provenance, liveness and generation guards run.
  // TestContext owns restoration; unrelated services/runners retain their original options.
  beforeEach(t => {
    if (!('mock' in t)) throw new Error('restart process fixtures require a TestContext')
    const prototype = MemoryService.prototype as any
    const original = prototype.sessionsDeps
    t.mock.method(prototype, 'sessionsDeps', function (this: MemoryService) {
      const options = (this as any).options
      const processLister = fixtures.get(options.tmuxRunner)
      if (processLister) {
        options.processLister = processLister
        options.processStartTimeReader = () => '2026-10-03T00:00:00.000Z'
      }
      return original.call(this)
    })
  })
}
