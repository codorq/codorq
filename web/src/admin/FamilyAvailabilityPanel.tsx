// React is imported explicitly so this panel can be mounted in node:test through tsx, which
// resolves the root tsconfig and its classic JSX runtime (same reason as ReleaseHierarchyList).
import * as React from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { fetchJson } from '../utils'
import { WorkspaceListNotice, type WorkspaceListState } from './WorkspaceListNotice'

import type { GlobalFamilyAvailabilityRow, FamilyAvailabilityRow, FamilyAvailabilityView } from './family-availability-types.js'
export type { GlobalFamilyAvailabilityRow, FamilyAvailabilityRow, FamilyAvailabilityView } from './family-availability-types.js'

/**
 * What a row means, in one place, because "disabled" alone does not say who decided it or what it
 * stops. Kept as a pure function so the wording is testable without mounting the panel.
 */
export function describeAvailability(row: FamilyAvailabilityRow, globalEnabled: boolean = true): string {
  if (!globalEnabled || row.source === 'global') {
    const who = row.updatedBy ? ` Set by ${row.updatedBy}.` : ''
    const why = row.reason ? ` Reason: ${row.reason}` : ''
    return `Disabled globally by operator policy — global disable is authoritative.${who}${why}`
  }
  if (row.configured === 'enabled') {
    const who = row.updatedBy ? ` Set by ${row.updatedBy}.` : ''
    const why = row.reason ? ` Reason: ${row.reason}` : ''
    return `Explicitly enabled for this workspace by operator policy.${who}${why}`
  }
  if (row.effective === 'enabled') {
    return 'Available for autonomous dispatch. No workspace override; inherited from the default.'
  }
  const who = row.updatedBy ? ` Set by ${row.updatedBy}.` : ''
  const why = row.reason ? ` Reason: ${row.reason}` : ''
  return `Disabled for this workspace by operator policy — this is configuration, not a provider incident.${who}${why}`
}

/** The `until` value is stored and echoed back, but nothing compares it against the clock. */
export function describeUntil(row: FamilyAvailabilityRow): string | null {
  if (!row.until) return null
  return row.untilEnforced === true
    ? `Scheduled to lift at ${row.until}.`
    : `Operator note "${row.until}" — not enforced: nothing lifts this automatically, so it stays until resumed here.`
}

type Props = {
  workspaces: Array<{ id: string; title: string }>
  workspacesState: WorkspaceListState
  selectedWorkspaceId?: string
}

