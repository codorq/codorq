import type { MemoryService } from './service.js'
import { defaultTmuxRunner } from '../terminal/tmux-orchestrator.js'
import { readCodexFooterProfile } from '../../scripts/lib/codex-model.mjs'

type ObservationService = Pick<MemoryService,
  'getAgentInstanceByIdAsync' | 'getRuntimeSessionByIdAsync' |
  'resolveOwnedPaneTitleTargetAsync' | 'updateAgentInstanceAsync'>

function captureCurrentFooter(target: string): string | null {
  const result = defaultTmuxRunner(['capture-pane', '-p', '-J', '-e', '-t', target])
  // Never persist or return conversation content. Only the last visible rows are parsed.
  return result.status === 0 ? result.stdout.split('\n').slice(-8).join('\n') : null
}

/** Current native footer observation, independent of startup env and old rollout context. */
export async function refreshCodexModelFromPane(
  service: ObservationService,
  workspaceId: string,
  agentId: string,
  capture: (target: string) => string | null = captureCurrentFooter,
  expectedPaneId?: string
): Promise<boolean> {
  try {
    const agent = await service.getAgentInstanceByIdAsync(agentId)
    if (!agent || agent.family !== 'codex' || agent.workspaceId !== workspaceId ||
        !agent.isLive || !['active', 'idle'].includes(agent.status) || !agent.sessionId) return false
    const session = await service.getRuntimeSessionByIdAsync(agent.sessionId)
    if (!session || session.workspaceId !== workspaceId || session.agentId !== agentId ||
        session.status !== 'active' || !session.primaryPaneId) return false
    const ownership = { agentId, workspaceId, tmuxPaneId: session.primaryPaneId }
    const target = await service.resolveOwnedPaneTitleTargetAsync(ownership)
    if (!target || !/^%\d+$/.test(target) || (expectedPaneId && target !== expectedPaneId)) return false
    const profile = readCodexFooterProfile(capture(target))
    // Missing/unsupported/ambiguous evidence is unknown, never env/registry inference.
    // Retain the last known profile until a genuine new observation is available.
    if (!profile) return false
    if (agent.model === profile.model && agent.metadata?.effortLevel === profile.effortLevel &&
        agent.metadata?.modelSource === 'codex-native-footer') return false
    // Ownership can change while the async proof is resolving. Fence both that proof
    // and the exact session/metadata snapshot in the database write.
    if (await service.resolveOwnedPaneTitleTargetAsync(ownership) !== target) return false
    await service.updateAgentInstanceAsync({
      agentId,
      model: profile.model,
      effortLevel: profile.effortLevel,
      canonicalizeIdentityLabels: false,
      expectedState: { metadataJson: JSON.stringify(agent.metadata || {}), sessionId: agent.sessionId },
      metadata: { modelSource: 'codex-native-footer', modelObservedAt: new Date().toISOString() }
    })
    return true
  } catch {
    // Observation is best-effort; superseded evidence or unavailable tmux is no update.
    return false
  }
}
