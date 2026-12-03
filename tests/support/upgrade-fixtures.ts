import Database from 'better-sqlite3'
import type pg from 'pg'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type BaselineVersion = '0.1.0' | '0.2.0' | '0.3.0-r5'

export interface ProvenanceRecord {
  version: BaselineVersion
  sourceAuthority: string
  gitCommitOrTag: string
  archiveSha256?: string
  schemaDescription: string
  evidenceGapNotes?: string
  migrationsApplied: string[]
}

export const PROVENANCE_RECORDS: Record<BaselineVersion, ProvenanceRecord> = {
  '0.1.0': {
    version: '0.1.0',
    sourceAuthority: 'shipped 0.1.0 release tag and package artifact',
    gitCommitOrTag: 'internal-zip-0.1.0-20260614',
    schemaDescription:
      'Initial 29-table schema. Migrations: 20260531_terminal_bindings_replaced_by and 20260601_terminal_bindings_unique_live_index. Lacks agent_checkpoint, context_usage_json, mcp_transport_session_id, review_findings.blocking, workspace_events, workspace_event_acknowledgements, and workspace_events triggers.',
    evidenceGapNotes:
      'The raw 0.1.0 postgres_schema.ts defined lessons (referencing dream_runs) before dream_runs was defined, which fails DDL on empty Postgres schemas. The test fixture reconstructs this faithful baseline by creating parent tables (workspaces, dream_runs) before dependent child foreign keys, matching the fix committed in e24b8ec for 0.3.0.',
    migrationsApplied: [
      '20260531_terminal_bindings_replaced_by',
      '20260601_terminal_bindings_unique_live_index'
    ]
  },
  '0.2.0': {
    version: '0.2.0',
    sourceAuthority: 'shipped 0.2.0 release commit and package artifact',
    gitCommitOrTag: '17d9316 (chore(release): bump version to 0.2.0)',
    schemaDescription:
      '30-table schema adding agent_checkpoint, context_usage_json, mcp_transport_session_id, and review_findings.blocking. 7 migrations applied through 20260816_review_findings_blocking. In live deployments, review_findings.blocking was erroneously NOT NULL, necessitating migration 20260818. Lacks workspace_events, workspace_event_acknowledgements, and triggers.',
    evidenceGapNotes:
      'Reconstructed Postgres fixture positions dream_runs before lessons and enforces NOT NULL on review_findings.blocking to directly exercise migration 20260818_review_findings_blocking_drop_not_null.',
    migrationsApplied: [
      '20260531_terminal_bindings_replaced_by',
      '20260601_terminal_bindings_unique_live_index',
      '20260724_terminal_bindings_context_usage',
      '20260725_agent_checkpoint',
      '20260730_sessions_mcp_transport_session_id',
      '20260803_task_metadata_bounded_state',
      '20260816_review_findings_blocking'
    ]
  },
  '0.3.0-r5': {
    version: '0.3.0-r5',
    sourceAuthority: 'shipped 0.3.0 candidate r5 handoff archive and commit',
    gitCommitOrTag: '55b6800f532a4c769810d7732eea0d1cab3796d8',
    archiveSha256: 'a48ada6f4712ff7815cd254f64c794f212a8bfbb298e26d07f5ba6e42bf87510',
    schemaDescription:
      'All 8 versioned migrations applied including 20260818_review_findings_blocking_drop_not_null. Precedes 0.4.0 workspace_events ledger, acknowledgements table, and event triggers.',
    migrationsApplied: [
      '20260531_terminal_bindings_replaced_by',
      '20260601_terminal_bindings_unique_live_index',
      '20260724_terminal_bindings_context_usage',
      '20260725_agent_checkpoint',
      '20260730_sessions_mcp_transport_session_id',
      '20260803_task_metadata_bounded_state',
      '20260816_review_findings_blocking',
      '20260818_review_findings_blocking_drop_not_null'
    ]
  }
}

export interface BaselineFixtureData {
  version: BaselineVersion
  workspaceId: string
  taskListId: string
  taskId: string
  findingId: string
  qaId: string
  memoryDocPath: string
  lessonId: string
  sessionId: string
  bindingId: string
  checkpointAgentId?: string
}

