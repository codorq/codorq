import type { TerminalTranscriptAuditSnapshot } from '../runtime/terminal-transcript-audit.js'
import type { PaneProcessEvidenceDiagnostic } from '../terminal/tmux-orchestrator.js'
import type { StoredContextUsage } from './context-measurement.js'
import type { TaskRecord } from './task-record-types.js'

export interface TerminalTranscriptAuditInput {
  workspaceId: string
  actorAgentId?: string
  targetAgentId?: string
  targetSessionId?: string
  lookbackMinutes?: number
  maxPanes?: number
  maxLinesPerPane?: number
  maxBytesPerPane?: number
  createTask?: boolean
}

export interface TerminalTranscriptAuditResult {
  snapshot: TerminalTranscriptAuditSnapshot
  supportReportMarkdown: string
  task?: TaskRecord
  selectedAnalyzerAgentId?: string
}

export interface TerminalBindingRecord {
  id: string
  workspaceId: string
  agentId: string
  sessionId?: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
  // Stable tmux pane identity (%N). Coordinates above are a mutable address for wake delivery;
  // this is what identifies the pane across pane close, insert and swap.
  tmuxPaneId?: string
  tmuxSocketPath?: string
  weztermWindowId?: string
  paneTitle?: string
  lastHeartbeatAt?: string
  status: 'live' | 'stale' | 'replaced' | 'transport_dead'
  replacedByAgentId?: string
  contextUsage?: StoredContextUsage
  createdAt: string
  updatedAt: string
}

export interface PaneOwnershipConflict {
  // null when the caller is a brand-new session that holds no identity yet (task 5ecd903c).
  conversationAgentId: string | null
  conversationDisplayName: string | null
  conversationSessionId: string | null
  paneOwnerAgentId: string
  paneOwnerDisplayName: string
  paneOwnerSessionId: string | null
  paneOwnerBindingStatus: TerminalBindingRecord['status']
  tmuxPaneId: string
  authoritativeAgentId: string
  message: string
}

export type IdentityContinuityRefusal = {
  ok: false
  reason: string
  conflict?: PaneOwnershipConflict
  diagnostic?: PaneProcessEvidenceDiagnostic
  recovery?:
    | {
        action: 'register_replacement_identity'
        registerExactlyOnce: true
        replacementForAgentId: string
        claimLeadIfMissing: boolean
        preserveAssignedTasks: true
        message: string
      }
    | {
        action: 'request_operator_takeover'
        requestCommand: string
        approvalPath: 'Cockpit'
        takeoverCommand: string
        message: string
      }
    | {
        action: 'restore_ancestry_evidence'
        message: string
      }
    | {
        action: 'resolve_legacy_pane_reservation'
        message: string
      }
}

export interface RuntimeSessionRecord {
  sessionId: string
  nativeSessionId?: string
  providerProcessSessionId?: string
  agentId: string
  workspaceId: string
  hostId: string
  hostMachineId?: string
  pid?: number
  processStartTime?: string
  status: 'active' | 'planned_offline' | 'detached' | 'dead'
  startedAt: string
  lastHeartbeatAt: string
  updatedAt: string
  projectPath?: string
  title?: string
  backend?: string
  model?: string
  effortLevel?: string
  effort?: string
  tmuxSessionName?: string
  primaryWindowIndex?: number
  primaryPaneId?: string
  lastVerifiedAt?: string
}

export interface PaneAgentResolution {
  ok: boolean
  workspaceId: string
  agentId?: string
  sessionId?: string
  family?: string
  displayName?: string
  reason?: string
  evidence?: string[]
  ambiguousAgentIds?: string[]
}
