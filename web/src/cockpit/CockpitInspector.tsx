import type { TabId } from '../types'
import type { AttentionSignal, SelectedEntity } from './types'
import { TaskInspectorPanel } from './inspector/TaskInspectorPanel'
import { AgentInspectorPanel } from './inspector/AgentInspectorPanel'
import { ReviewFindingInspectorPanel } from './inspector/ReviewFindingInspectorPanel'
import { QaResultInspectorPanel } from './inspector/QaResultInspectorPanel'
import { navigationTarget, primaryActionNavigation } from './signal-routing'
import { selectedEntityTaskId } from './task-reference'
import { ArtifactRefList } from './ArtifactRefList'

type Props = {
  namespace: string
  selectedEntity: SelectedEntity
  selectedSignal?: AttentionSignal | null
  onClose: () => void
  onNavigate?: (tab: TabId, route?: string, params?: URLSearchParams) => void
  onOpenWorkspace?: (workspaceId: string) => void
}

function fallbackTabForSignal(signal: AttentionSignal | null | undefined): TabId {
  if (!signal) return 'home'
  if (signal.subject.kind === 'agent') return 'agents'
  if (signal.subject.kind === 'channel') return 'messages'
  if (signal.subject.kind === 'review' || signal.subject.kind === 'qa') return 'review'
  return 'tasks'
}

function SignalActionRail({
  signal,
  selectedEntity,
  onNavigate,
  onOpenWorkspace
}: {
  signal?: AttentionSignal | null
  selectedEntity: SelectedEntity
  onNavigate?: (tab: TabId, route?: string, params?: URLSearchParams) => void
  onOpenWorkspace?: (workspaceId: string) => void
}) {
  if (!signal && !selectedEntity) return null
  const workspaceId = signal?.workspaceId || selectedEntity?.workspaceId
  const primaryLabel = signal?.subject.kind === 'task'
    ? 'Open in Tasks'
    : signal?.primaryAction?.label || (
        selectedEntity?.kind === 'task'
          ? 'Open in Tasks'
          : selectedEntity?.kind === 'agent'
            ? 'Open Agents'
            : selectedEntity?.kind === 'channel'
              ? 'Open Messages'
              : selectedEntity?.kind === 'review' || selectedEntity?.kind === 'qa'
                ? 'Open Review / QA'
                : 'Open Tasks'
      )
  const openPrimary = () => {
    const fallback = fallbackTabForSignal(signal)
    const target = navigationTarget(primaryActionNavigation(signal, fallback, selectedEntity))
    onNavigate?.(target.tab, target.route, target.params)
  }

  return (
    <div className="cockpit-signal-action-rail">
      <div className="cockpit-signal-action-copy">
        <span className="muted">{signal ? signal.category.replaceAll('_', ' ') : selectedEntity?.kind}</span>
        <strong>{signal?.subject.label || selectedEntity?.label || selectedEntity?.id}</strong>
        {signal?.reason && <p>{signal.reason}</p>}
      </div>
      <div className="cockpit-signal-action-buttons">
        <button className="primary compact" data-route-focus-key={`signal-action:${signal?.id || selectedEntity?.id}`} onClick={openPrimary}>{primaryLabel}</button>
        {workspaceId && (
          <button className="secondary compact" onClick={() => onOpenWorkspace?.(workspaceId)}>
            Open workspace
          </button>
        )}
      </div>
    </div>
  )
}

export function CockpitInspector({ namespace, selectedEntity, selectedSignal, onClose, onNavigate, onOpenWorkspace }: Props) {
  if (!selectedEntity) {
    return (
      <div className="cockpit-inspector">
        <div className="cockpit-pane-head">
          <h4>Inspector</h4>
        </div>
        <p className="muted cockpit-empty">
          Select a signal, event, or workspace row to inspect.
        </p>
      </div>
    )
  }

  const relatedTaskId = selectedEntityTaskId(selectedEntity)

  return (
    <div
      className="cockpit-inspector"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="cockpit-pane-head">
        <h4>Inspector</h4>
        <div className="cockpit-pane-head-meta">
          <button className="cockpit-icon-btn" onClick={onClose} title="Close">✕</button>
        </div>
      </div>

      <SignalActionRail
        signal={selectedSignal}
        selectedEntity={selectedEntity}
        onNavigate={onNavigate}
        onOpenWorkspace={onOpenWorkspace}
      />

      {selectedEntity.kind === 'task' && (
        <>
          {selectedEntity.artifactRefs !== undefined && (
            <ArtifactRefList refs={selectedEntity.artifactRefs} />
          )}
          <TaskInspectorPanel
            namespace={namespace}
            taskId={selectedEntity.id}
            workspaceId={selectedEntity.workspaceId}
          />
        </>
      )}

      {selectedEntity.kind === 'agent' && (
        <>
          <AgentInspectorPanel
            agentId={selectedEntity.id}
            workspaceId={selectedEntity.workspaceId}
            onOpenConversation={onNavigate
              ? (agentId) => onNavigate('agents', `agents/conversation/${encodeURIComponent(agentId)}`)
              : undefined}
          />
          {onNavigate && (
            <div className="cockpit-inspector-actions">
              <button onClick={() => onNavigate('agents')}>Open in Agents tab</button>
            </div>
          )}
        </>
      )}

      {selectedEntity.kind === 'channel' && (
        <div className="cockpit-inspector-panel">
          <div className="cockpit-pane-head"><h4>Channel</h4></div>
          <dl className="cockpit-inspector-dl">
            <dt className="muted">Topic</dt>
            <dd><code className="cockpit-mono-small">{selectedEntity.id}</code></dd>
            <dt className="muted">Workspace</dt>
            <dd>{selectedEntity.workspaceId ?? '—'}</dd>
          </dl>
          {onNavigate && (
            <div className="cockpit-inspector-actions">
              <button onClick={() => onNavigate('messages')}>Open in Messages</button>
            </div>
          )}
        </div>
      )}

      {selectedEntity.kind === 'review' && (
        <ReviewFindingInspectorPanel
          findingId={selectedEntity.id}
          workspaceId={selectedEntity.workspaceId}
          taskId={selectedEntity.taskId}
        />
      )}

      {selectedEntity.kind === 'qa' && (
        <QaResultInspectorPanel
          resultId={selectedEntity.id}
          workspaceId={selectedEntity.workspaceId}
          taskId={selectedEntity.taskId}
        />
      )}

      {selectedEntity.kind !== 'task' && relatedTaskId && (
        <TaskInspectorPanel
          namespace={namespace}
          taskId={relatedTaskId}
          workspaceId={selectedEntity.workspaceId}
        />
      )}
    </div>
  )
}
