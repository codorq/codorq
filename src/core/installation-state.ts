export type InstallationStatus = 'fresh' | 'existing' | 'unknown'

export interface ReleaseHistorySection {
  version: string
  title: string
  summary: string
  changes: string | null
  requiredAction: string | null
  compatibility: string | null
}

export interface InstallationProbe {
  reachable: boolean
  existingSchema: boolean | null
  appliedMigrationIds: string[]
  error?: 'unreachable' | 'authentication' | 'inspection_failed'
  message?: string
}

export interface InstallationRecord {
  version: string
  recordedAt: string
}

export interface InstallationStateInput {
  targetVersion: string
  record: InstallationRecord | null
  recordReadable?: boolean
  probe: InstallationProbe
  migrationRegistry: Array<{ id: string; description: string }>
  releaseHistory: string
  migrationVersionBaselines?: Record<string, string[]>
  skills?: { driftCount: number | null; summary: string[] }
  hooks?: { ok: boolean | null; driftCount: number | null; summary: string[] }
}

export interface InstallationState {
  status: InstallationStatus
  targetVersion: string
  installedVersion: string | null
  possibleInstalledVersions: string[]
  installedVersionSource: 'installation_record' | 'schema_migrations' | 'unknown'
  database: {
    reachable: boolean
    schemaFound: boolean | null
    message: string | null
  }
  pendingMigrations: Array<{ id: string; description: string }> | null
  upgradePlan: {
    releases: Array<ReleaseHistorySection & { applicability: 'required' | 'possible_already_installed' }>
    releaseHistoryNote: string | null
    skills: { driftCount: number | null; summary: string[] }
    hooks: { ok: boolean | null; driftCount: number | null; summary: string[] }
    backupRequired: boolean
    restartRequired: boolean
    compatibilityNotes: string[]
  }
}

const DEFAULT_MIGRATION_VERSION_BASELINES: Record<string, string[]> = {
  '0.1.0': ['20260531_terminal_bindings_replaced_by', '20260601_terminal_bindings_unique_live_index'],
  '0.2.0': [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking'
  ],
  '0.3.0': [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking',
    '20260818_review_findings_blocking_drop_not_null'
  ],
  '0.4.0': [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking',
    '20260818_review_findings_blocking_drop_not_null',
    '20260902_terminal_bindings_tmux_pane_id',
    '20260903_conversation_messages_lineage_key'
  ],
  '0.4.1': [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking',
    '20260818_review_findings_blocking_drop_not_null',
    '20260902_terminal_bindings_tmux_pane_id',
    '20260903_conversation_messages_lineage_key',
    '20260906_releases_v1'
  ],
  // The 0.4.1 distributed package and 0.4.2 local candidate carried the same migration set.
  // Preserve that ambiguity instead of attributing an exact package version to the database.
  '0.4.2': [
    '20260531_terminal_bindings_replaced_by',
    '20260601_terminal_bindings_unique_live_index',
    '20260724_terminal_bindings_context_usage',
    '20260725_agent_checkpoint',
    '20260730_sessions_mcp_transport_session_id',
    '20260803_task_metadata_bounded_state',
    '20260816_review_findings_blocking',
    '20260818_review_findings_blocking_drop_not_null',
    '20260902_terminal_bindings_tmux_pane_id',
    '20260903_conversation_messages_lineage_key',
    '20260906_releases_v1'
  ]
}

