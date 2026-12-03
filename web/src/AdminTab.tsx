import { OperatorHoldControls } from './shared/OperatorHoldControls.js'
import { useState, useEffect, useRef } from 'react'
import { useConfirm } from './components'
import {
  impactCounts,
  requestWorkspaceArchive,
  type ImpactState,
  type ImpactSummary
} from './admin/workspaceArchive'
import { fetchJson, humanizeStatus, ACTIVE_SKILL_FAMILIES } from './utils'
import { ContextPolicyPanel } from './admin/ContextPolicyPanel'
import { FamilyAvailabilityPanel } from './admin/FamilyAvailabilityPanel'
import { AgentNamePoolSettings } from './settings/AgentNamePoolSettings.js'
import { ConversationCaptureSettings } from './settings/ConversationCaptureSettings.js'
import { SettingInfo } from './settings/SettingInfo'
import { TIMING_HELP } from './settings/timingHelp'
import { ExecutionEnvironmentTab } from './ExecutionEnvironmentTab'
import { ADMIN_SECTIONS, adminSectionFromRoute, adminSectionHash, type AdminSectionId } from './admin/adminSections'
import { SETTINGS_CATEGORIES, settingsPage } from './shared/destinationRegistry'
import { WorkspaceGroupsPanel } from './admin/WorkspaceGroupsPanel'
import type { TabId } from './types'

interface AgentCapabilityRow {
  id: string
  family: string
  model: string
  capabilityTier: number
  status: 'active' | 'retired'
  notes: string | null
  addedAt: string
  retiredAt: string | null
  updatedAt: string
}

interface WorkspaceRow {
  id: string
  title: string
  status: string
  primaryPath?: string
  createdAt: string
  updatedAt: string
}

interface SkillReport {
  family: string
  status: string
  error?: string
}

interface RuntimeConfig {
  namespace: string
  dbEngine: string
  loggingDir: string
  eventsDir: string
  skillsDir: string
  agentHeartbeatTtlMs: number
  agentHeartbeatTtlMinutes: number
  agentHeartbeatTtlEnvVar: string
  agentHeartbeatTtlSource: 'env' | 'default' | 'runtime'
  agentHeartbeatTtlMinMinutes: number
  agentHeartbeatTtlMaxMinutes: number
  agentHeartbeatTtlApplyMode: 'immediate-runtime'
  jiraInProgressSync?: {
    enabled: boolean
    envVar: string
    source: 'env' | 'default' | 'runtime'
    applyMode: 'immediate-runtime'
  }
  operatorNotifications?: {
    uiImmediate: boolean
    pushEnabled: boolean
    slackConfigured: boolean
    slackChannel: string
    dryRun: boolean
    delayMs: number
    delayEnvVar: string
    defaultDelayMs: number
    cooldownMs: number
    disabledByDefault: boolean
  }
}

interface AdminTabProps {
  namespace: string
  availableNamespaces: string[]
  selectedWorkspaceId?: string
  route?: string
  projectPath?: string
  onNavigate?: (tab: TabId, route?: string, params?: URLSearchParams) => void
}

interface DiagnosticsIncident {
  id: string
  timestamp: string
  workspaceId: string | null
  severity: 'low' | 'medium' | 'high'
  source: string
  summary: string
  sanitizedDetail: string
  rawDetail?: string
}

interface DiagnosticsBundle {
  version: string
  generatedAt: string
  system: { platform: string; arch: string; release: string; nodeVersion: string; totalMemGB: string; freeMemGB: string; cpus: number }
  config: { dbEngine: string; namespace: string; profile: string; semanticEnabled: boolean; distillationEnabled: boolean; eventsEnabled: boolean; loggingEnabled: boolean }
  health: { preflight: Array<{ family: string; overall: string; checks: Array<{ key: string; label: string; status: string; detail: string }> }> }
  workspaces: Array<{ id: string; title: string; status: string; activeAgents: number }>
  roster: Array<{ family: string; model: string | null; roles: string[]; isLead: boolean; status: string }>
  taskSummaries: Array<{ id: string; title: string; status: string; workspaceId: string }>
  recentLogs: Array<{ timestamp: string; level: string; namespace: string; action: string; entity: string; detail?: string }>
  incidents: DiagnosticsIncident[]
  privacy: { rawIncluded: boolean; autoUpload: false; includedByDefault: string[]; excludedByDefault: string[] }
  redactionNotes: string[]
}

const DIAG_SECTIONS = [
  { key: 'environment', label: 'Environment & Runtime' },
  { key: 'configuration', label: 'Configuration Summary' },
  { key: 'health', label: 'MCP/Server Health' },
  { key: 'workspaces', label: 'Workspace List' },
  { key: 'roster', label: 'Agent Roster' },
  { key: 'taskSummaries', label: 'Active Task Summaries' },
  { key: 'incidents', label: 'Diagnostics Inbox' },
  { key: 'logs', label: 'Recent Log Excerpts' },
  { key: 'privacy', label: 'Privacy & Sharing' },
  { key: 'redactionNotes', label: 'Redaction Notes' },
]
const DIAG_DEFAULT_SECTIONS = DIAG_SECTIONS.map(s => s.key)