const FIXTURES_DIR = new URL('../fixtures/upgrades', import.meta.url).pathname

function getSql(file: string): string {
  return readFileSync(join(FIXTURES_DIR, file), 'utf8')
}

export function createBaselineSqlite(version: BaselineVersion, dbPath: string): BaselineFixtureData {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')

  const is010 = version === '0.1.0'
  const is020 = version === '0.2.0'
  const is030 = version === '0.3.0-r5'

  // 1. Execute exact shipped SQLite schema for this baseline
  const sqlFile = is010 ? 'sqlite-010.sql' : is020 ? 'sqlite-020.sql' : 'sqlite-030.sql'
  db.exec(getSql(sqlFile))

  // 2. Insert applied migrations into schema_migrations for the baseline
  const provenance = PROVENANCE_RECORDS[version]
  const insertMig = db.prepare('INSERT INTO schema_migrations (id, description, applied_at) VALUES (?, ?, ?)')
  for (const migId of provenance.migrationsApplied) {
    insertMig.run(migId, `Migration ${migId} from ${version}`, '2026-06-01T00:00:00.000Z')
  }

  // 3. Set schema_meta version
  db.prepare('INSERT INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
    'version',
    version === '0.3.0-r5' ? '0.3.0' : version,
    '2026-06-01T00:00:00.000Z'
  )

  // 4. Insert representative durable state
  const vTag = version.replace(/[^a-zA-Z0-9]/g, '_')
  const workspaceId = `ws_${vTag}`
  const taskListId = `work::workspace-${workspaceId}`
  const taskId = `task_${vTag}`
  const findingId = `rf_${vTag}`
  const qaId = `qa_${vTag}`
  const memoryDocPath = `memory/notes/doc_${vTag}.md`
  const lessonId = `les_${vTag}`
  const sessionId = `sess_${vTag}`
  const agentId = `agent_${vTag}`
  const bindingId = `bind_${vTag}`
  const now = '2026-06-01T12:00:00.000Z'

  db.prepare(`
    INSERT INTO workspaces (id, title, namespace, primary_path, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)
  `).run(workspaceId, `Workspace for ${version}`, 'work', `/tmp/${workspaceId}`, now, now)

  db.prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, session_id, status, registered_at, updated_at)
    VALUES (?, ?, 'dev', 'agent_dev', '[]', ?, 'active', ?, ?)
  `).run(agentId, workspaceId, sessionId, now, now)

  if (is010) {
    db.prepare(`
      INSERT INTO sessions (id, agent, agent_id, workspace_id, status, created_at, updated_at)
      VALUES (?, 'dev', ?, ?, 'active', ?, ?)
    `).run(sessionId, agentId, workspaceId, now, now)

    db.prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, status, created_at, updated_at)
      VALUES (?, ?, ?, 'live', ?, ?)
    `).run(bindingId, workspaceId, agentId, now, now)
  } else {
    db.prepare(`
      INSERT INTO sessions (id, agent, agent_id, workspace_id, status, mcp_transport_session_id, created_at, updated_at)
      VALUES (?, 'dev', ?, ?, 'active', ?, ?, ?)
    `).run(sessionId, agentId, workspaceId, `mcp_${vTag}`, now, now)

    db.prepare(`
      INSERT INTO terminal_bindings (id, workspace_id, agent_id, status, context_usage_json, created_at, updated_at)
      VALUES (?, ?, ?, 'live', '{"tokens":3500}', ?, ?)
    `).run(bindingId, workspaceId, agentId, now, now)

    db.prepare(`
      INSERT INTO agent_checkpoint (workspace_id, agent_id, active_task_id, status, touched_files_json, updated_at)
      VALUES (?, ?, ?, 'active', '["src/core.ts"]', ?)
    `).run(workspaceId, agentId, taskId, now)
  }

  db.prepare(`
    INSERT INTO task_lists (id, title, created_at, updated_at)
    VALUES (?, 'Default', ?, ?)
  `).run(taskListId, now, now)

  // For 0.1.0 and 0.2.0, supply uncompacted metadata to verify 20260803 compaction
  const metadataJson = is010
    ? JSON.stringify({
        assignedAgentId: agentId,
        customLegacyAttr: `legacy_value_${vTag}`,
        uncompactedWeight: 100
      })
    : JSON.stringify({ assignedAgentId: agentId, executionHint: 'quick' })

  db.prepare(`
    INSERT INTO tasks (id, list_id, title, status, priority, complexity, metadata_json, created_at, updated_at)
    VALUES (?, ?, ?, 'ready', 1, 2, ?, ?, ?)
  `).run(taskId, taskListId, `Task from ${version}`, metadataJson, now, now)

  if (is010) {
    db.prepare(`
      INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'high', 'bug', ?, 'Finding detail', 'open', ?, ?)
    `).run(findingId, workspaceId, taskId, agentId, `Finding from ${version}`, now, now)
  } else {
    db.prepare(`
      INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, blocking, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'high', 'bug', ?, 'Finding detail', 'open', 1, ?, ?)
    `).run(findingId, workspaceId, taskId, agentId, `Finding from ${version}`, now, now)
  }

  db.prepare(`
    INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, notes, created_at)
    VALUES (?, ?, ?, ?, 'passed', '[]', ?, ?)
  `).run(qaId, workspaceId, taskId, agentId, `QA passed in ${version}`, now)

  db.prepare(`
    INSERT INTO memory_docs (path, scope, project_path, content, updated_at)
    VALUES (?, 'notes', ?, ?, ?)
  `).run(memoryDocPath, `/tmp/${workspaceId}`, `Durable content for ${version}`, now)

  db.prepare(`
    INSERT INTO lessons (id, session_id, category, title, insight, created_at, updated_at)
    VALUES (?, ?, 'debugging', ?, ?, ?, ?)
  `).run(lessonId, sessionId, `Lesson from ${version}`, `Always verify upgrades from ${version}`, now, now)

  db.close()

  return {
    version,
    workspaceId,
    taskListId,
    taskId,
    findingId,
    qaId,
    memoryDocPath,
    lessonId,
    sessionId,
    bindingId,
    checkpointAgentId: is010 ? undefined : agentId
  }
}

