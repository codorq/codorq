import { useEffect, useRef, type ReactNode } from 'react'
import type { TaskNode } from '../types'
import { getComplexityLabel, normalizeComplexityLevel, type TaskComplexityLevel } from '../shared/complexity'
import { TASK_PRIORITIES } from '../shared/priority'
import { formatTaskStatus } from '../shared/status'
import {
  DEFAULT_EXCLUDED_TAGS,
  OPEN_TASK_STATUSES,
  TASK_STATUSES,
  activeFilterCount,
  activeQuickFilterPreset,
  applyQuickFilterPreset,
  clearAllTaskFilters,
  createDefaultTaskTriageState,
  type AssignmentFilter,
  type BlockedFilter,
  type BooleanFilter,
  type ExecutionFilter,
  type QuickFilterPreset,
  type RowScopeFilter,
  type TaskSortKey,
  type TaskTriageState
} from './taskQuery'

type AgentOption = { id: string; label: string }

type Props = {
  state: TaskTriageState
  onChange: (next: TaskTriageState) => void
  tasks: TaskNode[]
  agents: AgentOption[]
  visibleCount: number
  loading?: boolean
  unavailable?: boolean
}

const QUICK_FILTERS: Array<{ id: QuickFilterPreset; label: string }> = [
  { id: 'open', label: 'Open work' },
  { id: 'ready-unassigned', label: 'Ready + unassigned' },
  { id: 'blocked', label: 'Blocked or has blockers' },
  { id: 'blocking', label: 'Blocking others' },
  { id: 'high-open', label: 'P0/P1 open' },
  { id: 'recent', label: 'Changed 24h' }
]

const ASSIGNMENT_OPTIONS: Array<{ value: AssignmentFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'assigned', label: 'Assigned' },
  { value: 'unassigned', label: 'Unassigned' }
]

const BLOCKED_OPTIONS: Array<{ value: BlockedFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'any', label: 'Blocked or has blockers' },
  { value: 'status', label: 'Status is blocked' },
  { value: 'blockers', label: 'Has unresolved blockers' },
  { value: 'none', label: 'Neither' }
]

const BLOCKING_OPTIONS: Array<{ value: BooleanFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'yes', label: 'Blocks other tasks' },
  { value: 'no', label: 'Blocks none' }
]

const EXECUTION_OPTIONS: Array<{ value: ExecutionFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'executing', label: 'Executing with fresh evidence' },
  { value: 'stalled', label: 'Stalled claims' }
]

const ROW_SCOPE_OPTIONS: Array<{ value: RowScopeFilter; label: string }> = [
  { value: 'all', label: 'All tasks' },
  { value: 'leaves', label: 'Executable leaves only' }
]

const PRIMARY_COMPLEXITY_LEVELS: TaskComplexityLevel[] = [1, 2, 3, 4, 5]

function optionLabel<T extends string>(options: Array<{ value: T; label: string }>, value: T): string {
  return options.find((option) => option.value === value)?.label ?? 'All'
}

const SORT_KEY_LABELS: Record<TaskSortKey, string> = {
  priority: 'Priority',
  status: 'Status',
  updated: 'Updated',
  created: 'Created',
  'active-sprint': 'Active sprint',
  'critical-path': 'Critical path',
  dependents: 'Downstream dependents',
  assignee: 'Assignee',
  title: 'Title'
}

function arraysEqual(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function selectedLabel(values: readonly unknown[], allLabel: string): string {
  return values.length === 0 ? allLabel : `${values.length} selected`
}

function toggleValue<T>(values: T[], value: T): T[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value]
}

