import { formatTs } from '../utils.js'

export function memoryLabel(value: string): string {
  const label = value.trim().replace(/[_-]+/g, ' ').toLowerCase()
    .replace(/\b(?:qa|mcp|api)\b/g, word => word.toUpperCase())
  return label ? label[0].toUpperCase() + label.slice(1) : 'Uncategorized'
}

const agentFamilies: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Antigravity',
  opencode: 'OpenCode'
}

export function memoryTopicLabel(topic: string): string {
  const [kind, ...path] = topic.split('/').filter(Boolean)
  if (kind === 'agent' && path.length === 1) {
    const known = /^(codex|claude|antigravity|opencode)-.+-(\d+)$/.exec(path[0])
    return known ? `${agentFamilies[known[1]]} agent ${known[2]}` : `Agent memory · ${path[0].slice(0, 8)}`
  }
  return [kind, ...path].filter(Boolean).map(memoryLabel).join(' / ') || 'Uncategorized topic'
}

export function memoryDateLabel(value: string | undefined): string | null {
  return value && Number.isFinite(Date.parse(value)) ? formatTs(value) : null
}