export function parseReleaseHistory(markdown: string): ReleaseHistorySection[] {
  const headings = [...markdown.matchAll(/^##\s+(.+?)\s*$/gm)]
  const sections: ReleaseHistorySection[] = []
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i]
    const title = heading[1].trim()
    const version = title.match(/(?:Unreleased target\s*[—-]\s*)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1]
    if (!version) continue
    const start = (heading.index ?? 0) + heading[0].length
    const end = i + 1 < headings.length ? (headings[i + 1].index ?? markdown.length) : markdown.length
    const body = markdown.slice(start, end).trim()
    const requiredAction = sectionText(body, 'Required operator action')
    const compatibility = sectionText(body, 'Compatibility boundary')
    const changes = sectionText(body, "What's new since") ?? sectionText(body, "What's new since the preceding version")
    sections.push({
      version,
      title,
      summary: (body.split(/\n(?=###\s|##\s)/)[0] || body).trim(),
      changes,
      requiredAction,
      compatibility
    })
  }
  return sections
}

function sectionText(body: string, heading: string): string | null {
  const headings = [...body.matchAll(/^###\s+(.+?)\s*$/gm)]
  const index = headings.findIndex((match) => {
    const title = match[1].trim()
    return title === heading || title.startsWith(`${heading} `)
  })
  if (index < 0) return null
  const current = headings[index]
  const start = (current.index ?? 0) + current[0].length
  const end = index + 1 < headings.length ? (headings[index + 1].index ?? body.length) : body.length
  return body.slice(start, end).trim() || null
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { numbers: number[]; prerelease: string | null } => {
    const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
    if (!match) throw new Error(`Unsupported release version: ${value}`)
    return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] ?? null }
  }
  const a = parse(left)
  const b = parse(right)
  for (let i = 0; i < 3; i += 1) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i]
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  return a.prerelease.localeCompare(b.prerelease)
}

export function inferVersionFromMigrations(
  appliedIds: string[],
  baselines: Record<string, string[]> = DEFAULT_MIGRATION_VERSION_BASELINES
): string | null {
  const candidates = inferVersionCandidatesFromMigrations(appliedIds, baselines)
  return candidates.length === 1 ? candidates[0] : null
}

export function inferVersionCandidatesFromMigrations(
  appliedIds: string[],
  baselines: Record<string, string[]> = DEFAULT_MIGRATION_VERSION_BASELINES
): string[] {
  const applied = new Set(appliedIds)
  const matches = Object.entries(baselines)
    .filter(([, ids]) => ids.length === applied.size && ids.every((id) => applied.has(id)))
    .map(([version]) => version)
    .sort(compareVersions)
  return matches
}

export function computeInstallationState(input: InstallationStateInput): InstallationState {
  const schemaFound = input.probe.existingSchema
  const possibleInstalledVersions = input.record
    ? [input.record.version]
    : input.probe.reachable && schemaFound
      ? inferVersionCandidatesFromMigrations(input.probe.appliedMigrationIds, input.migrationVersionBaselines)
      : []
  const installedVersion = possibleInstalledVersions.length === 1 ? possibleInstalledVersions[0] : null
  const installedVersionSource = input.record
    ? 'installation_record'
    : possibleInstalledVersions.length > 0
      ? 'schema_migrations'
      : 'unknown'

  // Fresh is safe only after a successful probe established that the configured database has no
  // Codorq schema. A record, a schema, or an unavailable probe can never be called fresh.
  const status: InstallationStatus = input.record || schemaFound === true
    ? 'existing'
    : input.probe.reachable && schemaFound === false && input.recordReadable !== false
      ? 'fresh'
      : 'unknown'

  const pendingMigrations = input.probe.reachable
    ? input.migrationRegistry.filter((migration) => !input.probe.appliedMigrationIds.includes(migration.id))
    : null
  const releaseSections = parseReleaseHistory(input.releaseHistory)
  const oldestPossibleVersion = possibleInstalledVersions[0]
  const releases = oldestPossibleVersion
    ? releaseSections
      .filter((section) => compareVersions(section.version, oldestPossibleVersion) > 0 && compareVersions(section.version, input.targetVersion) <= 0)
      .sort((a, b) => compareVersions(a.version, b.version))
      .map((section) => ({
        ...section,
        applicability: possibleInstalledVersions.includes(section.version) ? 'possible_already_installed' as const : 'required' as const
      }))
    : []
  const upgrade = possibleInstalledVersions.some((version) => compareVersions(version, input.targetVersion) < 0)
  const migrationStateNeedsAttention = status !== 'fresh' && (pendingMigrations === null || pendingMigrations.length > 0)
  const skills = input.skills ?? { driftCount: 0, summary: [] }
  const hooks = input.hooks ?? { ok: true, driftCount: 0, summary: [] }
  const compatibilityNotes = releases.flatMap((release) => release.compatibility
    ? [`${release.version}: ${release.compatibility}`]
    : release.version === input.targetVersion
      ? [`${release.version}: no compatibility boundary is published in RELEASE_HISTORY.md yet.`]
      : [])

  return {
    status,
    targetVersion: input.targetVersion,
    installedVersion,
    possibleInstalledVersions,
    installedVersionSource,
    database: {
      reachable: input.probe.reachable,
      schemaFound,
      message: input.probe.message ?? (input.probe.reachable ? null : 'PostgreSQL is unavailable. Check that it is running and verify the CODORQ_PG_* connection settings.')
    },
    pendingMigrations,
    upgradePlan: {
      releases,
      releaseHistoryNote: releaseSections.length === 0
        ? 'Release history is unavailable; confirm the package history before using a release-by-release upgrade plan.'
        : possibleInstalledVersions.length > 1
        ? `schema_migrations matches multiple package baselines (${possibleInstalledVersions.join(', ')}); sections marked possibly already installed need confirmation.`
        : possibleInstalledVersions.length === 1
          ? null
          : 'Installed version could not be established. The database is not treated as fresh; confirm its version before using a release-by-release upgrade plan.',
      skills,
      hooks,
      backupRequired: migrationStateNeedsAttention || upgrade,
      restartRequired: migrationStateNeedsAttention || upgrade,
      compatibilityNotes
    }
  }
}
