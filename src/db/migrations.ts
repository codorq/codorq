import { CONTEXT_DIRECTIVE_SCHEMA } from '../core/context-directive-protocol.js'
import type pg from 'pg'
import type Database from 'better-sqlite3'
import { compactLegacyTaskMetadata } from './task-metadata-compaction.js'
import { LEAD_WAKE_CADENCE_SCHEMA } from '../core/lead-wake-cadence.js'
import { LEAD_WAKE_SUPERVISION_SCHEMA } from '../core/lead-wake-supervision.js'
import { runTaskWorkflowUpgrade } from './task-workflow-upgrade.js'

export interface Migration {
  id: string
  description: string
  up(db: pg.Pool | Database.Database, engine: 'postgres' | 'sqlite'): Promise<void> | void
}

// Ordered registry of all versioned migrations. Add new entries at the end only.
export const MIGRATIONS: Migration[] = [
  {
    id: '20260531_terminal_bindings_replaced_by',
    description: 'Add replaced_by_agent_id column to terminal_bindings table',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE terminal_bindings ADD COLUMN IF NOT EXISTS replaced_by_agent_id TEXT')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(terminal_bindings)') as any[]
        const hasCol = info.some((col) => col.name === 'replaced_by_agent_id')
        if (!hasCol) {
          sqlite.prepare('ALTER TABLE terminal_bindings ADD COLUMN replaced_by_agent_id TEXT').run()
        }
      }
    }
  },
  {
    id: '20260601_terminal_bindings_unique_live_index',
    description: 'Update idx_terminal_bindings_unique_live index to exclude replaced bindings',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('DROP INDEX IF EXISTS idx_terminal_bindings_unique_live')
        await pool.query("CREATE UNIQUE INDEX idx_terminal_bindings_unique_live ON terminal_bindings(workspace_id, agent_id) WHERE status <> 'replaced'")
      } else {
        const sqlite = db as any
        sqlite.prepare('DROP INDEX IF EXISTS idx_terminal_bindings_unique_live').run()
        sqlite.prepare("CREATE UNIQUE INDEX idx_terminal_bindings_unique_live ON terminal_bindings(workspace_id, agent_id) WHERE status <> 'replaced'").run()
      }
    }
  },
  {
    id: '20260724_terminal_bindings_context_usage',
    description: 'Add context_usage_json column to terminal_bindings table (Pillar 2 context measurement)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE terminal_bindings ADD COLUMN IF NOT EXISTS context_usage_json TEXT')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(terminal_bindings)') as any[]
        const hasCol = info.some((col) => col.name === 'context_usage_json')
        if (!hasCol) {
          sqlite.prepare('ALTER TABLE terminal_bindings ADD COLUMN context_usage_json TEXT').run()
        }
      }
    }
  },
  {
    id: '20260725_agent_checkpoint',
    description: 'Add per-agent structured checkpoint table for compact-resume re-injection (Pillar 2 Slice 6)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query(`
          CREATE TABLE IF NOT EXISTS agent_checkpoint (
            workspace_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            active_task_id TEXT,
            status TEXT,
            touched_files_json TEXT NOT NULL DEFAULT '[]',
            next_steps_json TEXT NOT NULL DEFAULT '[]',
            open_questions_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (workspace_id, agent_id),
            FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
          )
        `)
      } else {
        const sqlite = db as any
        sqlite.prepare(`
          CREATE TABLE IF NOT EXISTS agent_checkpoint (
            workspace_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            active_task_id TEXT,
            status TEXT,
            touched_files_json TEXT NOT NULL DEFAULT '[]',
            next_steps_json TEXT NOT NULL DEFAULT '[]',
            open_questions_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (workspace_id, agent_id),
            FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
          )
        `).run()
      }
    }
  },
  {
    id: '20260730_sessions_mcp_transport_session_id',
    description: 'Add mcp_transport_session_id column to sessions so the transport->runtime binding survives a runtime restart (task 7d7a55e6)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mcp_transport_session_id TEXT')
        await pool.query('CREATE INDEX IF NOT EXISTS idx_sessions_mcp_transport_session_id ON sessions(mcp_transport_session_id)')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(sessions)') as any[]
        if (!info.some((col) => col.name === 'mcp_transport_session_id')) {
          sqlite.prepare('ALTER TABLE sessions ADD COLUMN mcp_transport_session_id TEXT').run()
        }
        sqlite.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_mcp_transport_session_id ON sessions(mcp_transport_session_id)').run()
      }
    }
  },
  {
    id: '20260803_task_metadata_bounded_state',
    description: 'Archive out-of-contract task metadata into task_metadata_archived events and compact the task rows (task 70a4b0b6)',
    up: async (db, engine) => {
      await compactLegacyTaskMetadata(db, engine)
    }
  },
  {
    id: '20260816_review_findings_blocking',
    description: 'Add explicit blocking flag to review_findings so a reviewer can record a non-blocking finding without inverting the verdict (task fdedbe35)',
    up: async (db, engine) => {
      // Nullable with no default on purpose. NULL means "the author did not say",
      // which is exactly the pre-existing population, and those rows must keep
      // falling through to the severity/category heuristic rather than being
      // silently reclassified as blocking or non-blocking by a backfill.
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE review_findings ADD COLUMN IF NOT EXISTS blocking BOOLEAN')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(review_findings)') as any[]
        if (!info.some((col) => col.name === 'blocking')) {
          sqlite.prepare('ALTER TABLE review_findings ADD COLUMN blocking INTEGER').run()
        }
      }
    }
  },
  {
    id: '20260818_review_findings_blocking_drop_not_null',
    description: 'Drop a NOT NULL constraint on review_findings.blocking if present: the column is nullable-by-design (task fdedbe35) but at least one live Postgres deployment had it as NOT NULL, which fails every review_finding_create/update call that omits the optional field (task bfa395d2)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE review_findings ALTER COLUMN blocking DROP NOT NULL')
      }
      // SQLite has no ALTER COLUMN DROP NOT NULL, and the column was declared
      // nullable (INTEGER, no NOT NULL) since it was first added, so there is
      // nothing to do on that engine.
    }
  },
  {
    id: '20260902_terminal_bindings_tmux_pane_id',
    description: 'Add tmux_pane_id column to terminal_bindings: the stable %N pane identity, distinct from the mutable pane index',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE terminal_bindings ADD COLUMN IF NOT EXISTS tmux_pane_id TEXT')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(terminal_bindings)') as any[]
        const hasCol = info.some((col) => col.name === 'tmux_pane_id')
        if (!hasCol) {
          sqlite.prepare('ALTER TABLE terminal_bindings ADD COLUMN tmux_pane_id TEXT').run()
        }
      }
    }
  },
  {
    id: '20260903_conversation_messages_lineage_key',
    description: 'Key conversation history by a stable logical-agent lineage instead of the transient backend agent id (finding 87560ad4): rotating an identity used to split a per-agent transcript in two and store the same source_id twice in the workspace view',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query('ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS lineage_key TEXT')
        await pool.query('UPDATE conversation_messages SET lineage_key = COALESCE(display_name, agent_id) WHERE lineage_key IS NULL')
        // Rows that already duplicated across a rotation would block the unique index; the newest
        // copy of each (lineage, source) is the one to keep, since it carries the current identity.
        await pool.query(`DELETE FROM conversation_messages WHERE id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY workspace_id, lineage_key, source_id ORDER BY id DESC) AS rn
            FROM conversation_messages
          ) ranked WHERE ranked.rn > 1
        )`)
        // NOT NULL matters as much as the index: a unique index treats NULLs as distinct, so a
        // nullable lineage would let a writer that omits the column bypass dedupe entirely.
        await pool.query('ALTER TABLE conversation_messages ALTER COLUMN lineage_key SET NOT NULL')
        await pool.query('ALTER TABLE conversation_messages DROP CONSTRAINT IF EXISTS conversation_messages_workspace_id_agent_id_source_id_key')
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_lineage_source ON conversation_messages(workspace_id, lineage_key, source_id)')
        await pool.query('CREATE INDEX IF NOT EXISTS idx_conversation_messages_lineage ON conversation_messages(workspace_id, lineage_key, occurred_at, id)')
        return
      }
      const sqlite = db as any
      const info = sqlite.pragma('table_info(conversation_messages)') as any[]
      if (info.length === 0) return
      if (!info.some((col) => col.name === 'lineage_key')) {
        sqlite.prepare('ALTER TABLE conversation_messages ADD COLUMN lineage_key TEXT').run()
      }
      sqlite.prepare('UPDATE conversation_messages SET lineage_key = COALESCE(display_name, agent_id) WHERE lineage_key IS NULL').run()
      sqlite.prepare(`DELETE FROM conversation_messages WHERE id NOT IN (
        SELECT MAX(id) FROM conversation_messages GROUP BY workspace_id, lineage_key, source_id
      )`).run()
      // SQLite cannot add NOT NULL to an existing column, nor drop the superseded
      // (workspace, agent, source) UNIQUE, so the table is rebuilt. Without this a migrated
      // database stays structurally weaker than a fresh one: nullable lineage keys slip past the
      // unique index, and the old agent-keyed constraint lingers.
      sqlite.exec(`CREATE TABLE conversation_messages_lineage_rebuild (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        display_name TEXT,
        session_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('operator', 'agent')),
        content TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        source_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        lineage_key TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      )`)
      sqlite.exec(`INSERT INTO conversation_messages_lineage_rebuild
        (id, workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key)
        SELECT id, workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key
        FROM conversation_messages`)
      sqlite.exec('DROP TABLE conversation_messages')
      sqlite.exec('ALTER TABLE conversation_messages_lineage_rebuild RENAME TO conversation_messages')
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_lineage_source ON conversation_messages(workspace_id, lineage_key, source_id)')
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_conversation_messages_lineage ON conversation_messages(workspace_id, lineage_key, occurred_at, id)')
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_conversation_messages_agent ON conversation_messages(workspace_id, agent_id, occurred_at, id)')
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_conversation_messages_workspace ON conversation_messages(workspace_id, occurred_at, id)')
    }
  },
  {
    id: '20260906_releases_v1',
    description: 'Add workspace-scoped releases, tasks.release_id membership and release_events (task ba0fe7bc, contract RELEASE_PLANNING_V1). No backfill: every existing task stays in Backlog (release_id NULL).',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query(`CREATE TABLE IF NOT EXISTS releases (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          version TEXT,
          start_date DATE,
          target_date DATE,
          rank INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'planned',
          predecessor_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          released_at TIMESTAMPTZ,
          metadata_json TEXT,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        )`)
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_rank ON releases(workspace_id, rank)')
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_name ON releases(workspace_id, lower(name))')
        await pool.query('CREATE INDEX IF NOT EXISTS idx_releases_workspace_state ON releases(workspace_id, state)')
        await pool.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS release_id TEXT REFERENCES releases(id) ON DELETE RESTRICT')
        await pool.query('CREATE INDEX IF NOT EXISTS idx_tasks_release_id ON tasks(release_id)')
        await pool.query(`CREATE TABLE IF NOT EXISTS release_events (
          id SERIAL PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
          event_type TEXT NOT NULL,
          actor_agent_id TEXT,
          payload_json TEXT,
          created_at TIMESTAMPTZ NOT NULL
        )`)
        return
      }
      const sqlite = db as any
      sqlite.exec(`CREATE TABLE IF NOT EXISTS releases (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        version TEXT,
        start_date TEXT,
        target_date TEXT,
        rank INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'planned',
        predecessor_release_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        released_at TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
        FOREIGN KEY (predecessor_release_id) REFERENCES releases(id) ON DELETE SET NULL
      )`)
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_rank ON releases(workspace_id, rank)')
      sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_name ON releases(workspace_id, lower(name))')
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_releases_workspace_state ON releases(workspace_id, state)')
      const info = sqlite.pragma('table_info(tasks)') as any[]
      if (!info.some((col) => col.name === 'release_id')) {
        // SQLite ALTER TABLE ADD COLUMN accepts a REFERENCES clause; ON DELETE RESTRICT is the default action.
        sqlite.prepare('ALTER TABLE tasks ADD COLUMN release_id TEXT REFERENCES releases(id)').run()
      }
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_release_id ON tasks(release_id)')
      sqlite.exec(`CREATE TABLE IF NOT EXISTS release_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        release_id TEXT,
        event_type TEXT NOT NULL,
        actor_agent_id TEXT,
        payload_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
        FOREIGN KEY (release_id) REFERENCES releases(id) ON DELETE SET NULL
      )`)
    }
  },
  {
    id: '20260920_release_execution_policy',
    description: 'Add releases.execution_mode (planning_only|selective|open) and tasks.release_execution (inherit|allow_early|hold) for policy-aware dispatch (task 4081bcaa). Existing releases are backfilled from lifecycle state so dispatch behavior is unchanged: active becomes open, every other state becomes planning_only.',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        // The backfill runs only when this migration actually adds the column. Re-running it
        // unconditionally would overwrite an execution mode the operator has since chosen, which
        // is exactly what the SQLite branch below guards against with its pragma check.
        const existing = await pool.query(
          "SELECT 1 FROM information_schema.columns WHERE table_name = 'releases' AND column_name = 'execution_mode' AND table_schema = current_schema()"
        )
        if (existing.rowCount === 0) {
          await pool.query("ALTER TABLE releases ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'planning_only'")
          await pool.query("UPDATE releases SET execution_mode = 'open' WHERE state = 'active'")
        }
        await pool.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS release_execution TEXT')
        await pool.query('CREATE INDEX IF NOT EXISTS idx_releases_workspace_execution_mode ON releases(workspace_id, execution_mode)')
        return
      }
      const sqlite = db as any
      const releaseInfo = sqlite.pragma('table_info(releases)') as any[]
      if (!releaseInfo.some((col) => col.name === 'execution_mode')) {
        sqlite.prepare("ALTER TABLE releases ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'planning_only'").run()
        sqlite.prepare("UPDATE releases SET execution_mode = 'open' WHERE state = 'active'").run()
      }
      const taskInfo = sqlite.pragma('table_info(tasks)') as any[]
      if (!taskInfo.some((col) => col.name === 'release_execution')) {
        sqlite.prepare('ALTER TABLE tasks ADD COLUMN release_execution TEXT').run()
      }
      sqlite.exec('CREATE INDEX IF NOT EXISTS idx_releases_workspace_execution_mode ON releases(workspace_id, execution_mode)')
    }
  },
  {
    id: '20260907_conversation_redaction_provenance',
    description: "Record whether conversation redaction ran on each row (contract OPERATOR_LEAD_CONVERSATION_CONTRACT G2/G8, task 5568c23f). Deliberately NO backfill: rows written before this column cannot be proven redacted, so they stay NULL and are withheld from reads and exports rather than marked safe.",
    up: async (db, engine) => {
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query("ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS redaction_state TEXT")
        // No UPDATE. A backfill here would assert something about rows nobody can verify, which is
        // the exact failure G8 exists to prevent: the flag was writable, so a row's bytes cannot
        // say whether redaction ran. Legacy rows stay NULL and fail closed at read time.
        return
      }
      const sqlite = db as any
      const info = sqlite.pragma('table_info(conversation_messages)') as any[]
      if (info.length === 0) return
      if (!info.some((col) => col.name === 'redaction_state')) {
        sqlite.exec('ALTER TABLE conversation_messages ADD COLUMN redaction_state TEXT')
      }
    }
  },
  {
    id: '20260907_conversation_capture_markers',
    description: 'Persist idempotent truncation markers for oversized transcript records',
    up: async (db, engine) => {
      const sql = engine === 'postgres'
        ? `CREATE TABLE IF NOT EXISTS conversation_capture_markers (id BIGSERIAL PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, lineage_key TEXT NOT NULL, agent_id TEXT NOT NULL, source_stream TEXT NOT NULL, source_position BIGINT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('truncation')), created_at TIMESTAMPTZ NOT NULL, UNIQUE(workspace_id, lineage_key, source_stream, source_position, kind))`
        : `CREATE TABLE IF NOT EXISTS conversation_capture_markers (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, lineage_key TEXT NOT NULL, agent_id TEXT NOT NULL, source_stream TEXT NOT NULL, source_position INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('truncation')), created_at TEXT NOT NULL, FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE, UNIQUE(workspace_id, lineage_key, source_stream, source_position, kind))`
      if (engine === 'postgres') await (db as any).query(sql)
      else (db as any).exec(sql)
    }
  },
  {
    id: '20260907_conversation_source_position',
    description: 'Persist source identity and byte position for conversation rows',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as any).query('ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS source_stream TEXT')
        await (db as any).query('ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS source_position BIGINT')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(conversation_messages)') as any[]
        if (!info.some((column) => column.name === 'source_stream')) sqlite.prepare('ALTER TABLE conversation_messages ADD COLUMN source_stream TEXT').run()
        if (!info.some((column) => column.name === 'source_position')) sqlite.prepare('ALTER TABLE conversation_messages ADD COLUMN source_position INTEGER').run()
      }
    }
  },
  {
    id: '20260907_conversation_capture_health',
    description: 'Persist capture configuration, successful-pass time, boundaries, and gaps',
    up: async (db, engine) => {
      const sql = engine === 'postgres'
        ? `CREATE TABLE IF NOT EXISTS conversation_capture_states (workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, lineage_key TEXT NOT NULL, agent_id TEXT NOT NULL, configured BOOLEAN NOT NULL DEFAULT TRUE, last_successful_capture_at TIMESTAMPTZ, source_stream TEXT, oldest_retained_is_true_start BOOLEAN NOT NULL DEFAULT TRUE, has_capture_gap BOOLEAN NOT NULL DEFAULT FALSE, updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (workspace_id, lineage_key))`
        : `CREATE TABLE IF NOT EXISTS conversation_capture_states (workspace_id TEXT NOT NULL, lineage_key TEXT NOT NULL, agent_id TEXT NOT NULL, configured INTEGER NOT NULL DEFAULT 1, last_successful_capture_at TEXT, source_stream TEXT, oldest_retained_is_true_start INTEGER NOT NULL DEFAULT 1, has_capture_gap INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (workspace_id, lineage_key), FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE)`
      if (engine === 'postgres') await (db as any).query(sql)
      else (db as any).exec(sql)
    }
  },
  {
    id: '20260925_identity_proofs',
    description: 'Add identity_proofs table: hashed single-use proofs minted by the adopted-pane SessionStart hook and consumed by identity_adopt to bind an MCP transport (task eb7980dc)',
    up: async (db, engine) => {
      const columns = `
          token_hash TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          runtime_session_id TEXT NOT NULL,
          tmux_pane_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE`
      if (engine === 'postgres') {
        const pool = db as any
        await pool.query(`CREATE TABLE IF NOT EXISTS identity_proofs (${columns}\n        )`)
      } else {
        const sqlite = db as any
        sqlite.prepare(`CREATE TABLE IF NOT EXISTS identity_proofs (${columns}\n        )`).run()
      }
    }
  },
  {
    id: '20260924_context_lifecycle_cycles',
    description: 'Add durable, binding-scoped context lifecycle cycles that gate driven compact/clear commands on an acknowledged checkpoint (task ecf52da7).',
    up: async (db, engine) => {
      const sql = engine === 'postgres'
        ? `CREATE TABLE IF NOT EXISTS context_lifecycle_cycles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  tmux_pane_id TEXT,
  family TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('compact', 'clear')),
  mode TEXT NOT NULL CHECK (mode IN ('disabled', 'advisory', 'automatic')),
  threshold INTEGER NOT NULL,
  pct REAL NOT NULL,
  issued_at TEXT NOT NULL,
  delivered_at TEXT,
  acknowledged_at TEXT,
  checkpoint_at TEXT,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'awaiting_operator', 'command_delivered', 'completed', 'superseded', 'expired')),
  last_outcome TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_lifecycle_open ON context_lifecycle_cycles(workspace_id, status, issued_at);`
        : `CREATE TABLE IF NOT EXISTS context_lifecycle_cycles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  tmux_pane_id TEXT,
  family TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('compact', 'clear')),
  mode TEXT NOT NULL CHECK (mode IN ('disabled', 'advisory', 'automatic')),
  threshold INTEGER NOT NULL,
  pct REAL NOT NULL,
  issued_at TEXT NOT NULL,
  delivered_at TEXT,
  acknowledged_at TEXT,
  checkpoint_at TEXT,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'awaiting_operator', 'command_delivered', 'completed', 'superseded', 'expired')),
  last_outcome TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_context_lifecycle_open ON context_lifecycle_cycles(workspace_id, status, issued_at);`
      if (engine === 'postgres') await (db as any).query(sql)
      else (db as any).exec(sql)
    }
  },
  {
    id: '20260928_lead_completion_attention',
    description: 'Add lead_completion_attention: a durable record of each task moving into done, kept until the workspace lead acknowledges past it (task 05ac7ef0).',
    up: async (db, engine) => {
      const sql = engine === 'postgres'
        ? `CREATE TABLE IF NOT EXISTS lead_completion_attention (workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, task_id TEXT NOT NULL, ledger_event_id BIGINT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, task_id, ledger_event_id))`
        : `CREATE TABLE IF NOT EXISTS lead_completion_attention (workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, ledger_event_id INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, task_id, ledger_event_id), FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE)`
      if (engine === 'postgres') await (db as any).query(sql)
      else (db as any).exec(sql)
    }
  },
  {
    id: '20261001_terminal_bindings_tmux_socket_path',
    description: 'Add tmux_socket_path column to terminal_bindings: a %pane id is local to one tmux server, so the binding records which server its pane lives on (task 9ae1a432)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as any).query('ALTER TABLE terminal_bindings ADD COLUMN IF NOT EXISTS tmux_socket_path TEXT')
      } else {
        const sqlite = db as any
        const info = sqlite.pragma('table_info(terminal_bindings)') as any[]
        if (!info.some((col) => col.name === 'tmux_socket_path')) {
          sqlite.prepare('ALTER TABLE terminal_bindings ADD COLUMN tmux_socket_path TEXT').run()
        }
      }
    }
  },
  {
    id: '20261005_agent_recovery_successor',
    description: 'Persist runtime-authorized identity rotation separately from caller-editable agent metadata',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as pg.Pool).query('ALTER TABLE agent_instances ADD COLUMN IF NOT EXISTS recovery_successor_id TEXT')
      } else {
        const sqlite = db as Database.Database
        const columns = sqlite.pragma('table_info(agent_instances)') as { name: string }[]
        if (!columns.some((column) => column.name === 'recovery_successor_id')) {
          sqlite.prepare('ALTER TABLE agent_instances ADD COLUMN recovery_successor_id TEXT').run()
        }
      }
    }
  },
  {
    id: '20261009_agent_checkpoint_identity',
    description: 'Correlate checkpoint records with their source session and verified lifecycle acknowledgement',
    up: async (db, engine) => {
      for (const column of ['record_id', 'session_id', 'lifecycle_cycle_id']) {
        if (engine === 'postgres') {
          await (db as pg.Pool).query(`ALTER TABLE agent_checkpoint ADD COLUMN IF NOT EXISTS ${column} TEXT`)
        } else {
          const sqlite = db as Database.Database
          const columns = sqlite.pragma('table_info(agent_checkpoint)') as Array<{ name: string }>
          if (!columns.some(entry => entry.name === column)) sqlite.prepare(`ALTER TABLE agent_checkpoint ADD COLUMN ${column} TEXT`).run()
        }
      }
    }
  },
  {
    id: '20261009_context_operator_reminders',
    description: 'Persist bounded manual reset reminder and hard escalation timing',
    up: async (db, engine) => {
      for (const column of ['operator_reminded_at', 'hard_notified_at']) {
        if (engine === 'postgres') {
          await (db as pg.Pool).query(`ALTER TABLE context_lifecycle_cycles ADD COLUMN IF NOT EXISTS ${column} TEXT`)
        } else {
          const sqlite = db as Database.Database
          const columns = sqlite.pragma('table_info(context_lifecycle_cycles)') as Array<{ name: string }>
          if (!columns.some(entry => entry.name === column)) sqlite.prepare(`ALTER TABLE context_lifecycle_cycles ADD COLUMN ${column} TEXT`).run()
        }
      }
    }
  },
  {
    id: '20261010_operator_holds',
    description: 'Add operator_holds: scoped operator pause records that compose with, and never rewrite, workspace status or family policy (task 5d22f34b)',
    up: async (db, engine) => {
      const sql = `CREATE TABLE IF NOT EXISTS operator_holds (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, families_json TEXT, state TEXT NOT NULL, reason TEXT, actor TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT, ended_at TEXT, end_reason TEXT);
