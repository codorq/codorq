
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  agent_id TEXT,
  workspace_id TEXT,
  host_id TEXT,
  pid INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TEXT,
  last_heartbeat_at TEXT,
  project_path TEXT,
  title TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT,
  mcp_transport_session_id TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  metadata_json TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  insight TEXT NOT NULL,
  confidence REAL DEFAULT 0.5,
  importance INTEGER NOT NULL DEFAULT 0,
  sensitivity TEXT NOT NULL DEFAULT 'public',
  supersedes_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT,
  key TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  dream_run_id TEXT,
  evidence_refs_json TEXT,
  generation INTEGER,
  scope TEXT,
  agent_family TEXT,
  project_path TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL,
  FOREIGN KEY (dream_run_id) REFERENCES dream_runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memory_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  project_path TEXT,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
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
  last_accessed_at TEXT,
  key TEXT,
  supersedes_id TEXT,
  dream_run_id TEXT,
  evidence_refs_json TEXT,
  generation INTEGER DEFAULT 0,
  FOREIGN KEY (dream_run_id) REFERENCES dream_runs(id) ON DELETE CASCADE
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_docs_fts USING fts5(
  path,
  content,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memory_doc_vectors (
  doc_id INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (doc_id) REFERENCES memory_docs(id) ON DELETE CASCADE
);


CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  namespace TEXT NOT NULL,
  primary_path TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  lead_agent_id TEXT,
  lead_state TEXT NOT NULL DEFAULT 'missing',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS workspace_paths (
  workspace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  ord INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS last_activity_digest (
  workspace_id TEXT PRIMARY KEY,
  recent_changes_json TEXT NOT NULL,
  open_blockers_json TEXT NOT NULL,
  handoffs_json TEXT NOT NULL,
  next_steps_json TEXT NOT NULL,
  stale_recovery_note TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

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
);

CREATE TABLE IF NOT EXISTS agent_instances (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  family TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role_json TEXT NOT NULL,
  session_id TEXT,
  is_lead INTEGER NOT NULL DEFAULT 0,
  lead_state TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  exit_reason TEXT,
  metadata_json TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lead_transitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  prev_lead_agent_id TEXT,
  new_lead_agent_id TEXT,
  trigger TEXT NOT NULL,
  reason TEXT,
  actor_agent_id TEXT,
  prev_lead_state TEXT,
  new_lead_state TEXT,
  created_at TEXT NOT NULL,
  metadata_json TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_lists (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent TEXT,
  project_path TEXT,
  tags TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 4),
  complexity INTEGER NOT NULL DEFAULT 1,
  owner_agent TEXT,
  tags TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT,
  last_mcp_session_id TEXT,
  FOREIGN KEY (list_id) REFERENCES task_lists(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  dep_type TEXT NOT NULL DEFAULT 'blocks',
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id, dep_type),
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id TEXT NOT NULL,
  task_id TEXT,
  event_type TEXT NOT NULL,
  actor_agent TEXT,
  actor_agent_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (list_id) REFERENCES task_lists(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS review_findings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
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
  blocking INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS qa_results (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  executed_checks_json TEXT NOT NULL,
  failing_checks_json TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  request_type TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  expires_at TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dream_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  agent_id TEXT,
  agent_family TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  input_session_count INTEGER NOT NULL,
  input_candidate_count INTEGER NOT NULL,
  output_candidate_count INTEGER NOT NULL,
  metadata_json TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memory_candidates (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  source_session_id TEXT,
  agent_family TEXT,
  agent_id TEXT,
  workspace_id TEXT,
  task_id TEXT,
  scope TEXT NOT NULL,
  candidate_type TEXT NOT NULL,
  confidence REAL DEFAULT 0.5,
  summary TEXT NOT NULL,
  evidence_refs_json TEXT,
  recommended_transition TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  supersedes_candidate_id TEXT,
  supersedes_memory_ref TEXT,
  decided_by TEXT,
  decided_at TEXT,
  metadata_json TEXT,
  dream_run_id TEXT,
  generation INTEGER DEFAULT 0,
  applied_memory_refs_json TEXT,
  FOREIGN KEY (dream_run_id) REFERENCES dream_runs(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS summary_task_workflows (
  summary_task_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  workflow TEXT NOT NULL,
  phase TEXT NOT NULL,
  plan_status TEXT,
  review_status TEXT,
  analysis_status TEXT,
  execution_ready INTEGER NOT NULL DEFAULT 0,
  starter_spec TEXT,
  starter_title TEXT,
  starter_roster_json TEXT,
  living_brief TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (summary_task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS summary_task_roster_slots (
  id TEXT PRIMARY KEY,
  summary_task_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  family TEXT NOT NULL,
  role TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'expected',
  assigned_agent_id TEXT,
  last_matched_at TEXT,
  interval_sec INTEGER,
  model TEXT,
  profile TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (summary_task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS execution_plans (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  summary_task_id TEXT,
  title TEXT NOT NULL,
  task_kind TEXT NOT NULL,
  spec TEXT,
  cadence_profile TEXT NOT NULL DEFAULT 'standard',
  worktree_strategy TEXT NOT NULL DEFAULT 'per-agent',
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (summary_task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS execution_agents (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  family TEXT NOT NULL,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  model TEXT,
  profile TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  last_run_at TEXT,
  next_run_at TEXT,
  last_exit_code INTEGER,
  last_summary TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (plan_id) REFERENCES execution_plans(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS execution_runs (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  execution_agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  pid INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  cwd TEXT,
  worktree_path TEXT,
  reason TEXT,
  summary TEXT,
  FOREIGN KEY (plan_id) REFERENCES execution_plans(id) ON DELETE CASCADE,
  FOREIGN KEY (execution_agent_id) REFERENCES execution_agents(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS execution_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL,
  timestamp TEXT NOT NULL,
  message TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES execution_runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_capabilities (
  id TEXT PRIMARY KEY,
  family TEXT NOT NULL,
  model TEXT NOT NULL,
  capability_tier INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  added_at TEXT NOT NULL,
  retired_at TEXT,
  updated_at TEXT NOT NULL,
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
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT,
  tmux_session_name TEXT,
  tmux_window_index INTEGER,
  tmux_pane_index INTEGER,
  wezterm_window_id TEXT,
  pane_title TEXT,
  last_heartbeat_at TEXT,
  status TEXT NOT NULL DEFAULT 'live',
  replaced_by_agent_id TEXT,
  context_usage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
  FOREIGN KEY (agent_id) REFERENCES agent_instances(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_terminal_bindings_unique_live ON terminal_bindings(workspace_id, agent_id) WHERE status <> 'replaced';

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
