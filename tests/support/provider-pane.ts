import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../../src/terminal/tmux-orchestrator.js'

// Positive runtime fixtures supply actual process provenance rather than relying on a missing
// tmux snapshot to bypass verification. The process is virtual provider evidence, never a client launch.
export function providerPane(pane: string, family: string, session: string, window = 0, index = 0) {
  const started = new Date().toISOString()
  const tmuxRunner: TmuxRunner = args => ({ status: 0, stderr: '', stdout: args[0] === 'list-panes'
    ? args.includes(IDENTITY_PANE_FORMAT) ? `${pane}|${window}|${index}|${process.pid}|0|${session}\n`
      : `${pane}\t${session}\t${window}\t${index}\tfixture\t/tmp\t${family}\t${process.pid}\t0\n`
    : args.includes('#{pane_pid}') ? String(process.pid) : '' })
  return { tmuxRunner, processLister: () => [{ pid: process.pid, ppid: 1, command: family }], processStartTimeReader: () => started }
}
