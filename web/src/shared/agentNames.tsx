import * as React from 'react'

// One way to show an agent to the operator: its display name, with the raw id kept for hover and
// copy. Raw ids such as codex-codorq-runtime-381 are diagnostics, not names.

export type AgentNameSource = { id: string; displayName?: string | null; operatorLabel?: string | null }

export function agentDisplayLabel(id: string, displayName?: string | null): string {
  const name = displayName?.trim()
  return name || id
}

/** Builds an id -> display name lookup from any agent list that carries display names. */
export function agentNameLookup(agents: AgentNameSource[] | undefined | null): (id: string) => string | undefined {
  const names = new Map<string, string>()
  for (const agent of agents || []) {
    const name = agent.operatorLabel?.trim() || agent.displayName?.trim()
    if (name) names.set(agent.id, name)
  }
  return (id: string) => names.get(id)
}

export function AgentName({ id, displayName, className }: { id: string; displayName?: string | null; className?: string }) {
  const label = agentDisplayLabel(id, displayName)
  return <span className={className} title={label === id ? undefined : id}>{label}</span>
}
