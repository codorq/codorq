export const LAUNCH_FAMILIES = ['claude', 'codex', 'antigravity', 'opencode'] as const
export type LaunchFamily = (typeof LAUNCH_FAMILIES)[number]

export const LAUNCH_ROLES = ['dev', 'maintenance_dev', 'docs_dev', 'backend_dev', 'frontend_dev', 'reviewer', 'qa', 'lead'] as const
export type LaunchRole = (typeof LAUNCH_ROLES)[number]

export const SELECTABLE_LAUNCH_ROLES: readonly LaunchRole[] =
  ['dev', 'maintenance_dev', 'docs_dev', 'backend_dev', 'frontend_dev', 'reviewer', 'qa', 'lead']

export const DEFAULT_LAUNCH_ROLE: LaunchRole = 'dev'

export type RosterDraft = {
  family: LaunchFamily
  model: string
  role: LaunchRole
  displayName: string
  startupPrompt: string
  openImmediately: boolean
}

export type WorkspaceDraft = {
  title: string
  primaryPath: string
  namespace: string
  worktreeStrategy: string
}

export function emptyWorkspaceDraft(): WorkspaceDraft {
  return { title: '', primaryPath: '', namespace: 'work', worktreeStrategy: 'shared' }
}

export function emptyRosterRow(): RosterDraft {
  return {
    family: 'claude',
    model: '',
    role: DEFAULT_LAUNCH_ROLE,
    displayName: '',
    startupPrompt: '',
    openImmediately: false
  }
}

export function duplicateDisplayNames(roster: ReadonlyArray<RosterDraft>): string[] {
  const counts = new Map<string, number>()
  for (const row of roster) {
    const name = row.displayName.trim()
    if (!name) continue
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  const dupes: string[] = []
  for (const [name, count] of counts) {
    if (count > 1) dupes.push(name)
  }
  return dupes
}

export function workspaceStepErrors(ws: WorkspaceDraft): string[] {
  const errs: string[] = []
  if (!ws.title.trim()) errs.push('Workspace title is required.')
  if (!ws.primaryPath.trim()) errs.push('Primary path is required.')
  if (!ws.namespace.trim()) errs.push('Namespace is required.')
  return errs
}

export function rosterStepErrors(roster: ReadonlyArray<RosterDraft>): string[] {
  const errs: string[] = []
  if (roster.length === 0) {
    errs.push('Add at least one agent to the roster.')
    return errs
  }
  const missingName = roster.findIndex(r => !r.displayName.trim())
  if (missingName >= 0) errs.push(`Roster row ${missingName + 1} needs a display name.`)
  const dupes = duplicateDisplayNames(roster)
  if (dupes.length > 0) errs.push(`Duplicate display name(s): ${dupes.join(', ')}.`)
  return errs
}

export function canLaunch(ws: WorkspaceDraft, roster: ReadonlyArray<RosterDraft>): boolean {
  return workspaceStepErrors(ws).length === 0 && rosterStepErrors(roster).length === 0
}
