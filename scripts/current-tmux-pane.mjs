import { spawnSync } from 'node:child_process'
import { resolveCurrentTmuxPaneEvidence } from './lib/current-tmux-pane.mjs'

const RECOVERY = {
  tmux_unavailable: 'tmux did not answer list-panes from this process. Run this probe where the tmux server is reachable.',
  process_table_unavailable: 'This process cannot read its parent chain (ps is denied, as in agent sandboxes), so no pane can be proven. Do not substitute `tmux display-message`: it reports the focused client pane. Retry this same own-pane probe or the exact serving identity-proof-mint recovery command with scoped native approval for process inspection. An environment value alone is not proof and a helper miss never authorizes a duplicate registration.',
  no_owned_pane: 'No tmux pane is an ancestor of this process. The tool shell may run outside its agent pane (for example through a shared Codex daemon). This helper does not authorize registration or replacement. If startup already registered your exact own identity, follow its serving in-pane identity-proof-mint recovery command; the mint validates ancestry. Otherwise restore process-owned pane evidence. Manual Codorq Codex panes use codex --no-daemon, including the first, but this flag alone does not prove tool-executor ownership or fix an explicit-flag failure. Record the actual client/tool ancestry and compare a genuinely fresh launch with an existing-thread resume while preserving running work and the shared daemon.'
}

const evidence = resolveCurrentTmuxPaneEvidence({ spawnSync, allowMissingTmuxEnv: true })
console.log(JSON.stringify(evidence.paneId
  ? { primaryPaneId: evidence.paneId, source: evidence.source }
  : { primaryPaneId: null, source: null, reason: evidence.reason, recovery: RECOVERY[evidence.reason] }))
if (!evidence.paneId) process.exitCode = 1
