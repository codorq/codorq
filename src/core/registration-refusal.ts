import type { MemoryService } from './service.js'
import type { AgentInstanceRecord } from './agents-service.js'

// Registration writes its identity row before the runtime session start proves the caller's
// pane, family and process. When that start is refused, a row this registration created must not
// stay behind as an active identity with no live session. Only that fresh row is retired, under
// the registration lock and only while it is unchanged; a reclaimed identity keeps its row, roles,
// tasks and bindings exactly as the refusal found them. The original refusal is rethrown unchanged.
export async function startSessionOrRetireFreshRegistration<T>(
  service: MemoryService,
  agent: AgentInstanceRecord,
  registration: { created: boolean },
  start: () => Promise<T>
): Promise<T> {
  try {
    return await start()
  } catch (error) {
    if (registration.created) {
      // A failing retirement must not replace the refusal the caller needs to see.
      try {
        const retired = await service.retireRefusedFreshRegistrationAsync(agent)
        console.error(retired
          ? `[agent-register] session start refused; retired the identity ${agent.id} this registration created`
          : `[agent-register] session start refused; identity ${agent.id} was bound or changed concurrently and was left as found`)
      } catch (retirementError) {
        console.error(`[agent-register] session start refused; retiring the identity ${agent.id} this registration created was not confirmed: ${retirementError instanceof Error ? retirementError.message : String(retirementError)}`)
      }
    }
    throw error
  }
}
