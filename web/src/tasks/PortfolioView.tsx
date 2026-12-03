import type { TaskGraphPortfolioSummary, TaskGraphPortfolioSummaryRow, TaskNode } from '../types'
import { getPriorityCode, normalizePriorityLevel } from '../shared/priority'
import { formatTaskStatus } from '../shared/status'

type Props = {
  summary: TaskGraphPortfolioSummary | null
  tasks: TaskNode[]
  selectedTaskId: string
  onSelect: (id: string) => void
  loading?: boolean
}

function stageSummary(row: TaskGraphPortfolioSummaryRow): string {
  return Object.entries(row.stageCounts).map(([status, count]) => `${count} ${formatTaskStatus(status)}`).join(' · ')
}

function taskSummaryTaskId(task: TaskNode): string | undefined {
  const metadataSummaryTaskId = task.metadata?.summaryTaskId
  return typeof metadataSummaryTaskId === 'string' ? metadataSummaryTaskId : task.summaryTaskId
}

function TaskChip({ task, selectedTaskId, onSelect }: { task: TaskNode; selectedTaskId: string; onSelect: (id: string) => void }) {
  return (
    <button type="button" className={`portfolio-task ${task.id === selectedTaskId ? 'selected' : ''}`} onClick={() => onSelect(task.id)}>
      <span className={`task-row-prio task-row-prio-${normalizePriorityLevel(task.priority)}`}>{getPriorityCode(task.priority)}</span>
      <span className="portfolio-task-title">{task.title}</span>
      <span className={`status-badge status-${task.status}`}>{formatTaskStatus(task.status)}</span>
    </button>
  )
}

function PortfolioCard({ row, children, selectedTaskId, onSelect }: { row: TaskGraphPortfolioSummaryRow; children: TaskNode[]; selectedTaskId: string; onSelect: (id: string) => void }) {
  return (
    <article className="portfolio-card">
      <header className="portfolio-card-header">
        <div>
          <h3>{row.title}</h3>
          <p className="muted">{row.childCount ? `${row.childCount} child tasks` : 'Summary task'} · {stageSummary(row)}</p>
        </div>
        <span className={`status-badge status-${row.status}`}>{formatTaskStatus(row.status)}</span>
      </header>
      {children.length > 0 ? <div className="portfolio-card-tasks">{children.map((task) => <TaskChip key={task.id} task={task} selectedTaskId={selectedTaskId} onSelect={onSelect} />)}</div> : <p className="muted">No child tasks in this graph.</p>}
    </article>
  )
}

export function PortfolioView({ summary, tasks, selectedTaskId, onSelect, loading = false }: Props) {
  if (loading || !summary) return <p className="muted task-list-empty">Loading portfolio…</p>
  const rows = summary.portfolio.rows
  const groupedIds = new Set(rows.map((row) => row.id))
  const groupedTasks = new Set<string>()
  const cards = rows.map((row) => {
    const children = tasks.filter((task) => taskSummaryTaskId(task) === row.id)
    children.forEach((task) => groupedTasks.add(task.id))
    return <PortfolioCard key={row.id} row={row} children={children} selectedTaskId={selectedTaskId} onSelect={onSelect} />
  })
  const ungrouped = tasks.filter((task) => !groupedTasks.has(task.id) && !groupedIds.has(task.id))
  return (
    <div className="portfolio-view">
      <div className="portfolio-summary muted">{summary.totalTasks} tasks · {summary.portfolio.activeSummaries} active initiatives · {summary.activeSprint.executionRows.length} currently in flight</div>
      <div className="portfolio-cards">{cards}</div>
      {ungrouped.length > 0 && <section className="portfolio-card portfolio-card-ungrouped"><h3>Unparented or unresolved</h3><p className="muted">These tasks are retained even when their summary task is missing or archived.</p><div className="portfolio-card-tasks">{ungrouped.map((task) => <TaskChip key={task.id} task={task} selectedTaskId={selectedTaskId} onSelect={onSelect} />)}</div></section>}
      {summary.portfolio.truncated && <p className="muted">Some initiatives are omitted from this bounded summary; use List view for the complete graph.</p>}
    </div>
  )
}
