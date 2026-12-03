import type { TaskRecord, TaskGraph } from './task-record-types.js'
import type { SummaryTaskWorkflowRecord } from './summary-workflow.js'
import type { TaskMirrorInput } from './task-file-mirror.js'
import { readStringValue } from './metadata-utils.js'

type MirrorGraph = Pick<TaskGraph, 'tasks'>
type Diagnostic = { taskId: string; error: string }

export interface TaskDetailMirrorPorts {
  generatedAt(): string
  baseDir(): string
  graph(workspaceId: string): MirrorGraph
  graphAsync(workspaceId: string): Promise<MirrorGraph>
  workflow(task: TaskRecord): SummaryTaskWorkflowRecord | null
  workflowAsync(task: TaskRecord): Promise<SummaryTaskWorkflowRecord | null>
  write(baseDir: string, input: TaskMirrorInput): void
  queue(workspaceId: string, generatedAt: string, graph: MirrorGraph): void
  debug(detail: () => Diagnostic): void
}

export function writeTaskDetailMirror(task: TaskRecord, ports: TaskDetailMirrorPorts): void {
  const workspaceId = readStringValue(task.metadata?.workspaceId)
  if (!workspaceId) return
  try {
    const generatedAt = ports.generatedAt()
    const graph = ports.graph(workspaceId)
    const detail = graph.tasks.find((entry) => entry.id === task.id)
    ports.write(ports.baseDir(), {
      workspaceId,
      task,
      generatedAt,
      detail,
      workflow: ports.workflow(task)
    })
    ports.queue(workspaceId, generatedAt, graph)
  } catch (err) {
    ports.debug(() => ({
      taskId: task.id,
      error: err instanceof Error ? err.message : String(err)
    }))
  }
}

export async function writeTaskDetailMirrorAsync(task: TaskRecord, ports: TaskDetailMirrorPorts): Promise<void> {
  const workspaceId = readStringValue(task.metadata?.workspaceId)
  if (!workspaceId) return
  try {
    const generatedAt = ports.generatedAt()
    const graph = await ports.graphAsync(workspaceId)
    const detail = graph.tasks.find((entry) => entry.id === task.id)
    ports.write(ports.baseDir(), {
      workspaceId,
      task,
      generatedAt,
      detail,
      workflow: await ports.workflowAsync(task)
    })
    ports.queue(workspaceId, generatedAt, graph)
  } catch (err) {
    ports.debug(() => ({
      taskId: task.id,
      error: err instanceof Error ? err.message : String(err)
    }))
  }
}