export function FamilyAvailabilityPanel({ workspaces, workspacesState, selectedWorkspaceId }: Props) {
  const [workspaceId, setWorkspaceId] = useState<string>(selectedWorkspaceId || '')
  const [view, setView] = useState<FamilyAvailabilityView | null>(null)
  // Busy from the first render when there is a workspace to load, so the panel never shows an empty
  // frame that reads as "no families configured" while the request is still in flight.
  const [busy, setBusy] = useState<boolean>(Boolean(selectedWorkspaceId))
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [reasonDraft, setReasonDraft] = useState<Record<string, string>>({})
  const [globalReasonDraft, setGlobalReasonDraft] = useState<Record<string, string>>({})

  const targetAvailable = Boolean(workspaceId && workspaces.some(ws => ws.id === workspaceId))
  const targetState = useRef({ workspaceId, available: targetAvailable, generation: 0 })
  const targetRef = useRef(workspaceId)
  const mutationGeneration = useRef(0)
  useLayoutEffect(() => {
    const previous = targetState.current
    if (previous.workspaceId !== workspaceId || previous.available !== targetAvailable) {
      targetState.current = { workspaceId, available: targetAvailable, generation: previous.generation + 1 }
    }
    targetRef.current = workspaceId
  }, [workspaceId, targetAvailable])

  const onSelectWorkspace = (nextWorkspaceId: string) => {
    if (nextWorkspaceId === workspaceId) return
    setWorkspaceId(nextWorkspaceId)
    setBusy(true)
    setError(null)
    setMessage(null)
  }

  const [reloadIndex, setReloadIndex] = useState(0)

  const reloadWorkspace = () => {
    setReloadIndex((prev) => prev + 1)
  }

  useEffect(() => {
    if (!workspaceId || !targetAvailable) {
      setBusy(false)
      setPendingKey(null)
      setView(null)
      return
    }
    let cancelled = false
    const targetGeneration = targetState.current.generation
    const current = () => !cancelled && targetGeneration === targetState.current.generation
    setBusy(true)
    setError(null)
    fetchJson<FamilyAvailabilityView>(`/api/admin/agent-family-availability?workspaceId=${encodeURIComponent(workspaceId)}`)
      .then((loaded) => {
        if (!current()) return
        if (loaded.workspaceId !== workspaceId) throw new Error('Loaded availability does not match the selected workspace.')
        setView(loaded)
      })
      .catch((err) => {
        if (!current()) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (current()) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [workspaceId, targetAvailable, reloadIndex])

  const applyWorkspace = async (family: string, next: 'inherit' | 'enabled' | 'disabled', targetWorkspaceId: string) => {
    if (busy || pendingKey !== null) return
    if (!targetAvailable || !view || view.workspaceId !== targetWorkspaceId || workspaceId !== targetWorkspaceId) return
    const operation = ++mutationGeneration.current
    const generation = targetState.current.generation
    const current = () => mutationGeneration.current === operation && targetState.current.generation === generation && targetRef.current === targetWorkspaceId
    setPendingKey(`ws-${family}`)
    setError(null)
    setMessage(null)
    try {
      await fetchJson('/api/agent-family-policy', {
        method: 'POST',
        headers: { 'x-operator-authority': 'true' },
        body: {
          scope: 'workspace',
          workspaceId: targetWorkspaceId,
          family,
          mode: next,
          reason: next === 'disabled' ? (reasonDraft[family]?.trim() || undefined) : undefined,
          updatedBy: 'admin'
        }
      })
      if (!current()) return
      const reloaded = await fetchJson<FamilyAvailabilityView>(
        `/api/admin/agent-family-availability?workspaceId=${encodeURIComponent(targetWorkspaceId)}`
      )
      if (!current()) return
      if (reloaded.workspaceId !== targetWorkspaceId) throw new Error('Reloaded availability does not match the selected workspace.')
      setView(reloaded)
      if (next === 'disabled') {
        setMessage(`${family} disabled for this workspace. Autonomous dispatch stops for future work; anything already running is untouched.`)
      } else if (next === 'enabled') {
        setMessage(`${family} explicitly enabled for this workspace.`)
      } else {
        setMessage(`${family} returned to inherit. It becomes eligible again on the next dispatch tick.`)
      }
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setPendingKey(null)
    }
  }

  const applyGlobal = async (family: string, nextEnabled: boolean) => {
    if (pendingKey !== null || busy) return
    const targetWorkspaceId = workspaceId
    const operation = ++mutationGeneration.current
    const generation = targetState.current.generation
    const current = () => mutationGeneration.current === operation && targetState.current.generation === generation && targetRef.current === targetWorkspaceId
    setPendingKey(`global-${family}`)
    setError(null)
    setMessage(null)
    try {
      await fetchJson('/api/agent-family-policy', {
        method: 'POST',
        headers: { 'x-operator-authority': 'true' },
        body: {
          scope: 'global',
          family,
          enabled: nextEnabled,
          reason: !nextEnabled ? (globalReasonDraft[family]?.trim() || undefined) : undefined,
          updatedBy: 'admin'
        }
      })
      if (!current()) return
      if (targetWorkspaceId) {
        const reloaded = await fetchJson<FamilyAvailabilityView>(
          `/api/admin/agent-family-availability?workspaceId=${encodeURIComponent(targetWorkspaceId)}`
        )
        if (!current()) return
        if (reloaded.workspaceId !== targetWorkspaceId) throw new Error('Reloaded availability does not match the selected workspace.')
        setView(reloaded)
      }
      if (nextEnabled) {
        setMessage(`${family} enabled globally. Workspaces will follow their configured overrides or default.`)
      } else {
        setMessage(`${family} disabled globally. Global disable outranks workspace overrides across all workspaces.`)
      }
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setPendingKey(null)
    }
  }

  const isWorkspaceReady = Boolean(targetAvailable && !busy && view && view.workspaceId === workspaceId)

  const globalEntries: GlobalFamilyAvailabilityRow[] = view?.globalFamilies || (view?.global
    ? Object.values(view.global).map((g) => ({
        family: g.family,
        enabled: g.enabled,
        configured: g.enabled ? 'enabled' : 'disabled',
        reason: g.reason,
        updatedAt: g.updatedAt,
        updatedBy: g.updatedBy
      }))
    : [])

  return (
    <section className="family-availability-panel" aria-labelledby="family-availability-heading">
      <h3 id="family-availability-heading">Agent family availability</h3>
      <p className="muted">
        Which agent families the scheduler may dispatch to. A change affects <strong>future autonomous
        dispatch only</strong> — it never stops work an agent is already doing, and it never
        unregisters a live agent. Workspace target selection is independent after Settings opens; global scope: {selectedWorkspaceId || 'all workspaces'}.
      </p>
      {isWorkspaceReady && view && view.globalScopeSupported && (
        <p className="muted" role="note">
          Global disabled is authoritative across all workspaces. Workspace overrides can further restrict,
          but cannot enable a globally disabled family. Changes affect future autonomous dispatch rather
          than killing active work.
        </p>
      )}
      {isWorkspaceReady && view && !view.globalScopeSupported && (
        <p className="muted" role="note">
          There is no global scope in this build: the workspace setting is authoritative today. When a
          global policy is added, a global disable will outrank these and a workspace will only be
          able to restrict further, never to re-enable.
        </p>
      )}

      {error && <p className="danger-text" role="alert">{error}</p>}
      {message && <p className="muted" role="status">{message}</p>}

      {isWorkspaceReady && view && view.globalScopeSupported && globalEntries.length > 0 && (
        <div className="family-availability-global-section">
          <h4>Global family policy (all workspaces)</h4>
          <div className="admin-table-scroll" role="region" aria-label="Global family availability" tabIndex={0}>
            <table className="family-availability-table">
              <thead>
                <tr>
                  <th scope="col">Family</th>
                  <th scope="col">Configured</th>
                  <th scope="col">What it means</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {globalEntries.map((grow) => {
                  const pending = pendingKey === `global-${grow.family}`
                  const globalDisabled = pendingKey !== null || busy
                  return (
                    <tr key={`global-${grow.family}`} data-testid={`global-family-availability-${grow.family}`}>
                      <th scope="row">{grow.family}</th>
                      <td>
                        <span className={`family-availability-configured family-availability-${grow.configured}`}>
                          {grow.configured}
                        </span>
                      </td>
                      <td>
                        <span>
                          {grow.enabled
                            ? 'Available globally for autonomous dispatch across all workspaces.'
                            : `Disabled globally by operator policy — global disable is authoritative.${grow.reason ? ` Reason: ${grow.reason}` : ''}${grow.updatedBy ? ` Set by ${grow.updatedBy}.` : ''}`}
                        </span>
                        {grow.updatedAt && <span className="muted"> Changed {grow.updatedAt}.</span>}
                      </td>
                      <td>
                        {grow.enabled ? (
                          <>
                            <label className="visually-hidden" htmlFor={`global-family-availability-reason-${grow.family}`}>
                              Reason for globally disabling {grow.family}
                            </label>
                            <input
                              id={`global-family-availability-reason-${grow.family}`}
                              type="text"
                              placeholder="Reason (optional)"
                              value={globalReasonDraft[grow.family] || ''}
                              onChange={(event) => setGlobalReasonDraft((current) => ({
                                ...current,
                                [grow.family]: event.target.value
                              }))}
                              disabled={globalDisabled}
                            />
                            <button
                              type="button"
                              disabled={globalDisabled}
                              aria-busy={pending}
                              onClick={() => void applyGlobal(grow.family, false)}
                            >
                              {pending ? 'Applying…' : 'Disable globally'}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={globalDisabled}
                            aria-busy={pending}
                            onClick={() => void applyGlobal(grow.family, true)}
                          >
                            {pending ? 'Applying…' : 'Enable globally'}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <h4>Workspace overrides</h4>
      <div className="form-grid">
        <label htmlFor="family-availability-workspace">Workspace:</label>
        <select
          id="family-availability-workspace"
          value={workspaceId}
          onChange={(event) => onSelectWorkspace(event.target.value)}
          disabled={pendingKey !== null}
        >
          <option value="">— select workspace —</option>
          {workspaceId && !targetAvailable && <option value={workspaceId}>Unavailable workspace ({workspaceId})</option>}
          {workspaces.map((ws) => <option key={ws.id} value={ws.id}>{ws.title} ({ws.id})</option>)}
        </select>
      </div>
      <WorkspaceListNotice state={workspacesState} count={workspaces.length} />
      {workspaceId && !targetAvailable && workspacesState === 'ready' && <p role="alert">The selected workspace is unavailable. Select an available workspace.</p>}
      {!workspaceId && <p className="muted">Select a workspace to load its overrides and global policy.</p>}
      {targetAvailable && busy && (
        <p className="muted" role="status">Loading family availability…</p>
      )}
      {targetAvailable && !busy && error && !isWorkspaceReady && (
        <div className="family-availability-error-panel" role="alert" style={{ marginTop: 12, marginBottom: 12 }}>
          <p className="danger-text">{error}</p>
          <button
            type="button"
            className="family-availability-retry-btn"
            onClick={reloadWorkspace}
            style={{ marginTop: 6 }}
          >
            Retry
          </button>
        </div>
      )}
      {targetAvailable && !busy && !error && !isWorkspaceReady && (
        <p className="muted" role="status">Loading family availability…</p>
      )}

      {isWorkspaceReady && view && (
        <div className="admin-table-scroll" role="region" aria-label="Workspace family availability" tabIndex={0}>
          <table className="family-availability-table">
            <thead>
              <tr>
                <th scope="col">Family</th>
                <th scope="col">Configured</th>
                <th scope="col">Effective</th>
                <th scope="col">What it means</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {view.families.map((row) => {
                const pending = pendingKey === `ws-${row.family}`
                const actionsDisabled = pendingKey !== null || busy || view.workspaceId !== workspaceId
                const untilNote = describeUntil(row)
                const globalEntry = view.global?.[row.family] || globalEntries.find((g) => g.family === row.family)
                const isGloballyDisabled = globalEntry ? !globalEntry.enabled : false
                return (
                  <tr key={row.family} data-testid={`family-availability-${row.family}`}>
                    <th scope="row">{row.family}</th>
                    <td>
                      <span className={`family-availability-configured family-availability-${row.configured}`}>
                        {row.configured}
                      </span>
                      <span className="muted"> ({row.source})</span>
                    </td>
                    <td>
                      <span className={`family-availability-effective family-availability-${row.effective}`}>
                        {row.effective}
                      </span>
                    </td>
                    <td>
                      <span>{describeAvailability(row, !isGloballyDisabled)}</span>
                      {untilNote && <span className="muted"> {untilNote}</span>}
                      {row.updatedAt && <span className="muted"> Changed {row.updatedAt}.</span>}
                    </td>
                    <td>
                      {row.configured === 'disabled' ? (
                        <>
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'inherit', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Return to inherit'}
                          </button>
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'enabled', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Enable here'}
                          </button>
                        </>
                      ) : row.configured === 'enabled' ? (
                        <>
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'inherit', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Return to inherit'}
                          </button>
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'disabled', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Disable here'}
                          </button>
                        </>
                      ) : (
                        <>
                          <label className="visually-hidden" htmlFor={`family-availability-reason-${row.family}`}>
                            Reason for disabling {row.family}
                          </label>
                          <input
                            id={`family-availability-reason-${row.family}`}
                            type="text"
                            placeholder="Reason (optional)"
                            value={reasonDraft[row.family] || ''}
                            onChange={(event) => setReasonDraft((current) => ({
                              ...current,
                              [row.family]: event.target.value
                            }))}
                            disabled={actionsDisabled}
                          />
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'disabled', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Disable here'}
                          </button>
                          <button
                            type="button"
                            disabled={actionsDisabled}
                            aria-busy={pending}
                            onClick={() => void applyWorkspace(row.family, 'enabled', view.workspaceId)}
                          >
                            {pending ? 'Applying…' : 'Enable here'}
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