export async function createBaselinePostgres(
  version: BaselineVersion,
  pool: pg.Pool,
  schemaName: string
): Promise<BaselineFixtureData> {
  const is010 = version === '0.1.0'
  const is020 = version === '0.2.0'
  const is030 = version === '0.3.0-r5'

  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`)
  const client = await pool.connect()

  try {
    await client.query(`SET search_path TO ${schemaName}`)

    // 1. Execute exact shipped Postgres schema for this baseline
    const sqlFile = is010 ? 'postgres-010.sql' : is020 ? 'postgres-020.sql' : 'postgres-030.sql'
    await client.query(getSql(sqlFile))

    // For 0.2.0, simulate the documented live deployment state where review_findings.blocking was NOT NULL
    if (is020) {
      await client.query('ALTER TABLE review_findings ALTER COLUMN blocking SET NOT NULL')
    }

    // 2. Insert baseline migrations
    const provenance = PROVENANCE_RECORDS[version]
    for (const migId of provenance.migrationsApplied) {
      await client.query(
        'INSERT INTO schema_migrations (id, description, applied_at) VALUES ($1, $2, now())',
        [migId, `Migration ${migId} from ${version}`]
      )
    }

    // 3. Set schema_meta
    await client.query(
      'INSERT INTO schema_meta (key, value, updated_at) VALUES ($1, $2, now())',
      ['version', version === '0.3.0-r5' ? '0.3.0' : version]
    )

    // 4. Insert representative durable state
    const vTag = version.replace(/[^a-zA-Z0-9]/g, '_')
    const workspaceId = `ws_${vTag}`
    const taskListId = `work::workspace-${workspaceId}`
    const taskId = `task_${vTag}`
    const findingId = `rf_${vTag}`
    const qaId = `qa_${vTag}`
    const memoryDocPath = `memory/notes/doc_${vTag}.md`
    const lessonId = `les_${vTag}`
    const sessionId = `sess_${vTag}`
    const agentId = `agent_${vTag}`
    const bindingId = `bind_${vTag}`

    await client.query(`
      INSERT INTO workspaces (id, title, namespace, primary_path, status, created_at, updated_at)
      VALUES ($1, $2, 'work', $3, 'active', now(), now())
    `, [workspaceId, `Workspace for ${version}`, `/tmp/${workspaceId}`])

    await client.query(`
      INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, session_id, status, registered_at, updated_at)
      VALUES ($1, $2, 'dev', 'agent_dev', '[]', $3, 'active', now(), now())
    `, [agentId, workspaceId, sessionId])

    if (is010) {
      await client.query(`
        INSERT INTO sessions (id, agent, agent_id, workspace_id, status, created_at, updated_at)
        VALUES ($1, 'dev', $2, $3, 'active', now(), now())
      `, [sessionId, agentId, workspaceId])

      await client.query(`
        INSERT INTO terminal_bindings (id, workspace_id, agent_id, status, created_at, updated_at)
        VALUES ($1, $2, $3, 'live', now(), now())
      `, [bindingId, workspaceId, agentId])
    } else {
      await client.query(`
        INSERT INTO sessions (id, agent, agent_id, workspace_id, status, mcp_transport_session_id, created_at, updated_at)
        VALUES ($1, 'dev', $2, $3, 'active', $4, now(), now())
      `, [sessionId, agentId, workspaceId, `mcp_${vTag}`])

      await client.query(`
        INSERT INTO terminal_bindings (id, workspace_id, agent_id, status, context_usage_json, created_at, updated_at)
        VALUES ($1, $2, $3, 'live', '{"tokens":3500}', now(), now())
      `, [bindingId, workspaceId, agentId])

      await client.query(`
        INSERT INTO agent_checkpoint (workspace_id, agent_id, active_task_id, status, touched_files_json, updated_at)
        VALUES ($1, $2, $3, 'active', '["src/core.ts"]', now())
      `, [workspaceId, agentId, taskId])
    }

    await client.query(`
      INSERT INTO task_lists (id, title, created_at, updated_at)
      VALUES ($1, 'Default', now(), now())
    `, [taskListId])

    const metadataJson = is010
      ? JSON.stringify({
          assignedAgentId: agentId,
          customLegacyAttr: `legacy_value_${vTag}`,
          uncompactedWeight: 100
        })
      : JSON.stringify({ assignedAgentId: agentId, executionHint: 'quick' })

    await client.query(`
      INSERT INTO tasks (id, list_id, title, status, priority, complexity, metadata_json, created_at, updated_at)
      VALUES ($1, $2, $3, 'ready', 1, 2, $4, now(), now())
    `, [taskId, taskListId, `Task from ${version}`, metadataJson])

    if (is010) {
      await client.query(`
        INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, 'high', 'bug', $5, 'Finding detail', 'open', now(), now())
      `, [findingId, workspaceId, taskId, agentId, `Finding from ${version}`])
    } else {
      await client.query(`
        INSERT INTO review_findings (id, workspace_id, task_id, author_agent_id, severity, category, title, detail, status, blocking, created_at, updated_at)
        VALUES ($1, $2, $3, $4, 'high', 'bug', $5, 'Finding detail', 'open', true, now(), now())
      `, [findingId, workspaceId, taskId, agentId, `Finding from ${version}`])
    }

    await client.query(`
      INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, notes, created_at)
      VALUES ($1, $2, $3, $4, 'passed', '[]', $5, now())
    `, [qaId, workspaceId, taskId, agentId, `QA passed in ${version}`])

    await client.query(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at)
      VALUES ($1, 'notes', $2, $3, now())
    `, [memoryDocPath, `/tmp/${workspaceId}`, `Durable content for ${version}`])

    await client.query(`
      INSERT INTO lessons (id, session_id, category, title, insight, created_at, updated_at)
      VALUES ($1, $2, 'debugging', $3, $4, now(), now())
    `, [lessonId, sessionId, `Lesson from ${version}`, `Always verify upgrades from ${version}`])

    return {
      version,
      workspaceId,
      taskListId,
      taskId,
      findingId,
      qaId,
      memoryDocPath,
      lessonId,
      sessionId,
      bindingId,
      checkpointAgentId: is010 ? undefined : agentId
    }
  } finally {
    client.release()
  }
}