CREATE INDEX IF NOT EXISTS idx_operator_holds_active ON operator_holds(ended_at, scope, scope_id);`
      if (engine === 'postgres') await (db as pg.Pool).query(sql)
      else (db as Database.Database).exec(sql)
    }
  },
  {
    id: '20261010_workspace_groups',
    description: 'Add managed workspace groups and their membership; groups scope operator holds and never cascade into workspaces (task e84fe2c6)',
    up: async (db, engine) => {
      const sql = `CREATE TABLE IF NOT EXISTS workspace_groups (id TEXT PRIMARY KEY, title TEXT NOT NULL, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_group_members (group_id TEXT NOT NULL, workspace_id TEXT NOT NULL, added_at TEXT NOT NULL, added_by TEXT NOT NULL, PRIMARY KEY (group_id, workspace_id));
CREATE INDEX IF NOT EXISTS idx_workspace_group_members_workspace ON workspace_group_members(workspace_id);`
      if (engine === 'postgres') await (db as pg.Pool).query(sql)
      else (db as Database.Database).exec(sql)
    }
  },
  {
    id: '20261011_conversation_attachments',
    description: 'Add scoped owned conversation image attachment records',
    up: async (db, engine) => {
      const sql = `CREATE TABLE IF NOT EXISTS conversation_attachments (
  id TEXT PRIMARY KEY,
  message_id ${engine === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < 8),
  status TEXT NOT NULL CHECK (status IN ('available', 'unavailable')),
  mime TEXT,
  bytes INTEGER,
  sha256 TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (message_id, ordinal)
);
CREATE INDEX IF NOT EXISTS idx_conversation_attachments_message ON conversation_attachments(message_id);
`
      if (engine === 'postgres') await (db as pg.Pool).query(sql)
      else (db as Database.Database).exec(sql)
    }
  },
  {
    id: '20261012_lead_wake_cadence',
    description: 'Keep one routine lead wake per exact session across requests and restarts',
    up: async (db, engine) => {
      if (engine === 'postgres') await (db as pg.Pool).query(LEAD_WAKE_CADENCE_SCHEMA)
      else (db as Database.Database).exec(LEAD_WAKE_CADENCE_SCHEMA)
    }
  },
  {
    id: '20261016_lead_wake_supervision_schedule',
    description: 'Persist configured lead supervision periods separately from delivery and ACK state',
    up: async (db, engine) => {
      if (engine === 'postgres') await (db as pg.Pool).query(LEAD_WAKE_SUPERVISION_SCHEMA)
      else (db as Database.Database).exec(LEAD_WAKE_SUPERVISION_SCHEMA)
    }
  },
  {
    id: '20261020_context_usage_relief',
    description: 'Persist the issuing usage baseline and observed usage-relief state of context lifecycle cycles',
    up: async (db, engine) => {
      for (const column of ['baseline_usage_json', 'usage_relief_json']) {
        if (engine === 'postgres') {
          await (db as pg.Pool).query(`ALTER TABLE context_lifecycle_cycles ADD COLUMN IF NOT EXISTS ${column} TEXT`)
        } else {
          const sqlite = db as Database.Database
          const columns = sqlite.pragma('table_info(context_lifecycle_cycles)') as Array<{ name: string }>
          if (!columns.some(entry => entry.name === column)) sqlite.prepare(`ALTER TABLE context_lifecycle_cycles ADD COLUMN ${column} TEXT`).run()
        }
      }
    }
  },
  {
    id: '20261102_context_directive_protocol',
    description: 'Persist exact-session explicit protocol receipts and opaque context directive envelopes',
    up: async (db, engine) => {
      if (engine === 'postgres') await (db as pg.Pool).query(CONTEXT_DIRECTIVE_SCHEMA)
      else (db as Database.Database).exec(CONTEXT_DIRECTIVE_SCHEMA)
    }
  },
  {
    id: '20261103_checkin_inbox_watermark',
    description: 'Persist the per-agent acknowledged inbox frontier (messages-table rowid and channel file position) next to the ledger acknowledgement, so the check-in inbox stays pending until an explicit ACK (task b5224c6a)',
    up: async (db, engine) => {
      const columns: Array<[string, string]> = [['acknowledged_message_db_id', engine === 'postgres' ? 'BIGINT' : 'INTEGER'], ['acknowledged_message_file_pos', 'TEXT']]
      for (const [column, type] of columns) {
        if (engine === 'postgres') {
          await (db as pg.Pool).query(`ALTER TABLE workspace_event_acknowledgements ADD COLUMN IF NOT EXISTS ${column} ${type}`)
        } else {
          const sqlite = db as Database.Database
          const existing = sqlite.pragma('table_info(workspace_event_acknowledgements)') as Array<{ name: string }>
          if (!existing.some(entry => entry.name === column)) sqlite.prepare(`ALTER TABLE workspace_event_acknowledgements ADD COLUMN ${column} ${type}`).run()
        }
      }
    }
  },
  {
    id: '20261106_qa_result_candidate_commit',
    description: 'Record the Git commit a QA result actually executed, so a QA PASS on another commit cannot be stamped as acceptance of the review-approved candidate (task 53d0b213)',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as pg.Pool).query('ALTER TABLE qa_results ADD COLUMN IF NOT EXISTS candidate_commit TEXT')
      } else {
        const sqlite = db as Database.Database
        const existing = sqlite.pragma('table_info(qa_results)') as Array<{ name: string }>
        if (!existing.some(entry => entry.name === 'candidate_commit')) sqlite.prepare('ALTER TABLE qa_results ADD COLUMN candidate_commit TEXT').run()
      }
    }
  },
  {
    id: '20261106_task_workflow_phase_v1',
    description: 'Map existing tasks to the accepted five-phase model in additive tables (task_workflow_mappings, task_delivery_obligations, task_workflow_upgrade_runs). Task rows, history, findings, QA results and receipts are not written; legacy status stays authoritative (task 0cdc3563)',
    up: async (db, engine) => {
      await runTaskWorkflowUpgrade(engine, db)
    }
  },
  {
    id: '20261118_shared_source_retention_attestation',
    description: 'Add a server-owned decision binding to typed shared-source retention approvals',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as pg.Pool).query('ALTER TABLE approvals ADD COLUMN IF NOT EXISTS retention_attestation_json TEXT')
      } else {
        const sqlite = db as Database.Database
        const columns = sqlite.pragma('table_info(approvals)') as Array<{ name: string }>
        if (!columns.some(column => column.name === 'retention_attestation_json')) {
          sqlite.prepare('ALTER TABLE approvals ADD COLUMN retention_attestation_json TEXT').run()
        }
      }
    }
  },
  {
    id: '20261119_context_lifecycle_instruction_claim',
    description: 'Reserve Claude compact checkpoint instruction writes per lifecycle cycle',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as pg.Pool).query('ALTER TABLE context_lifecycle_cycles ADD COLUMN IF NOT EXISTS instruction_claim TEXT')
      } else {
        const sqlite = db as Database.Database
        const columns = sqlite.pragma('table_info(context_lifecycle_cycles)') as Array<{ name: string }>
        if (!columns.some(column => column.name === 'instruction_claim')) {
          sqlite.prepare('ALTER TABLE context_lifecycle_cycles ADD COLUMN instruction_claim TEXT').run()
        }
      }
    }
  },
  {
    id: '20261121_lead_wake_pending_expiry',
    description: 'Track the single redelivery and owed operator notice of an expired unacknowledged lead wake',
    up: async (db, engine) => {
      const columns = [['expiry_stage', 'INTEGER NOT NULL DEFAULT 0'], ['expiry_notice_at', 'BIGINT NOT NULL DEFAULT 0'], ['expiry_notice_owner', 'TEXT']]
      if (engine === 'postgres') {
        for (const [name, definition] of columns) {
          await (db as pg.Pool).query(`ALTER TABLE lead_wake_cadence ADD COLUMN IF NOT EXISTS ${name} ${definition}`)
        }
      } else {
        const sqlite = db as Database.Database
        const existing = sqlite.pragma('table_info(lead_wake_cadence)') as Array<{ name: string }>
        for (const [name, definition] of columns) {
          if (!existing.some(column => column.name === name)) {
            sqlite.prepare(`ALTER TABLE lead_wake_cadence ADD COLUMN ${name} ${definition}`).run()
          }
        }
      }
    }
  },
  {
    id: '20261201_lead_completion_acknowledgement',
    description: 'Persist explicit disposition of a lead completion independently of the work cursor',
    up: async (db, engine) => {
      const columns = ['acknowledged_at', 'acknowledged_by']
      if (engine === 'postgres') {
        for (const column of columns) {
          await (db as pg.Pool).query(`ALTER TABLE lead_completion_attention ADD COLUMN IF NOT EXISTS ${column} TEXT`)
        }
      } else {
        const sqlite = db as Database.Database
        const existing = sqlite.pragma('table_info(lead_completion_attention)') as Array<{ name: string }>
        for (const column of columns) {
          if (!existing.some(row => row.name === column)) {
            sqlite.prepare(`ALTER TABLE lead_completion_attention ADD COLUMN ${column} TEXT`).run()
          }
        }
      }
    }
  },
  {
    id: '20261203_context_lifecycle_deferred_since',
    description: 'Track when the current deferral reason on a context lifecycle cycle first became effective',
    up: async (db, engine) => {
      if (engine === 'postgres') {
        await (db as pg.Pool).query('ALTER TABLE context_lifecycle_cycles ADD COLUMN IF NOT EXISTS deferred_reason TEXT')
        await (db as pg.Pool).query('ALTER TABLE context_lifecycle_cycles ADD COLUMN IF NOT EXISTS deferred_since TEXT')
      } else {
        const sqlite = db as Database.Database
        const columns = sqlite.pragma('table_info(context_lifecycle_cycles)') as Array<{ name: string }>
        for (const column of ['deferred_reason', 'deferred_since']) {
          if (!columns.some(entry => entry.name === column)) {
            sqlite.prepare(`ALTER TABLE context_lifecycle_cycles ADD COLUMN ${column} TEXT`).run()
          }
        }
      }
    }
  }
]

export async function applyPendingMigrations(
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database,
  migrations: Migration[] = MIGRATIONS
): Promise<{ applied: string[]; skipped: string[] }> {
  const appliedIds = await getAppliedMigrationIds(engine, db)
  const applied: string[] = []
  const skipped: string[] = []

  for (const migration of migrations) {
    if (appliedIds.has(migration.id)) {
      skipped.push(migration.id)
      continue
    }
    await migration.up(db, engine)
    await recordAppliedMigration(engine, db, migration)
    applied.push(migration.id)
  }

  return { applied, skipped }
}

export async function getMigrationStatus(
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database,
  migrations: Migration[] = MIGRATIONS
): Promise<{ id: string; description: string; status: 'applied' | 'pending'; appliedAt?: string }[]> {
  const appliedMap = await getAppliedMigrationMap(engine, db)
  return migrations.map((m) => ({
    id: m.id,
    description: m.description,
    status: appliedMap.has(m.id) ? 'applied' : 'pending',
    appliedAt: appliedMap.get(m.id)
  }))
}

async function getAppliedMigrationIds(
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database
): Promise<Set<string>> {
  const map = await getAppliedMigrationMap(engine, db)
  return new Set(map.keys())
}

async function getAppliedMigrationMap(
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (engine === 'postgres') {
    const pool = db as pg.Pool
    const result = await pool.query<{ id: string; applied_at: string }>(
      'SELECT id, applied_at::text FROM schema_migrations ORDER BY applied_at'
    )
    for (const row of result.rows) map.set(row.id, row.applied_at)
  } else {
    const sqlite = db as Database.Database
    const rows = sqlite
      .prepare('SELECT id, applied_at FROM schema_migrations ORDER BY applied_at')
      .all() as { id: string; applied_at: string }[]
    for (const row of rows) map.set(row.id, row.applied_at)
  }
  return map
}

async function recordAppliedMigration(
  engine: 'postgres' | 'sqlite',
  db: pg.Pool | Database.Database,
  migration: Migration
): Promise<void> {
  if (engine === 'postgres') {
    const pool = db as pg.Pool
    await pool.query(
      'INSERT INTO schema_migrations (id, description, applied_at) VALUES ($1, $2, now()) ON CONFLICT (id) DO NOTHING',
      [migration.id, migration.description]
    )
  } else {
    const sqlite = db as Database.Database
    sqlite
      .prepare(
        'INSERT OR IGNORE INTO schema_migrations (id, description, applied_at) VALUES (?, ?, ?)'
      )
      .run(migration.id, migration.description, new Date().toISOString())
  }
}