function useCloseDetailsOnOutside() {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const details = ref.current
    if (!details) return
    const closeOnOutside = (event: PointerEvent) => {
      if (details.open && event.target instanceof Node && !details.contains(event.target)) {
        details.open = false
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && details.open) details.open = false
    }
    document.addEventListener('pointerdown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [])
  return ref
}

function FilterMenu({
  label,
  valueLabel,
  onReset,
  children
}: {
  label: string
  valueLabel: string
  onReset: () => void
  children: ReactNode
}) {
  const detailsRef = useCloseDetailsOnOutside()
  return (
    <details className="task-triage-filter" ref={detailsRef}>
      <summary><span>{label}</span><strong>{valueLabel}</strong></summary>
      <div className="task-triage-filter-menu">
        <div className="task-triage-filter-head">
          <strong>{label}</strong>
          <button type="button" className="text-button" onClick={onReset}>All</button>
        </div>
        {children}
      </div>
    </details>
  )
}

export function TaskTriageToolbar({ state, onChange, tasks, agents, visibleCount, loading = false, unavailable = false }: Props) {
  const timeRef = useCloseDetailsOnOutside()
  const sortEditorRef = useCloseDetailsOnOutside()
  const activePreset = activeQuickFilterPreset(state)
  const tagOptions = Array.from(new Set(tasks.flatMap((task) => task.tags || []))).sort()
  const complexityOptions = tasks.some((task) => normalizeComplexityLevel(task.complexity) === 0)
    ? [0, ...PRIMARY_COMPLEXITY_LEVELS]
    : PRIMARY_COMPLEXITY_LEVELS
  const update = <K extends keyof TaskTriageState>(key: K, value: TaskTriageState[K]) => {
    onChange({ ...state, [key]: value })
  }
  const statusLabel = arraysEqual(state.statuses, OPEN_TASK_STATUSES)
    ? 'Open'
    : state.statuses.length === 1
      ? formatTaskStatus(state.statuses[0])
      : selectedLabel(state.statuses, 'All')
  const excludeLabel = arraysEqual(state.excludeTags, DEFAULT_EXCLUDED_TAGS)
    ? 'Supporting tasks hidden'
    : selectedLabel(state.excludeTags, 'All')

  const moveSortRule = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= state.customSort.length) return
    const next = [...state.customSort]
    ;[next[index], next[target]] = [next[target], next[index]]
    onChange({ ...state, sortPreset: 'custom', customSort: next })
  }

  return (
    <section className="task-triage" aria-label="Task triage controls">
      <div className="task-triage-search-row">
        <label className="task-triage-search">
          <span>Search</span>
          <input
            type="search"
            value={state.query}
            placeholder="ID, title, keywords"
            onChange={(event) => update('query', event.target.value)}
          />
        </label>
        <div className="task-triage-reset-actions">
          <button type="button" onClick={() => onChange(createDefaultTaskTriageState())}>Reset to Open work</button>
          <button type="button" onClick={() => onChange(clearAllTaskFilters(state))}>Clear all filters</button>
        </div>
      </div>

      <div className="task-triage-presets" role="toolbar" aria-label="Quick task filters">
        {QUICK_FILTERS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={activePreset === preset.id ? 'active' : ''}
            aria-pressed={activePreset === preset.id}
            onClick={() => onChange(applyQuickFilterPreset(state, preset.id))}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="task-triage-filters">
        <FilterMenu label="Status" valueLabel={statusLabel} onReset={() => update('statuses', [])}>
          <div className="task-triage-options task-triage-options-status">
            {TASK_STATUSES.map((status) => (
              <label key={status}>
                <input
                  type="checkbox"
                  checked={state.statuses.includes(status)}
                  onChange={() => update('statuses', toggleValue(state.statuses, status))}
                />
                <span>{formatTaskStatus(status)}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Priority" valueLabel={selectedLabel(state.priorities, 'All')} onReset={() => update('priorities', [])}>
          <div className="task-triage-options">
            {TASK_PRIORITIES.map((priority) => (
              <label key={priority.level}>
                <input
                  type="checkbox"
                  checked={state.priorities.includes(priority.level)}
                  onChange={() => update('priorities', toggleValue(state.priorities, priority.level).sort())}
                />
                <span>P{priority.level} {priority.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Complexity" valueLabel={selectedLabel(state.complexities, 'All')} onReset={() => update('complexities', [])}>
          <div className="task-triage-options">
            {complexityOptions.map((complexity) => (
              <label key={complexity}>
                <input
                  type="checkbox"
                  checked={state.complexities.includes(complexity)}
                  onChange={() => update('complexities', toggleValue(state.complexities, complexity).sort())}
                />
                <span>{getComplexityLabel(complexity)}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Agent" valueLabel={selectedLabel(state.agents, 'All')} onReset={() => update('agents', [])}>
          <div className="task-triage-options task-triage-options-agents">
            {agents.length === 0 && <span className="muted">No assigned agents</span>}
            {agents.map((agent) => (
              <label key={agent.id} title={agent.id}>
                <input
                  type="checkbox"
                  checked={state.agents.includes(agent.id)}
                  onChange={() => update('agents', toggleValue(state.agents, agent.id).sort())}
                />
                <span>{agent.label}</span>
                <code>{agent.id.slice(-8)}</code>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Assignment" valueLabel={optionLabel(ASSIGNMENT_OPTIONS, state.assignment)} onReset={() => update('assignment', 'all')}>
          <div className="task-triage-options">
            {ASSIGNMENT_OPTIONS.map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name="triage-assignment"
                  checked={state.assignment === option.value}
                  onChange={() => update('assignment', option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Blocked state" valueLabel={optionLabel(BLOCKED_OPTIONS, state.blocked)} onReset={() => update('blocked', 'all')}>
          <div className="task-triage-options">
            {BLOCKED_OPTIONS.map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name="triage-blocked"
                  checked={state.blocked === option.value}
                  onChange={() => update('blocked', option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Blocking" valueLabel={optionLabel(BLOCKING_OPTIONS, state.blocking)} onReset={() => update('blocking', 'all')}>
          <div className="task-triage-options">
            {BLOCKING_OPTIONS.map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name="triage-blocking"
                  checked={state.blocking === option.value}
                  onChange={() => update('blocking', option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Execution" valueLabel={optionLabel(EXECUTION_OPTIONS, state.execution)} onReset={() => update('execution', 'all')}>
          <div className="task-triage-options">
            {EXECUTION_OPTIONS.map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name="triage-execution"
                  checked={state.execution === option.value}
                  onChange={() => update('execution', option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Rows" valueLabel={optionLabel(ROW_SCOPE_OPTIONS, state.rowScope)} onReset={() => update('rowScope', 'all')}>
          <div className="task-triage-options">
            {ROW_SCOPE_OPTIONS.map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name="triage-row-scope"
                  checked={state.rowScope === option.value}
                  onChange={() => update('rowScope', option.value)}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Tags +" valueLabel={selectedLabel(state.includeTags, 'All')} onReset={() => update('includeTags', [])}>
          <div className="task-triage-options">
            {tagOptions.length === 0 && <span className="muted">No tags</span>}
            {tagOptions.map((tag) => (
              <label key={tag}>
                <input
                  type="checkbox"
                  checked={state.includeTags.includes(tag)}
                  onChange={() => update('includeTags', toggleValue(state.includeTags, tag).sort())}
                />
                <span>{tag}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <FilterMenu label="Tags -" valueLabel={excludeLabel} onReset={() => update('excludeTags', [])}>
          <div className="task-triage-options">
            {Array.from(new Set([...DEFAULT_EXCLUDED_TAGS, ...tagOptions])).sort().map((tag) => (
              <label key={tag}>
                <input
                  type="checkbox"
                  checked={state.excludeTags.includes(tag)}
                  onChange={() => update('excludeTags', toggleValue(state.excludeTags, tag).sort())}
                />
                <span>{tag}</span>
              </label>
            ))}
          </div>
        </FilterMenu>

        <details className="task-triage-filter task-triage-time" ref={timeRef}>
          <summary><span>Time</span><strong>{state.timeRange === 'all' ? 'Any' : `${state.timeField} ${state.timeRange}`}</strong></summary>
          <div className="task-triage-filter-menu">
            <div className="task-triage-filter-head">
              <strong>Time</strong>
              <button type="button" className="text-button" onClick={() => onChange({ ...state, timeRange: 'all', customFrom: '', customTo: '' })}>All</button>
            </div>
            <label>Field
              <select value={state.timeField} onChange={(event) => update('timeField', event.target.value as TaskTriageState['timeField'])}>
                <option value="updated">Updated</option>
                <option value="created">Created</option>
              </select>
            </label>
            <label>Range
              <select value={state.timeRange} onChange={(event) => update('timeRange', event.target.value as TaskTriageState['timeRange'])}>
                <option value="all">Any time</option>
                <option value="1h">Last hour</option>
                <option value="24h">Last 24h</option>
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
                <option value="custom">Custom</option>
              </select>
            </label>
            {state.timeRange === 'custom' && (
              <>
                <label>From<input type="datetime-local" value={state.customFrom} onChange={(event) => update('customFrom', event.target.value)} /></label>
                <label>To<input type="datetime-local" value={state.customTo} onChange={(event) => update('customTo', event.target.value)} /></label>
              </>
            )}
          </div>
        </details>
      </div>

      <div className="task-triage-summary-row">
        <span className="muted">
          {activePreset ? QUICK_FILTERS.find((preset) => preset.id === activePreset)?.label : `Custom filters (${activeFilterCount(state)})`}
        </span>
        <label className="task-triage-sort">
          <span>Sort</span>
          <select value={state.sortPreset} onChange={(event) => update('sortPreset', event.target.value as TaskTriageState['sortPreset'])}>
            <option value="importance">Importance (runtime order)</option>
            <option value="priority-status">Priority then status</option>
            <option value="status-priority">Status then priority</option>
            <option value="recent">Recently updated</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        <details className="task-sort-editor" ref={sortEditorRef}>
          <summary>Edit precedence</summary>
          <div className="task-sort-editor-menu">
            {state.customSort.map((rule, index) => (
              <div className="task-sort-rule" key={`${rule.key}-${index}`}>
                <select
                  aria-label={`Sort key ${index + 1}`}
                  value={rule.key}
                  onChange={(event) => {
                    const next = state.customSort.map((item, itemIndex) => itemIndex === index
                      ? { ...item, key: event.target.value as TaskSortKey }
                      : item)
                    onChange({ ...state, sortPreset: 'custom', customSort: next })
                  }}
                >
                  {Object.entries(SORT_KEY_LABELS).map(([key, label]) => (
                    <option
                      key={key}
                      value={key}
                      disabled={state.customSort.some((item, itemIndex) => itemIndex !== index && item.key === key)}
                    >{label}</option>
                  ))}
                </select>
                <select
                  aria-label={`Sort direction ${index + 1}`}
                  value={rule.direction}
                  onChange={(event) => {
                    const next = state.customSort.map((item, itemIndex) => itemIndex === index
                      ? { ...item, direction: event.target.value as 'asc' | 'desc' }
                      : item)
                    onChange({ ...state, sortPreset: 'custom', customSort: next })
                  }}
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
                <button type="button" title="Move up" aria-label="Move sort key up" onClick={() => moveSortRule(index, -1)}>↑</button>
                <button type="button" title="Move down" aria-label="Move sort key down" onClick={() => moveSortRule(index, 1)}>↓</button>
                <button
                  type="button"
                  title="Remove sort key"
                  aria-label="Remove sort key"
                  disabled={state.customSort.length === 1}
                  onClick={() => onChange({ ...state, sortPreset: 'custom', customSort: state.customSort.filter((_, itemIndex) => itemIndex !== index) })}
                >×</button>
              </div>
            ))}
            <button
              type="button"
              disabled={state.customSort.length >= 4}
              onClick={() => {
                const key = (Object.keys(SORT_KEY_LABELS) as TaskSortKey[])
                  .find((candidate) => !state.customSort.some((rule) => rule.key === candidate))
                if (key) onChange({ ...state, sortPreset: 'custom', customSort: [...state.customSort, { key, direction: 'asc' }] })
              }}
            >Add key</button>
          </div>
        </details>
        <strong className="task-triage-count">{loading ? 'Loading tasks…' : unavailable ? 'Tasks unavailable' : `${visibleCount} of ${tasks.length} tasks`}</strong>
      </div>
    </section>
  )
}
