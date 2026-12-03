import type { RosterDraft, WorkspaceDraft } from './wizard-state'

export type LaunchBinding = {
  id: string
  workspaceId: string
  agentId: string
  tmuxSessionName: string
  tmuxWindowIndex: number
  tmuxPaneIndex: number
  weztermWindowId?: string | null
  paneTitle?: string
  status?: string
}

export type LaunchSuccess = {
  ok: true
  workspaceId: string
  bindings: LaunchBinding[]
  degraded: 'tmux-only' | null
  warnings: string[]
}

export type LaunchFailure =
  | { ok: false; kind: 'tmux-not-installed'; message: string }
  | { ok: false; kind: 'validation'; message: string }
  | { ok: false; kind: 'unknown'; message: string; status: number }

export type LaunchResult = LaunchSuccess | LaunchFailure

export type LaunchInput = {
  workspace: WorkspaceDraft & { id?: string }
  roster: ReadonlyArray<RosterDraft>
  launchMode: 'now' | 'on-demand'
}

export function buildLaunchPayload(input: LaunchInput): Record<string, unknown> {
  return {
    workspace: {
      id: input.workspace.id,
      title: input.workspace.title.trim(),
      primaryPath: input.workspace.primaryPath.trim(),
      // The launch route forwards this object to workspace upsert, whose durable
      // contract requires the complete path list even for a single-path workspace.
      paths: [input.workspace.primaryPath.trim()],
      namespace: input.workspace.namespace.trim(),
      worktreeStrategy: input.workspace.worktreeStrategy.trim() || undefined
    },
    roster: input.roster.map(row => ({
      family: row.family,
      model: row.model.trim() || undefined,
      role: row.role,
      displayName: row.displayName.trim(),
      startupPrompt: row.startupPrompt.trim() || undefined,
      openImmediately: row.openImmediately || undefined
    })),
    launchMode: input.launchMode
  }
}

export async function launchWorkspace(
  input: LaunchInput,
  fetchImpl: typeof fetch = fetch
): Promise<LaunchResult> {
  let response: Response
  try {
    response = await fetchImpl('/api/workspace-launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildLaunchPayload(input))
    })
  } catch (err) {
    return {
      ok: false,
      kind: 'unknown',
      message: err instanceof Error ? err.message : String(err),
      status: 0
    }
  }

  const text = await response.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { error: text }
  }

  if (response.ok) {
    return {
      ok: true,
      workspaceId: String(body?.workspaceId || ''),
      bindings: Array.isArray(body?.bindings) ? body.bindings : [],
      degraded: body?.degraded === 'tmux-only' ? 'tmux-only' : null,
      warnings: Array.isArray(body?.warnings) ? body.warnings : []
    }
  }

  if (response.status === 503 && body?.code === 'TMUX_NOT_INSTALLED') {
    return { ok: false, kind: 'tmux-not-installed', message: body.error || 'tmux not installed' }
  }
  if (response.status === 400) {
    return { ok: false, kind: 'validation', message: body?.error || 'invalid request' }
  }
  return {
    ok: false,
    kind: 'unknown',
    message: body?.error || `HTTP ${response.status}`,
    status: response.status
  }
}