export function AdminTab({ namespace, availableNamespaces, selectedWorkspaceId, route, projectPath, onNavigate }: AdminTabProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([])
  const [skills, setSkills] = useState<string[]>([])
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig | null>(null)
  const [agentHeartbeatTtlMinutes, setAgentHeartbeatTtlMinutes] = useState('')
  const [configBusy, setConfigBusy] = useState(false)
  const [configMessage, setConfigMessage] = useState('')
  const [loading, setLoading] = useState(true)
  const [hasLoadedWorkspaces, setHasLoadedWorkspaces] = useState(false)
  const [hasLoadedCapabilities, setHasLoadedCapabilities] = useState(false)
  const [error, setError] = useState('')
  const [impact, setImpact] = useState<Record<string, ImpactState>>({})
  const [archivingId, setArchivingId] = useState<string | null>(null)
  const [selectedSkill, setSelectedSkill] = useState('')
  const [selectedFamilies, setSelectedFamilies] = useState<string[]>(Array.from(ACTIVE_SKILL_FAMILIES))
  const [installReports, setSkillReports] = useState<SkillReport[]>([])
  const [adminBusy, setAdminBusy] = useState('')
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false)
  const [diagPreview, setDiagPreview] = useState<DiagnosticsBundle | null>(null)
  const [includedSections, setIncludedSections] = useState<Set<string>>(new Set(DIAG_DEFAULT_SECTIONS))
  const [diagWorkspaceFilter, setDiagWorkspaceFilter] = useState('')
  const [diagSourceFilter, setDiagSourceFilter] = useState('')
  const [diagSeverityFilter, setDiagSeverityFilter] = useState('')
  const [diagSinceFilter, setDiagSinceFilter] = useState('')
  const [diagIncludeRaw, setDiagIncludeRaw] = useState(false)
  const [selectedIncidentId, setSelectedIncidentId] = useState('')
  const [diagBundlePath, setDiagBundlePath] = useState('')

  // Capability matrix state
  const [capabilities, setCapabilities] = useState<AgentCapabilityRow[]>([])
  const [capFamily, setCapFamily] = useState('')
  const [capModel, setCapModel] = useState('')
  const [capTier, setCapTier] = useState(3)
  const [capNotes, setCapNotes] = useState('')
  const [capStatus, setCapStatus] = useState<'active' | 'retired'>('active')
  const [capBusy, setCapBusy] = useState(false)
  const [capError, setCapError] = useState('')

  // Quick Start State
  const [newWsTitle, setNewWsTitle] = useState('')
  const [newWsPath, setNewWsTitlePath] = useState(projectPath || '')
  const [newWsExecutionMode, setNewWsExecutionMode] = useState('task')
  const [newWsStartupPolicy, setNewWsStartupPolicy] = useState('auto')

  const refreshGeneration = useRef(0)
  const refresh = async () => {
    const generation = ++refreshGeneration.current
    setLoading(true)
    setError('')
    try {
      const [wsRes, skillRes, configRes, capRes] = await Promise.allSettled([
        fetchJson<{ workspaces: WorkspaceRow[] }>('/api/admin/workspaces'),
        fetchJson<{ skills: string[] }>('/api/admin/skills'),
        fetchJson<{ config: RuntimeConfig }>('/api/admin/config'),
        fetchJson<{ capabilities: AgentCapabilityRow[] }>('/api/admin/agent-capabilities')
      ])
      if (generation !== refreshGeneration.current) return
      const errors: string[] = []
      if (wsRes.status === 'fulfilled') {
        setWorkspaces(wsRes.value.workspaces || [])
        setHasLoadedWorkspaces(true)
      } else {
        errors.push(`Workspaces: ${wsRes.reason instanceof Error ? wsRes.reason.message : String(wsRes.reason)}`)
      }
      if (skillRes.status === 'fulfilled') {
        setSkills(skillRes.value.skills || [])
      } else {
        errors.push(`Skills: ${skillRes.reason instanceof Error ? skillRes.reason.message : String(skillRes.reason)}`)
      }
      if (configRes.status === 'fulfilled') {
        setRuntimeConfig(configRes.value.config)
        setAgentHeartbeatTtlMinutes(String(configRes.value.config.agentHeartbeatTtlMinutes))
      } else {
        errors.push(`Config: ${configRes.reason instanceof Error ? configRes.reason.message : String(configRes.reason)}`)
      }
      if (capRes.status === 'fulfilled') {
        setCapabilities(capRes.value.capabilities || [])
        setHasLoadedCapabilities(true)
      } else {
        errors.push(`Capabilities: ${capRes.reason instanceof Error ? capRes.reason.message : String(capRes.reason)}`)
      }
      if (errors.length > 0) {
        setError(errors.join('; '))
      }
    } catch (err) {
      if (generation === refreshGeneration.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (generation === refreshGeneration.current) setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    return () => { refreshGeneration.current += 1 }
  }, [namespace])

  const section = adminSectionFromRoute(route)
  const category = settingsPage(route).category
  // Every section stays mounted and is only hidden, so an unsaved draft in one section survives
  // a visit to another.
  const panelProps = (id: AdminSectionId) => ({
    className: 'admin-section-panel',
    hidden: section !== id,
    'aria-label': ADMIN_SECTIONS.find(entry => entry.id === id)!.label
  })

  const { confirm, confirmDialog } = useConfirm()

  // Impact is a per-workspace preflight: its progress and its failures belong next to the
  // workspace they describe, never in the Admin-wide error slot that unrelated actions share.
  const loadImpact = async (workspaceId: string): Promise<ImpactSummary | undefined> => {
    setImpact((prev) => ({ ...prev, [workspaceId]: { status: 'loading' } }))
    try {
      const data = await fetchJson<{ impact: ImpactSummary }>(`/api/admin/workspaces/impact?workspaceId=${workspaceId}`)
      setImpact((prev) => ({ ...prev, [workspaceId]: { status: 'ready', summary: data.impact } }))
      return data.impact
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setImpact((prev) => ({ ...prev, [workspaceId]: { status: 'error', message } }))
      return undefined
    }
  }

  const archiveWorkspace = async (workspaceId: string, title: string) => {
    const current = impact[workspaceId]
    setArchivingId(workspaceId)
    try {
      const result = await requestWorkspaceArchive({
        title,
        impact: current?.status === 'ready' ? current.summary : undefined,
        loadImpact: () => loadImpact(workspaceId),
        confirm,
        archive: async () => {
          await fetchJson('/api/admin/workspaces/archive', { method: 'POST', body: { workspaceId } })
        },
        pending: archivingId === workspaceId
      })
      if (result.outcome === 'archived') await refresh()
      if (result.outcome === 'failed') setError(result.error || 'Archive failed')
    } finally {
      setArchivingId(null)
    }
  }

  const restoreWorkspace = async (workspaceId: string) => {
    try {
      await fetchJson('/api/admin/workspaces/restore', { method: 'POST', body: { workspaceId } })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const createWorkspace = async () => {
    if (!newWsTitle || !newWsPath) return
    setAdminBusy('create-ws')
    try {
      await fetchJson('/api/workspaces/intake', {
        method: 'POST',
        body: {
          title: newWsTitle,
          path: newWsPath,
          summaryTitle: `${newWsTitle} intake`,
          summaryDescription: `Initial workspace intake for ${newWsTitle}`,
          executionMode: newWsExecutionMode,
          rosterStartupPolicy: newWsStartupPolicy
        }
      })
      setNewWsTitle('')
      setNewWsTitlePath('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAdminBusy('')
    }
  }

  const installSkill = async (force = false) => {
    if (!selectedSkill) return
    setAdminBusy('install')
    try {
      const data = await fetchJson<{ reports: SkillReport[] }>('/api/admin/skills/install', {
        method: 'POST',
        body: { skillName: selectedSkill, families: selectedFamilies, force }
      })
      setSkillReports(data.reports)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAdminBusy('')
    }
  }

  const uninstallSkill = async () => {
    if (!selectedSkill) return
    const protectedSkills = ['codorq-mcp', 'codorq-codex', 'codorq-claude', 'codorq-antigravity']
    if (protectedSkills.includes(selectedSkill)) {
      if (!(await confirm({
        title: 'Uninstall core skill',
        message: `"${selectedSkill}" is a core Codorq skill. Removing it may break agent functionality. Proceed?`,
        confirmLabel: 'Uninstall',
        danger: true
      }))) return
    } else {
      if (!(await confirm({
        title: 'Uninstall skill',
        message: `Uninstall "${selectedSkill}" from the selected families?`,
        confirmLabel: 'Uninstall',
        danger: true
      }))) return
    }
    setAdminBusy('uninstall')
    try {
      const data = await fetchJson<{ reports: SkillReport[] }>('/api/admin/skills/uninstall', {
        method: 'POST',
        body: { skillName: selectedSkill, families: selectedFamilies }
      })
      setSkillReports(data.reports)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAdminBusy('')
    }
  }

  const toggleFamily = (family: string) => {
    setSelectedFamilies((current) =>
      current.includes(family) ? current.filter((f) => f !== family) : [...current, family]
    )
  }

  const saveCapability = async () => {
    if (!capFamily || !capModel) return
    setCapBusy(true)
    setCapError('')
    try {
      await fetchJson('/api/admin/agent-capabilities', {
        method: 'POST',
        body: { family: capFamily, model: capModel, capabilityTier: capTier, notes: capNotes || undefined, status: capStatus }
      })
      setCapFamily('')
      setCapModel('')
      setCapTier(3)
      setCapNotes('')
      setCapStatus('active')
      const capData = await fetchJson<{ capabilities: AgentCapabilityRow[] }>('/api/admin/agent-capabilities')
      setCapabilities(capData.capabilities || [])
    } catch (err) {
      setCapError(err instanceof Error ? err.message : String(err))
    } finally {
      setCapBusy(false)
    }
  }

  const editCapability = (cap: AgentCapabilityRow) => {
    setCapFamily(cap.family)
    setCapModel(cap.model)
    setCapTier(cap.capabilityTier)
    setCapNotes(cap.notes || '')
    setCapStatus(cap.status)
  }

  const saveJiraInProgressSync = async (enabled: boolean) => {
    setConfigBusy(true)
    setConfigMessage('')
    try {
      const data = await fetchJson<{ config: Partial<RuntimeConfig> & { message?: string } }>('/api/admin/config', {
        method: 'POST',
        body: { jiraInProgressSyncEnabled: enabled }
      })
      setRuntimeConfig((current) => current ? { ...current, ...data.config } : current)
      setConfigMessage(data.config.message || 'Runtime config updated.')
    } catch (err) {
      setConfigMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setConfigBusy(false)
    }
  }

  const saveRuntimeConfig = async () => {
    if (!runtimeConfig) return
    const minutes = Number(agentHeartbeatTtlMinutes)
    if (!Number.isFinite(minutes)) {
      setConfigMessage('Agent heartbeat TTL must be a number.')
      return
    }
    if (minutes < runtimeConfig.agentHeartbeatTtlMinMinutes || minutes > runtimeConfig.agentHeartbeatTtlMaxMinutes) {
      setConfigMessage(`Use ${runtimeConfig.agentHeartbeatTtlMinMinutes}-${runtimeConfig.agentHeartbeatTtlMaxMinutes} minutes.`)
      return
    }
    setConfigBusy(true)
    setConfigMessage('')
    try {
      const data = await fetchJson<{ config: Partial<RuntimeConfig> & { message?: string } }>('/api/admin/config', {
        method: 'POST',
        body: { agentHeartbeatTtlMinutes: minutes }
      })
      setRuntimeConfig((current) => current ? { ...current, ...data.config } : current)
      setAgentHeartbeatTtlMinutes(String(data.config.agentHeartbeatTtlMinutes ?? minutes))
      setConfigMessage(data.config.message || 'Runtime config updated.')
    } catch (err) {
      setConfigMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setConfigBusy(false)
    }
  }

  const loadDiagnosticsPreview = async () => {
    setDiagnosticsBusy(true)
    try {
      const params = new URLSearchParams()
      if (diagWorkspaceFilter) params.set('workspace', diagWorkspaceFilter)
      if (diagSourceFilter) params.set('source', diagSourceFilter)
      if (diagSeverityFilter) params.set('severity', diagSeverityFilter)
      if (diagSinceFilter) params.set('since', diagSinceFilter)
      if (diagIncludeRaw) params.set('raw', '1')
      const query = params.toString() ? `?${params.toString()}` : ''
      const data = await fetchJson<{ bundle: DiagnosticsBundle }>(`/api/admin/diagnostics${query}`)
      setDiagPreview(data.bundle)
      setSelectedIncidentId(data.bundle.incidents[0]?.id || '')
      setDiagBundlePath('')
      setIncludedSections(new Set(DIAG_DEFAULT_SECTIONS))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDiagnosticsBusy(false)
    }
  }

  const toggleSection = (key: string) => {
    setIncludedSections(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const exportDiagnosticsMarkdown = async () => {
    setDiagnosticsBusy(true)
    try {
      const sections = [...includedSections].join(',')
      const params = new URLSearchParams()
      if (sections) params.set('sections', sections)
      if (diagWorkspaceFilter) params.set('workspace', diagWorkspaceFilter)
      if (diagSourceFilter) params.set('source', diagSourceFilter)
      if (diagSeverityFilter) params.set('severity', diagSeverityFilter)
      if (diagSinceFilter) params.set('since', diagSinceFilter)
      if (diagIncludeRaw) params.set('raw', '1')
      params.set('format', 'markdown')
      const apiUrl = `/api/admin/diagnostics?${params.toString()}`
      const response = await fetch(apiUrl)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      const blob = new Blob([text], { type: 'text/markdown' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `codorq-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.md`
      a.click()
      URL.revokeObjectURL(a.href)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDiagnosticsBusy(false)
    }
  }

  const exportDiagnosticsBundle = async () => {
    setDiagnosticsBusy(true)
    try {
      const data = await fetchJson<{ paths: { markdownPath: string; jsonPath: string } }>('/api/admin/diagnostics/export-bundle', {
        method: 'POST',
        body: {
          workspace: diagWorkspaceFilter || undefined,
          source: diagSourceFilter || undefined,
          severity: diagSeverityFilter || undefined,
          since: diagSinceFilter || undefined,
          raw: diagIncludeRaw
        }
      })
      setDiagBundlePath(`${data.paths.markdownPath} | ${data.paths.jsonPath}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDiagnosticsBusy(false)
    }
  }

  const active = workspaces.filter((w) => w.status === 'active')
  const workspacesState = hasLoadedWorkspaces ? 'ready' : loading ? 'loading' : 'unavailable'
  const archived = workspaces.filter((w) => w.status === 'archived')

  return (
    <div className="admin-page">
      {confirmDialog}
      <nav className="admin-category-nav" aria-label="Settings categories">
        {SETTINGS_CATEGORIES.map(entry => <a key={entry.id} href={`#${adminSectionHash(entry.defaultSection)}`}
          aria-current={category === entry.id ? 'true' : undefined}
          onClick={event => {
            if (!onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            onNavigate('admin', adminSectionHash(entry.defaultSection))
          }}>{entry.label}</a>)}
      </nav>
      {category && <nav className="admin-section-nav" aria-label={`${category} settings pages`}><ul>
        {ADMIN_SECTIONS.filter(entry => entry.category === category).map(entry => <li key={entry.id}>
          <a href={`#${adminSectionHash(entry.id)}`} aria-current={section === entry.id ? 'page' : undefined}
            onClick={event => {
              if (!onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              onNavigate('admin', adminSectionHash(entry.id))
            }}>{entry.label}</a>
        </li>)}
      </ul></nav>}
      {section !== 'execution-environment' && section !== 'overview' && (
        <div className="toolbar">
          <button disabled={loading} onClick={() => void refresh()}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
          {error && <span className="danger-text">{error}</span>}
        </div>
      )}

      <section {...panelProps('overview')}>
        <h3>Settings</h3>
        <OperatorHoldControls namespace={namespace} admin />
        <p className="muted">Runtime settings are grouped by what they control. Open one section at a time.</p>
        <ul className="admin-overview-list">
          {SETTINGS_CATEGORIES.map(entry => <li key={entry.id}>
            <a href={`#${adminSectionHash(entry.defaultSection)}`} onClick={event => {
              if (!onNavigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              onNavigate('admin', adminSectionHash(entry.defaultSection))
            }}>{entry.label}</a>
            <span className="muted">{ADMIN_SECTIONS.filter(page => page.category === entry.id).map(page => page.label).join(', ')}</span>
          </li>)}
        </ul>
      </section>

      <section {...panelProps('groups')}><WorkspaceGroupsPanel /></section>

      <section id="namespace-groups" {...panelProps('namespaces')} className="admin-section-panel namespace-admin-panel">
        <div>
          <p className="muted-badge">Data isolation</p>
          <h3>Namespaces</h3>
          <p className="muted">
            Current namespace <code>{namespace}</code>. Namespaces are discovered from active runtime/workspace data and isolate cockpit views, workspaces, tasks, agents, memory, and messages. To pause or resume a chosen set of workspaces together, use Settings › Workspaces › Groups.
          </p>
        </div>
        <div className="namespace-admin-actions">
          <div className="namespace-chip-row" aria-label="Available namespaces">
            {availableNamespaces.map((entry) => (
              <span key={entry} className={`namespace-chip ${entry === namespace ? 'active' : ''}`.trim()}>
                {entry}
              </span>
            ))}
          </div>
          <div className="button-row compact-actions">
            <button className="secondary" onClick={() => onNavigate?.('workspaces')}>
              Open workspace launcher
            </button>
            <button className="secondary" onClick={() => onNavigate?.('admin', adminSectionHash('workspaces'))}>
              Workspace intake
            </button>
          </div>
        </div>
      </section>

      <section {...panelProps('context-policy')}>
        <ContextPolicyPanel namespace={namespace} workspaces={active.map((ws) => ({ id: ws.id, title: ws.title }))} workspacesState={workspacesState} selectedWorkspaceId={selectedWorkspaceId} />
      </section>

      <section {...panelProps('families')}>
        <FamilyAvailabilityPanel workspaces={active.map((ws) => ({ id: ws.id, title: ws.title }))} workspacesState={workspacesState} selectedWorkspaceId={selectedWorkspaceId} />
      </section>

        <section {...panelProps('workspaces')}>
          <h3>{loading && !hasLoadedWorkspaces
            ? 'Workspaces (loading…)'
            : hasLoadedWorkspaces
              ? `Workspaces (${active.length} active, ${archived.length} archived)`
              : 'Workspaces (unavailable)'}</h3>

          <div id="new-workspace-panel" className="details-grid" style={{ marginBottom: '1rem', border: '1px solid var(--border-color)', padding: '0.75rem', borderRadius: '4px' }}>
            <strong>New Workspace</strong>
            <p className="muted">
              Registers a workspace without starting any agents. The startup policy below is only recorded on the workspace intake task for its lead; neither choice launches the roster from this form. To create a workspace and launch its agent roster now, use{' '}
              <button type="button" className="link-button" onClick={() => onNavigate?.('workspaces')}>+ Launch workspace</button> in the Workspaces directory.
            </p>
            <div className="form-grid" style={{ marginTop: '0.5rem' }}>
              <label>Title:</label>
              <input
                type="text"
                placeholder="e.g. My Project"
                value={newWsTitle}
                onChange={(e) => setNewWsTitle(e.target.value)}
              />
            </div>
            <div className="form-grid">
              <label>Path:</label>
              <div style={{ display: 'flex', gap: '0.5rem', width: '100%' }}>
                <input
                  style={{ flex: 1 }}
                  type="text"
                  placeholder="/absolute/path/to/repo"
                  value={newWsPath}
                  onChange={(e) => setNewWsTitlePath(e.target.value)}
                />
                <label className="secondary button" style={{ padding: '4px 8px', cursor: 'pointer', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center' }}>
                  Browse...
                  <input
                    type="file"
                    // @ts-expect-error webkitdirectory is non-standard
                    webkitdirectory="true"
                    directory="true"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const files = e.target.files
                      if (files && files.length > 0) {
                        const file = files[0]
                        if ('path' in file && typeof file.path === 'string' && file.path.trim()) {
                          // Handle Electron / some Chromium environments
                          let dirPath = file.path
                          // In some environments, file.path is the file itself, we want the directory.
                          // But webkitdirectory selects a folder, so file.path might be a file inside it.
                          // We approximate the folder by taking the dirname if it looks like a file.
                          const lastSlash = dirPath.lastIndexOf('/')
                          const lastBackslash = dirPath.lastIndexOf('\\')
                          const sep = lastSlash > lastBackslash ? '/' : '\\'
                          const parts = dirPath.split(sep)
                          // Chrome's file.path includes the selected folder AND the file name inside it
                          // However, we only have access to files, not the folder itself.
                          // Since we just need *some* way to get the path, we use this heuristic.
                          const relativeParts = file.webkitRelativePath.split('/')
                          if (relativeParts.length > 1) {
                             const folderName = relativeParts[0]
                             const folderIndex = parts.indexOf(folderName)
                             if (folderIndex >= 0) {
                               dirPath = parts.slice(0, folderIndex + 1).join(sep)
                             }
                          }
                          setNewWsTitlePath(dirPath)
                        } else if (file.webkitRelativePath) {
                          // Fallback to relative path if absolute is blocked by browser
                          setNewWsTitlePath(file.webkitRelativePath.split('/')[0] || '')
                        }
                      }
                    }}
                  />
                </label>
              </div>
            </div>
            <div className="form-grid">
              <label>Execution Mode:</label>
              <select value={newWsExecutionMode} onChange={(e) => setNewWsExecutionMode(e.target.value)}>
                <option value="task">Task Mode (Structured workflow)</option>
                <option value="channel">Channel Mode (Lightweight chat)</option>
              </select>
            </div>
            <div className="form-grid">
              <label>Startup Policy:</label>
              <select value={newWsStartupPolicy} onChange={(e) => setNewWsStartupPolicy(e.target.value)}>
                <option value="auto">Auto roster startup (recorded for the lead)</option>
                <option value="manual">Manual startup later (human-managed)</option>
              </select>
            </div>
            <div className="button-row" style={{ marginTop: '0.5rem' }}>
              <button
                disabled={!newWsTitle || !newWsPath || !!adminBusy}
                onClick={() => void createWorkspace()}
              >
                Create Workspace
              </button>
            </div>
          </div>

          {active.length > 0 && (
            <>
              <h4 style={{ margin: '0.75rem 0 0.25rem' }}>Active</h4>
              {active.map((ws) => (
                <article className="event" key={ws.id}>
                  <div className="event-head">
                    <strong>{ws.title}</strong>
                    <span className="muted-badge">{humanizeStatus(ws.status)}</span>
                  </div>
                  <p className="muted">{ws.id}</p>
                  {ws.primaryPath && <p className="muted">{ws.primaryPath}</p>}
                  <div className="button-row" style={{ marginTop: '0.5rem' }}>
                    <button
                      className="secondary"
                      disabled={impact[ws.id]?.status === 'loading' || archivingId === ws.id}
                      aria-busy={impact[ws.id]?.status === 'loading'}
                      onClick={() => void loadImpact(ws.id)}
                    >
                      {impact[ws.id]?.status === 'loading' ? 'Measuring...' : 'Impact'}
                    </button>
                    <button
                      className="secondary danger"
                      disabled={archivingId === ws.id}
                      aria-busy={archivingId === ws.id}
                      onClick={() => void archiveWorkspace(ws.id, ws.title)}
                    >
                      {archivingId === ws.id ? 'Archiving...' : 'Archive'}
                    </button>
                  </div>
                  <div className="workspace-impact" role="status" aria-live="polite">
                    {impact[ws.id]?.status === 'loading' && (
                      <span className="muted">Measuring archival impact...</span>
                    )}
                    {impact[ws.id]?.status === 'ready' && (
                      <>
                        <span className="workspace-impact-label">Archival impact</span>
                        {impactCounts((impact[ws.id] as { summary: ImpactSummary }).summary).map((count) => (
                          <span className="workspace-impact-count" key={count.label}>
                            <b>{count.value}</b> {count.label}
                          </span>
                        ))}
                      </>
                    )}
                    {impact[ws.id]?.status === 'error' && (
                      <span className="danger-text">
                        Impact unavailable: {(impact[ws.id] as { message: string }).message}
                      </span>
                    )}
                  </div>
                </article>
              ))}
            </>
          )}

          {archived.length > 0 && (
            <>
              <h4 style={{ margin: '0.75rem 0 0.25rem' }}>Archived</h4>
              {archived.map((ws) => (
                <article className="event" key={ws.id} style={{ opacity: 0.7 }}>
                  <div className="event-head">
                    <strong>{ws.title}</strong>
                    <span className="muted-badge">{humanizeStatus(ws.status)}</span>
                  </div>
                  <p className="muted">{ws.id}</p>
                  <div className="button-row" style={{ marginTop: '0.5rem' }}>
                    <button className="secondary" onClick={() => void restoreWorkspace(ws.id)}>
                      Restore
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}

          {hasLoadedWorkspaces && workspaces.length === 0 && <p className="muted">No workspaces found.</p>}
        </section>

        <section {...panelProps('skills')}>
          <h3>Agent Skills</h3>
          <div className="details-grid">
            <label>
              Select skill from repo:
              <select value={selectedSkill} onChange={(e) => setSelectedSkill(e.target.value)}>
                <option value="">-- Choose Skill --</option>
                {skills.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <div className="form-grid">
              <label>Target families:</label>
              <div className="checkbox-row" style={{ display: 'flex', gap: '0.75rem', padding: '0.25rem 0' }}>
                {ACTIVE_SKILL_FAMILIES.map((family) => (
                  <label key={family} style={{ display: 'flex', alignItems: 'center', gap: '0.25rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selectedFamilies.includes(family)}
                      onChange={() => toggleFamily(family)}
                    />
                    {family}
                  </label>
                ))}
              </div>
            </div>
            <div className="button-row" style={{ marginTop: '0.5rem' }}>
              <button
                disabled={!selectedSkill || selectedFamilies.length === 0 || !!adminBusy}
                onClick={() => void installSkill(false)}
                className={adminBusy === 'install' ? 'is-busy' : ''}
              >
                Install
              </button>
              <button
                disabled={!selectedSkill || selectedFamilies.length === 0 || !!adminBusy}
                className="secondary"
                onClick={() => void installSkill(true)}
              >
                Force Re-install
              </button>
              <button
                disabled={!selectedSkill || selectedFamilies.length === 0 || !!adminBusy}
                className="secondary danger"
                onClick={() => void uninstallSkill()}
                style={{ marginLeft: 'auto' }}
              >
                Uninstall
              </button>
            </div>
          </div>

          {installReports.length > 0 && (
            <div className="stack-list" style={{ marginTop: '1rem' }}>
              <strong>Last Status Report:</strong>
              {installReports.map((report) => (
                <article key={report.family} className="event" style={{ padding: '0.5rem' }}>
                  <div className="event-head">
                    <strong>{report.family}</strong>
                    <span className={`status-badge status-${report.status === 'success' ? 'done' : report.status === 'error' ? 'blocked' : 'draft'}`}>
                      {report.status}
                    </span>
                  </div>
                  {report.error && <p className="danger-text" style={{ fontSize: '0.8rem' }}>{report.error}</p>}
                </article>
              ))}
            </div>
          )}

        </section>

        <section {...panelProps('diagnostics')}>
          <h3>Support & Diagnostics</h3>
          <div className="details-grid">
            <p className="muted" style={{ fontSize: '0.8rem' }}>
              Collect a local diagnostics inbox, preview sanitized details before sharing, and export Markdown or a local bundle. Nothing is uploaded automatically.
            </p>
            <div className="form-grid">
              <label>Workspace:</label>
              <input type="text" placeholder="optional workspace id" value={diagWorkspaceFilter} onChange={(e) => setDiagWorkspaceFilter(e.target.value)} />
            </div>
            <div className="form-grid">
              <label>Source:</label>
              <input type="text" placeholder="mcp / hooks / tmux / ui" value={diagSourceFilter} onChange={(e) => setDiagSourceFilter(e.target.value)} />
            </div>
            <div className="form-grid">
              <label>Severity:</label>
              <select value={diagSeverityFilter} onChange={(e) => setDiagSeverityFilter(e.target.value)}>
                <option value="">all</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
            <div className="form-grid">
              <label>Since:</label>
              <input type="datetime-local" value={diagSinceFilter} onChange={(e) => setDiagSinceFilter(e.target.value)} />
            </div>
            <label style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', fontSize: '0.85rem' }}>
              <input type="checkbox" checked={diagIncludeRaw} onChange={(e) => setDiagIncludeRaw(e.target.checked)} />
              Include raw preview in exports and API response (not default)
            </label>
            <p className="muted" style={{ fontSize: '0.78rem', margin: 0 }}>
              Included by default: sanitized incident details, workspace/task refs, redacted log excerpts, runtime summary. Excluded by default: auth tokens, secret values, full private file contents. Auto-upload is disabled.
            </p>
            <div className="button-row" style={{ marginTop: '0.5rem' }}>
              <button disabled={diagnosticsBusy} onClick={() => void loadDiagnosticsPreview()}>
                {diagnosticsBusy ? 'Loading...' : 'Generate Preview'}
              </button>
              <button className="secondary" disabled={!diagPreview || diagnosticsBusy} onClick={() => void exportDiagnosticsMarkdown()}>
                {diagnosticsBusy ? 'Exporting...' : 'Export Markdown'}
              </button>
              <button className="secondary" disabled={diagnosticsBusy} onClick={() => void exportDiagnosticsBundle()}>
                {diagnosticsBusy ? 'Bundling...' : 'Export Bundle'}
              </button>
              <button className="secondary" onClick={() => { setDiagPreview(null); setIncludedSections(new Set(DIAG_DEFAULT_SECTIONS)); setSelectedIncidentId(''); setDiagBundlePath('') }}>
                Reset
              </button>
            </div>
            {diagBundlePath && <p className="muted" style={{ fontSize: '0.78rem', margin: 0 }}>Bundle written to: <code>{diagBundlePath}</code></p>}
            {diagPreview && (
              <div style={{ marginTop: '0.5rem' }}>
                <p style={{ fontSize: '0.85rem', marginBottom: '0.4rem' }}>Select sections to include:</p>
                {DIAG_SECTIONS.map(({ key, label }) => (
                  <label key={key} style={{ display: 'block', marginBottom: '0.2rem', fontSize: '0.85rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={includedSections.has(key)}
                      onChange={() => toggleSection(key)}
                      style={{ marginRight: '0.4rem' }}
                    />
                    {label}
                  </label>
                ))}
                <div style={{ marginTop: '1rem', border: '1px solid var(--border-color)', padding: '0.75rem', borderRadius: '4px' }}>
                  <strong>Diagnostics Inbox ({diagPreview.incidents.length})</strong>
                  {diagPreview.incidents.length === 0 ? (
                    <p className="muted" style={{ fontSize: '0.8rem' }}>No incidents match the current filters.</p>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(18rem, 26rem) 1fr', gap: '0.75rem', marginTop: '0.5rem' }}>
                      <div style={{ maxHeight: '22rem', overflow: 'auto', borderRight: '1px solid var(--border-color)', paddingRight: '0.75rem' }}>
                        {diagPreview.incidents.map((incident) => (
                          <button
                            key={incident.id}
                            className={`secondary ${selectedIncidentId === incident.id ? 'is-busy' : ''}`}
                            style={{ display: 'block', width: '100%', textAlign: 'left', marginBottom: '0.4rem' }}
                            onClick={() => setSelectedIncidentId(incident.id)}
                          >
                            <strong>{incident.summary}</strong>
                            <div className="muted" style={{ fontSize: '0.75rem' }}>{incident.workspaceId || '-'} | {incident.source} | {incident.severity}</div>
                          </button>
                        ))}
                      </div>
                      <div>
                        {(() => {
                          const selected = diagPreview.incidents.find((incident) => incident.id === selectedIncidentId) || diagPreview.incidents[0]
                          if (!selected) return null
                          return (
                            <div>
                              <div className="event-head"><strong>{selected.summary}</strong><span className="muted-badge">{selected.severity}</span></div>
                              <p className="muted" style={{ fontSize: '0.78rem' }}>{selected.timestamp} | {selected.workspaceId || '-'} | {selected.source}</p>
                              <p style={{ whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: '0.8rem' }}>{selected.sanitizedDetail || 'No sanitized detail captured.'}</p>
                              {diagIncludeRaw && selected.rawDetail && (
                                <details>
                                  <summary>Raw preview</summary>
                                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.75rem' }}>{selected.rawDetail}</pre>
                                </details>
                              )}
                            </div>
                          )
                        })()}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        <section {...panelProps('runtime')}>
          <h3>Runtime Config</h3>
          <AgentNamePoolSettings />
          <ConversationCaptureSettings />
          {runtimeConfig ? (
            <div className="details-grid">
              <div className="form-grid">
                <label>Namespace:</label>
                <code>{runtimeConfig.namespace}</code>
              </div>
              <div className="form-grid">
                <label>DB Engine:</label>
                <code>{runtimeConfig.dbEngine}</code>
              </div>
              <div className="form-grid">
                <label>Logging Dir:</label>
                <code style={{ fontSize: '0.75rem' }}>{runtimeConfig.loggingDir}</code>
              </div>
              <div className="form-grid">
                <label>Events Dir:</label>
                <code style={{ fontSize: '0.75rem' }}>{runtimeConfig.eventsDir}</code>
              </div>
              <div className="form-grid">
                <label>Skills Dir (Repo):</label>
                <code style={{ fontSize: '0.75rem' }}>{runtimeConfig.skillsDir}</code>
              </div>
              <div className="form-grid">
                <span className="setting-with-info">
                  <label htmlFor="agent-heartbeat-ttl-minutes">Agent live TTL:</label>
                  <SettingInfo help={TIMING_HELP.agentHeartbeatTtlMinutes} />
                </span>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', width: '100%' }}>
                  <input
                    id="agent-heartbeat-ttl-minutes"
                    type="number"
                    min={runtimeConfig.agentHeartbeatTtlMinMinutes}
                    max={runtimeConfig.agentHeartbeatTtlMaxMinutes}
                    step={1}
                    value={agentHeartbeatTtlMinutes}
                    onChange={(event) => setAgentHeartbeatTtlMinutes(event.target.value)}
                    style={{ maxWidth: '8rem' }}
                  />
                  <span className="muted">minutes</span>
                  <button
                    className="secondary"
                    disabled={configBusy}
                    onClick={() => void saveRuntimeConfig()}
                  >
                    {configBusy ? 'Saving...' : 'Apply'}
                  </button>
                </div>
              </div>
              <p className="muted" style={{ fontSize: '0.8rem', margin: 0 }}>
                Applies immediately to this running operator UI. Set {runtimeConfig.agentHeartbeatTtlEnvVar}={runtimeConfig.agentHeartbeatTtlMs} before restart to persist it. Current source: {runtimeConfig.agentHeartbeatTtlSource}.
              </p>
              {runtimeConfig.jiraInProgressSync && (
                <div className="form-grid">
                  <label htmlFor="jira-in-progress-sync">Jira In Progress sync:</label>
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.25rem', width: '100%', minWidth: 0 }}>
                    <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', minWidth: 0 }}>
                      <input
                        id="jira-in-progress-sync"
                        type="checkbox"
                        checked={runtimeConfig.jiraInProgressSync.enabled}
                        disabled={configBusy}
                        onChange={(event) => void saveJiraInProgressSync(event.target.checked)}
                      />
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>Ask the acting agent to move the linked Jira issue to In Progress</span>
                    </label>
                    <p className="muted" style={{ fontSize: '0.8rem', margin: 0 }}>
                      Off by default. Only works when the acting agent has its own Jira access: Codorq
                      never calls Jira and stores no Jira credentials. When a task with a Jira
                      reference moves to In Progress, the agent is asked to verify and transition the
                      issue, and records the outcome on the task. A Jira outage never blocks or rolls
                      back the Codorq transition. Set {runtimeConfig.jiraInProgressSync.envVar}=true
                      before restart to persist it. Current source: {runtimeConfig.jiraInProgressSync.source}.
                    </p>
                  </div>
                </div>
              )}
              {runtimeConfig.operatorNotifications && (
                <div style={{ marginTop: '1rem', display: 'grid', gap: '0.4rem' }}>
                  <h4 style={{ margin: 0 }}>Operator Push Notifications</h4>
                  <div className="form-grid">
                    <label>UI attention:</label>
                    <code>{runtimeConfig.operatorNotifications.uiImmediate ? 'immediate' : 'disabled'}</code>
                  </div>
                  <div className="form-grid">
                    <label>Slack push:</label>
                    <code>
                      {runtimeConfig.operatorNotifications.pushEnabled ? 'enabled' : 'disabled'}
                      {runtimeConfig.operatorNotifications.dryRun ? ' (dry run)' : ''}
                    </code>
                  </div>
                  <div className="form-grid">
                    <label>Delay:</label>
                    <code>{Math.round(runtimeConfig.operatorNotifications.delayMs / 1000)}s via {runtimeConfig.operatorNotifications.delayEnvVar}</code>
                  </div>
                  <div className="form-grid">
                    <label>Slack channel:</label>
                    <code>{runtimeConfig.operatorNotifications.slackChannel || (runtimeConfig.operatorNotifications.slackConfigured ? 'webhook default' : 'not configured')}</code>
                  </div>
                  <p className="muted" style={{ fontSize: '0.8rem', margin: 0 }}>
                    Push is disabled by default. Pending operator actions still appear in the roster immediately.
                  </p>
                </div>
              )}
              {configMessage && <p className={configMessage.includes('must') || configMessage.includes('Use ') ? 'danger-text' : 'muted'} style={{ fontSize: '0.8rem', margin: 0 }}>{configMessage}</p>}
            </div>
          ) : (
            <p className="muted">Loading config...</p>
          )}
        </section>

        <section {...panelProps('capabilities')}>
          <h3>Agent Capability Matrix</h3>
          <p className="muted" style={{ fontSize: '0.8rem', marginBottom: '0.75rem' }}>
            Maps (family, model) → capability tier 1–6. Used for task routing and consistency checks.
          </p>

          {capabilities.length > 0 ? (
            <div className="admin-table-scroll" role="region" aria-label="Agent capability matrix" tabIndex={0}>
              <table style={{ width: '100%', fontSize: '0.8rem', borderCollapse: 'collapse', marginBottom: '1rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <th style={{ textAlign: 'left', padding: '0.25rem 0.5rem' }}>Family</th>
                    <th style={{ textAlign: 'left', padding: '0.25rem 0.5rem' }}>Model</th>
                    <th style={{ textAlign: 'center', padding: '0.25rem 0.5rem' }}>Tier</th>
                    <th style={{ textAlign: 'left', padding: '0.25rem 0.5rem' }}>Status</th>
                    <th style={{ textAlign: 'left', padding: '0.25rem 0.5rem' }}>Notes</th>
                    <th style={{ padding: '0.25rem 0.5rem' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {capabilities.map((cap) => (
                    <tr key={cap.id} style={{ borderBottom: '1px solid var(--border-color)', opacity: cap.status === 'retired' ? 0.5 : 1 }}>
                      <td style={{ padding: '0.25rem 0.5rem' }}><code>{cap.family}</code></td>
                      <td style={{ padding: '0.25rem 0.5rem' }}><code>{cap.model}</code></td>
                      <td style={{ textAlign: 'center', padding: '0.25rem 0.5rem' }}><strong>{cap.capabilityTier}</strong></td>
                      <td style={{ padding: '0.25rem 0.5rem' }}>
                        <span className={`muted-badge ${cap.status === 'retired' ? '' : 'status-badge status-done'}`} style={{ fontSize: '0.7rem' }}>
                          {cap.status}
                        </span>
                      </td>
                      <td style={{ padding: '0.25rem 0.5rem', color: 'var(--muted-color)' }}>{cap.notes || ''}</td>
                      <td style={{ padding: '0.25rem 0.5rem' }}>
                        <button className="secondary" style={{ padding: '2px 6px', fontSize: '0.75rem' }} onClick={() => editCapability(cap)}>
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted" style={{ fontSize: '0.8rem', marginBottom: '1rem' }}>
              {loading && !hasLoadedCapabilities
                ? 'Loading capability matrix...'
                : hasLoadedCapabilities
                  ? 'No capability entries configured.'
                  : 'Capability matrix unavailable.'}
            </p>
          )}

          <div className="details-grid" style={{ border: '1px solid var(--border-color)', padding: '0.75rem', borderRadius: '4px' }}>
            <strong>Add / Update Entry</strong>
            <div className="form-grid" style={{ marginTop: '0.5rem' }}>
              <label>Family:</label>
              <input type="text" placeholder="claude / antigravity / codex / opencode" value={capFamily} onChange={(e) => setCapFamily(e.target.value)} />
            </div>
            <div className="form-grid">
              <label>Model:</label>
              <input type="text" placeholder="e.g. claude-opus-4-7" value={capModel} onChange={(e) => setCapModel(e.target.value)} />
            </div>
            <div className="form-grid">
              <label>Tier (1–6):</label>
              <input type="number" min={1} max={6} value={capTier} onChange={(e) => setCapTier(Number(e.target.value))} />
            </div>
            <div className="form-grid">
              <label>Notes:</label>
              <input type="text" placeholder="optional" value={capNotes} onChange={(e) => setCapNotes(e.target.value)} />
            </div>
            <div className="form-grid">
              <label>Status:</label>
              <select value={capStatus} onChange={(e) => setCapStatus(e.target.value as 'active' | 'retired')}>
                <option value="active">active</option>
                <option value="retired">retired</option>
              </select>
            </div>
            {capError && <p className="danger-text" style={{ fontSize: '0.8rem' }}>{capError}</p>}
            <div className="button-row" style={{ marginTop: '0.5rem' }}>
              <button disabled={!capFamily || !capModel || capBusy} onClick={() => void saveCapability()}>
                {capBusy ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </section>

      {section === 'execution-environment' && (
        <section {...panelProps('execution-environment')}>
          <ExecutionEnvironmentTab namespace={namespace} />
        </section>
      )}
    </div>
  )
}
