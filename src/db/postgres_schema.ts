import { CONTEXT_DIRECTIVE_SCHEMA } from '../core/context-directive-protocol.js'
import { LEAD_WAKE_CADENCE_SCHEMA } from '../core/lead-wake-cadence.js'

function escapeSqlLiteral(raw: string): string {
  return raw.replace(/'/g, "''")
}

export function buildPostgresSchemaSql(ftsConfig = 'simple'): string {
  const escapedFtsConfig = escapeSqlLiteral(ftsConfig)
  return `${LEAD_WAKE_CADENCE_SCHEMA}
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  namespace TEXT NOT NULL,
  primary_path TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  lead_agent_id TEXT,
  lead_state TEXT NOT NULL DEFAULT 'missing',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS dream_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT,
  agent_family TEXT,
  status TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  input_session_count INTEGER NOT NULL,
  input_candidate_count INTEGER NOT NULL,
  output_candidate_count INTEGER NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  agent_id TEXT,
  workspace_id TEXT,
  host_id TEXT,
  host_machine_id TEXT,
  pid INTEGER,
  process_start_time TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  project_path TEXT,
  title TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT,
  mcp_transport_session_id TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  insight TEXT NOT NULL,
  confidence DOUBLE PRECISION DEFAULT 0.5,
  importance INTEGER NOT NULL DEFAULT 0,
  sensitivity TEXT NOT NULL DEFAULT 'public',
  supersedes_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT,
  key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  dream_run_id TEXT REFERENCES dream_runs(id) ON DELETE CASCADE,
  evidence_refs_json TEXT,
  generation INTEGER
);

CREATE TABLE IF NOT EXISTS memory_docs (
  id SERIAL PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  project_path TEXT,
  content TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'public',
  importance INTEGER NOT NULL DEFAULT 0,
  memory_type TEXT,
  topic TEXT,
  source_type TEXT,
  source_id TEXT,
  source_path TEXT,
  source_line INTEGER,
  confidence TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TIMESTAMPTZ,
  key TEXT,
  supersedes_id TEXT,
  dream_run_id TEXT REFERENCES dream_runs(id) ON DELETE CASCADE,
  evidence_refs_json TEXT,
  generation INTEGER DEFAULT 0,
  content_search_vector tsvector GENERATED ALWAYS AS (to_tsvector('${escapedFtsConfig}', content)) STORED
);

CREATE INDEX IF NOT EXISTS idx_memory_docs_fts ON memory_docs USING GIN(content_search_vector);

CREATE TABLE IF NOT EXISTS memory_doc_vectors (
  doc_id INTEGER PRIMARY KEY REFERENCES memory_docs(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector_json TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_paths (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, path)
);

CREATE TABLE IF NOT EXISTS last_activity_digest (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  recent_changes_json TEXT NOT NULL,
  open_blockers_json TEXT NOT NULL,
  handoffs_json TEXT NOT NULL,
  next_steps_json TEXT NOT NULL,
  stale_recovery_note TEXT,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_checkpoint (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  record_id TEXT,
  session_id TEXT,
  lifecycle_cycle_id TEXT,
  active_task_id TEXT,
  status TEXT,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  next_steps_json TEXT NOT NULL DEFAULT '[]',
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id)
);

CREATE TABLE IF NOT EXISTS lead_completion_attention (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  ledger_event_id BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT,
  acknowledged_by TEXT,
  PRIMARY KEY (workspace_id, task_id, ledger_event_id)
);
CREATE TABLE IF NOT EXISTS operator_holds (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT,
  families_json TEXT,
  state TEXT NOT NULL,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  ended_at TEXT,
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_operator_holds_active ON operator_holds(ended_at, scope, scope_id);
CREATE TABLE IF NOT EXISTS workspace_groups (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_group_members (
  group_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  added_by TEXT NOT NULL,
  PRIMARY KEY (group_id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_group_members_workspace ON workspace_group_members(workspace_id);
CREATE TABLE IF NOT EXISTS identity_proofs (
  token_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  tmux_pane_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
${CONTEXT_DIRECTIVE_SCHEMA}
CREATE TABLE IF NOT EXISTS context_lifecycle_cycles (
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
  instruction_claim TEXT,
  acknowledged_at TEXT,
  checkpoint_at TEXT,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'awaiting_operator', 'command_delivered', 'completed', 'superseded', 'expired')),
  last_outcome TEXT,
  deferred_reason TEXT,
  deferred_since TEXT,
  operator_reminded_at TEXT,
  hard_notified_at TEXT,
  baseline_usage_json TEXT,
  usage_relief_json TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_lifecycle_open ON context_lifecycle_cycles(workspace_id, status, issued_at);

CREATE TABLE IF NOT EXISTS agent_instances (
  id TEXT PRIMARY KEY,
  recovery_successor_id TEXT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role_json TEXT NOT NULL,
  session_id TEXT,
  is_lead INTEGER NOT NULL DEFAULT 0,
  lead_state TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  registered_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ,
  exit_reason TEXT,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS lead_transitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  prev_lead_agent_id TEXT,
  new_lead_agent_id TEXT,
  trigger TEXT NOT NULL,
  reason TEXT,
  actor_agent_id TEXT,
  prev_lead_state TEXT,
  new_lead_state TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS task_lists (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent TEXT,
  project_path TEXT,
  tags TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT,
  start_date DATE,
  target_date DATE,
  rank INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'planned',
  execution_mode TEXT NOT NULL DEFAULT 'planning_only',
  predecessor_release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  released_at TIMESTAMPTZ,
  metadata_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_rank ON releases(workspace_id, rank);
CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_workspace_name ON releases(workspace_id, lower(name));
CREATE INDEX IF NOT EXISTS idx_releases_workspace_state ON releases(workspace_id, state);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES task_lists(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 4),
  complexity INTEGER NOT NULL DEFAULT 1,
  owner_agent TEXT,
  tags TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT,
  last_mcp_session_id TEXT,
  finding_generation BIGINT NOT NULL DEFAULT 0,
  release_id TEXT REFERENCES releases(id) ON DELETE RESTRICT,
  release_execution TEXT
);

COMMENT ON COLUMN tasks.priority IS 'Task priority: 0=Critical, 1=High, 2=Normal, 3=Low, 4=Trivial';

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  dep_type TEXT NOT NULL DEFAULT 'blocks',
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id, dep_type)
);

CREATE TABLE IF NOT EXISTS task_events (
  id SERIAL PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES task_lists(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  actor_agent TEXT,
  actor_agent_id TEXT,
  payload_json TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS release_events (
  id SERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  actor_agent_id TEXT,
  payload_json TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_event_acknowledgements (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  logical_agent_id TEXT NOT NULL,
  acknowledged_event_id BIGINT NOT NULL DEFAULT 0,
  acknowledged_message_db_id BIGINT,
  acknowledged_message_file_pos TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, logical_agent_id)
);

CREATE TABLE IF NOT EXISTS workspace_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  action TEXT NOT NULL,
  payload_json TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_messages (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  display_name TEXT,
  session_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('operator', 'agent')),
  content TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  source_id TEXT NOT NULL,
  source_stream TEXT,
  source_position BIGINT,
  created_at TIMESTAMPTZ NOT NULL,
  lineage_key TEXT NOT NULL,
  -- See the SQLite schema: 'redacted' is proof redaction ran at write time; NULL is unprovable and
  -- is never backfilled, because a default would mark legacy rows safe without evidence.
  redaction_state TEXT CHECK (redaction_state IN ('redacted'))
);

CREATE TABLE IF NOT EXISTS conversation_attachments (
  id TEXT PRIMARY KEY,
  message_id BIGINT NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS conversation_capture_markers (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  lineage_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  source_stream TEXT NOT NULL,
  source_position BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('truncation')),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE(workspace_id, lineage_key, source_stream, source_position, kind)
);

-- Capture health survives empty successful captures and retention pruning.
CREATE TABLE IF NOT EXISTS conversation_capture_states (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  lineage_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  configured BOOLEAN NOT NULL DEFAULT TRUE,
  last_successful_capture_at TIMESTAMPTZ,
  source_stream TEXT,
  oldest_retained_is_true_start BOOLEAN NOT NULL DEFAULT TRUE,
  has_capture_gap BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, lineage_key)
);

CREATE TABLE IF NOT EXISTS review_findings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_agent_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  file_path TEXT,
  line INTEGER,
  proposed_fix TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  dedup_key TEXT,
  blocking BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS qa_results (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  executed_checks_json TEXT NOT NULL,
  failing_checks_json TEXT,
  notes TEXT,
  candidate_commit TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  request_type TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  metadata_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  decided_by TEXT,
  expires_at TIMESTAMPTZ,
  retention_attestation_json TEXT
);

CREATE TABLE IF NOT EXISTS memory_candidates (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  agent_family TEXT,
  agent_id TEXT,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  scope TEXT NOT NULL,
  candidate_type TEXT NOT NULL,
  confidence DOUBLE PRECISION DEFAULT 0.5,
  summary TEXT NOT NULL,
  evidence_refs_json TEXT,
  recommended_transition TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  supersedes_candidate_id TEXT,
  supersedes_memory_ref TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  metadata_json TEXT,
  dream_run_id TEXT REFERENCES dream_runs(id) ON DELETE CASCADE,
  generation INTEGER DEFAULT 0,
  applied_memory_refs_json TEXT
);

CREATE TABLE IF NOT EXISTS summary_task_workflows (
  summary_task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  phase TEXT NOT NULL,
  plan_status TEXT,
  review_status TEXT,
  analysis_status TEXT,
  execution_ready INTEGER NOT NULL DEFAULT 0,
  starter_spec TEXT,
  starter_title TEXT,
  starter_roster_json TEXT,
  metadata_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  living_brief TEXT
);

CREATE TABLE IF NOT EXISTS summary_task_roster_slots (
  id TEXT PRIMARY KEY,
  summary_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  family TEXT NOT NULL,
  role TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'expected',
  assigned_agent_id TEXT,
  last_matched_at TIMESTAMPTZ,
  interval_sec INTEGER,
  model TEXT,
  profile TEXT,
  metadata_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_plans (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  summary_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  task_kind TEXT NOT NULL,
  spec TEXT,
  cadence_profile TEXT NOT NULL DEFAULT 'standard',
  worktree_strategy TEXT NOT NULL DEFAULT 'per-agent',
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS execution_agents (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES execution_plans(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  model TEXT,
  profile TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  last_exit_code INTEGER,
  last_summary TEXT,
  metadata_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_runs (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES execution_plans(id) ON DELETE CASCADE,
  execution_agent_id TEXT NOT NULL REFERENCES execution_agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  pid INTEGER,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  exit_code INTEGER,
  cwd TEXT,
  worktree_path TEXT,
  reason TEXT,
  summary TEXT
);

CREATE TABLE IF NOT EXISTS execution_logs (
  id SERIAL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE,
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_capabilities (
  id TEXT PRIMARY KEY,
  family TEXT NOT NULL,
  model TEXT NOT NULL,
  capability_tier INTEGER NOT NULL,
  manual_override INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  added_at TIMESTAMPTZ NOT NULL,
  retired_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (family, model)
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_lessons_session_id ON lessons(session_id);
CREATE INDEX IF NOT EXISTS idx_memory_docs_path ON memory_docs(path);
CREATE INDEX IF NOT EXISTS idx_memory_docs_scope ON memory_docs(scope);
CREATE INDEX IF NOT EXISTS idx_memory_doc_vectors_model ON memory_doc_vectors(model);
CREATE INDEX IF NOT EXISTS idx_workspaces_updated_at ON workspaces(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_paths_workspace_id ON workspace_paths(workspace_id);
CREATE INDEX IF NOT EXISTS idx_agent_instances_workspace_id ON agent_instances(workspace_id);
CREATE INDEX IF NOT EXISTS idx_agent_instances_status ON agent_instances(status);
CREATE INDEX IF NOT EXISTS idx_agent_instances_session_id ON agent_instances(session_id);
CREATE INDEX IF NOT EXISTS idx_lead_transitions_workspace_id ON lead_transitions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_lead_transitions_created_at ON lead_transitions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_summary_task_workflows_workspace_id ON summary_task_workflows(workspace_id);
CREATE INDEX IF NOT EXISTS idx_summary_task_workflows_updated_at ON summary_task_workflows(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_summary_task_roster_slots_summary_task_id ON summary_task_roster_slots(summary_task_id);
CREATE INDEX IF NOT EXISTS idx_summary_task_roster_slots_workspace_id ON summary_task_roster_slots(workspace_id);
CREATE INDEX IF NOT EXISTS idx_task_lists_updated_at ON task_lists(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_list_id ON tasks(list_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
CREATE INDEX IF NOT EXISTS idx_tasks_complexity ON tasks(complexity);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_depends_on_task_id ON task_dependencies(depends_on_task_id);
CREATE INDEX IF NOT EXISTS idx_task_events_list_id ON task_events(list_id);
CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_workspace_event_acknowledgements_workspace ON workspace_event_acknowledgements(workspace_id);
CREATE INDEX IF NOT EXISTS idx_workspace_events_workspace_id ON workspace_events(workspace_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_lineage_source ON conversation_messages(workspace_id, lineage_key, source_id);
CREATE INDEX IF NOT EXISTS idx_conversation_messages_lineage ON conversation_messages(workspace_id, lineage_key, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_conversation_messages_agent ON conversation_messages(workspace_id, agent_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_conversation_messages_workspace ON conversation_messages(workspace_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_conversation_capture_markers_scope ON conversation_capture_markers(workspace_id, lineage_key, source_stream, source_position);
CREATE INDEX IF NOT EXISTS idx_conversation_capture_states_agent ON conversation_capture_states(workspace_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_review_findings_workspace_id ON review_findings(workspace_id);
CREATE INDEX IF NOT EXISTS idx_review_findings_task_id ON review_findings(task_id);
CREATE INDEX IF NOT EXISTS idx_review_findings_status ON review_findings(status);
CREATE INDEX IF NOT EXISTS idx_qa_results_workspace_id ON qa_results(workspace_id);
CREATE INDEX IF NOT EXISTS idx_qa_results_task_id ON qa_results(task_id);
CREATE INDEX IF NOT EXISTS idx_approvals_workspace_id ON approvals(workspace_id);
CREATE INDEX IF NOT EXISTS idx_approvals_session_id ON approvals(session_id);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
CREATE INDEX IF NOT EXISTS idx_execution_plans_workspace_id ON execution_plans(workspace_id);
CREATE INDEX IF NOT EXISTS idx_execution_plans_status ON execution_plans(status);
CREATE INDEX IF NOT EXISTS idx_execution_agents_plan_id ON execution_agents(plan_id);
CREATE INDEX IF NOT EXISTS idx_execution_agents_status ON execution_agents(status);
CREATE INDEX IF NOT EXISTS idx_execution_agents_next_run_at ON execution_agents(next_run_at);
CREATE INDEX IF NOT EXISTS idx_execution_runs_plan_id ON execution_runs(plan_id);
CREATE INDEX IF NOT EXISTS idx_execution_runs_execution_agent_id ON execution_runs(execution_agent_id);
CREATE INDEX IF NOT EXISTS idx_execution_runs_status ON execution_runs(status);
CREATE INDEX IF NOT EXISTS idx_execution_logs_run_id ON execution_logs(run_id);

CREATE TABLE IF NOT EXISTS terminal_bindings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agent_instances(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  tmux_session_name TEXT,
  tmux_window_index INTEGER,
  tmux_pane_index INTEGER,
  tmux_pane_id TEXT,
  tmux_socket_path TEXT,
  wezterm_window_id TEXT,
  pane_title TEXT,
  last_heartbeat_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'live',
  replaced_by_agent_id TEXT,
  context_usage_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_bindings_unique_live ON terminal_bindings(workspace_id, agent_id) WHERE status <> 'replaced';

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- metadata_json is TEXT with no validity constraint, and a plain ::jsonb cast fails the whole
-- query on one malformed row. Queries that read metadata in SQL use this instead, which treats
-- malformed text as absent, the same rule parseJsonObject and SQLite's json_valid apply.
CREATE OR REPLACE FUNCTION codorq_try_jsonb(value text) RETURNS jsonb AS $$
BEGIN
  RETURN value::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- The same for text that should hold a timestamp: NULL instead of a failed query.
CREATE OR REPLACE FUNCTION codorq_try_timestamptz(value text) RETURNS timestamptz AS $$
BEGIN
  RETURN value::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;

-- A single database-owned ledger captures every durable mutation in the
-- workspace surfaces consumed by workspace_my_work.  Triggers make deletion
-- visible too: OLD is recorded before a foreign-key cascade can erase context.
CREATE OR REPLACE FUNCTION codorq_append_workspace_event() RETURNS trigger AS $$
DECLARE
  source jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  ws text;
  entity text;
  entity_id text;
BEGIN
  entity := TG_TABLE_NAME;
  entity_id := source->>'id';
  ws := source->>'workspace_id';
  IF TG_TABLE_NAME = 'tasks' THEN
    ws := substring(source->>'list_id' FROM '::workspace-(.*)$');
  END IF;
  -- A task's workspace is derived from list_id and may name no workspaces row; skip the ledger
  -- row rather than let the FK fail the task write.
  IF ws IS NOT NULL AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ws) THEN
    -- The ledger records THAT an entity moved and its resulting status; the row itself is read
    -- back through the entity's own tool. Storing whole rows made every task update carry its
    -- narrative metadata and every agent touch a full agent row.
    INSERT INTO workspace_events (workspace_id, entity_type, entity_id, action, payload_json, created_at)
    VALUES (ws, entity, entity_id, lower(TG_OP), jsonb_build_object('status', source->>'status')::text, now());
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS codorq_workspace_events_tasks ON tasks;
CREATE TRIGGER codorq_workspace_events_tasks AFTER INSERT OR UPDATE OR DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();
DROP TRIGGER IF EXISTS codorq_workspace_events_agents ON agent_instances;
CREATE TRIGGER codorq_workspace_events_agents AFTER INSERT OR DELETE ON agent_instances FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();
-- Liveness touches (updated_at, heartbeat metadata) happen on every actor action and are not
-- workspace changes; only status, session and role transitions are, mirroring the SQLite trigger.
DROP TRIGGER IF EXISTS codorq_workspace_events_agents_update ON agent_instances;
CREATE TRIGGER codorq_workspace_events_agents_update AFTER UPDATE ON agent_instances FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.session_id IS DISTINCT FROM NEW.session_id OR OLD.role_json IS DISTINCT FROM NEW.role_json)
  EXECUTE FUNCTION codorq_append_workspace_event();
DROP TRIGGER IF EXISTS codorq_workspace_events_findings ON review_findings;
CREATE TRIGGER codorq_workspace_events_findings AFTER INSERT OR UPDATE OR DELETE ON review_findings FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();
DROP TRIGGER IF EXISTS codorq_workspace_events_qa ON qa_results;
CREATE TRIGGER codorq_workspace_events_qa AFTER INSERT OR UPDATE OR DELETE ON qa_results FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();
DROP TRIGGER IF EXISTS codorq_workspace_events_approvals ON approvals;
CREATE TRIGGER codorq_workspace_events_approvals AFTER INSERT OR UPDATE OR DELETE ON approvals FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();
DROP TRIGGER IF EXISTS codorq_workspace_events_summaries ON summary_task_workflows;
CREATE TRIGGER codorq_workspace_events_summaries AFTER INSERT OR UPDATE OR DELETE ON summary_task_workflows FOR EACH ROW EXECUTE FUNCTION codorq_append_workspace_event();

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

`;
}

export const POSTGRES_SCHEMA_SQL = buildPostgresSchemaSql()
