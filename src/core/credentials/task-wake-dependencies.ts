import { overlayDependencies } from './dependency-overlay.js'
import type { TasksCrudDeps } from '../tasks-crud.js'
import { currentCorePrincipal } from './execution-context.js'

type TaskWakeDependencies = Pick<TasksCrudDeps,
  'maybeWakeAssignedAgentForTaskAsync' | 'maybeWakeRoleReadyAgentForTaskAsync' |
  'maybeWakeStageBacklogAfterTransitionAsync' | 'maybeWakeLeadOnEmptyExecutableBacklogAsync' |
  'maybeWakeLeadForEventAsync' | 'maybeAutoContinueActorAsync'>

// Credential task mutations persist their ordinary durable queue effects. They
// do not delegate raw scheduler repair/assignment authority to service callbacks,
// including after commit. Host reconciliation covers role-ready/assigned work;
// core lead signals and auto-continue nudges may never be delivered.
export function coreTaskWakeDependencies<T extends TaskWakeDependencies>(deps: T): T
export function coreTaskWakeDependencies(deps: TaskWakeDependencies): TaskWakeDependencies {
  if (!currentCorePrincipal()) return deps
  return overlayDependencies(deps, {
    maybeWakeAssignedAgentForTaskAsync: async () => undefined,
    maybeWakeRoleReadyAgentForTaskAsync: async () => undefined,
    maybeWakeStageBacklogAfterTransitionAsync: async () => undefined,
    maybeWakeLeadOnEmptyExecutableBacklogAsync: async () => undefined,
    maybeWakeLeadForEventAsync: () => undefined,
    maybeAutoContinueActorAsync: async () => undefined
  })
}
