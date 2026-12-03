import { DEFAULT_AGENT_NAMES, validateAgentNames } from '../shared-agent-names.js'

function readStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
function shortWorkspaceName(workspaceId: string): string {
  const base = workspaceId
    .replace(/-runtime$/i, '')
    .replace(/-workspace$/i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return base || 'workspace'
}

function numericSuffixToSlot(value: string | null | undefined): string | null {
  if (!value) return null
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric < 1) return null
  return CALLSIGN_SLOTS[numeric - 1] || null
}

const CALLSIGN_SLOTS: readonly string[] = DEFAULT_AGENT_NAMES

export function resolveOperatorCallsign(input: {
  family: string
  workspaceId: string
  logicalName: string
  metadata?: Record<string, unknown>
  activeOperatorLabels?: string[]
  namePool?: readonly string[]
  preserveExplicit?: boolean
}): string {
  const metadata = input.metadata || {}
  const explicit = readStringValue(metadata?.operatorCallsign) || readStringValue(metadata?.operatorLabel)

  const familyLower = input.family.toLowerCase()
  const fam = familyLower === 'codex' ? 'cx' :
              familyLower === 'claude' ? 'cl' :
              familyLower === 'antigravity' ? 'ag' :
              familyLower === 'opencode' ? 'oc' :
              familyLower === 'human' ? 'hm' :
              familyLower === 'system' ? 'sy' :
              familyLower.slice(0, 2)

  const ws = shortWorkspaceName(input.workspaceId).slice(0, 8) || 'ws'
  const match = input.logicalName.match(/-(\d+)$/)

  const ordinal = match ? match[1] : '1'
  const slot = numericSuffixToSlot(ordinal)

  // If the explicit label matches the logical slot pattern of the current family,
  // we override it with the compact phonetic version. This handles backfilling.
  const literal = input.preserveExplicit || metadata.operatorCallsignLiteral === true
  const isLogicalPattern = !literal && explicit && (
    explicit.startsWith(familyLower + '-') ||
    explicit.startsWith(fam + '-')
  ) && explicit.match(/-(\d+)$/)

  if (explicit && !isLogicalPattern) {
    const normalized = literal ? explicit : explicit.replace(/-(\d+)$/, (_match, ord) => {
      const s = numericSuffixToSlot(ord)
      return s ? `-${s}` : `-${ord}`
    })
    // The suffix is the operator's spoken shorthand, so it must stay unique across the
    // whole workspace: an explicit hint that collides with a reserved slot of ANOTHER
    // family (cl-…-gamma vs ag-…-gamma) falls through to allocation instead of winning.
    if (!reservedCallsignSlots(input.activeOperatorLabels).has(callsignSlotSuffix(normalized) || '')) {
      return normalized
    }
  }

  if (input.activeOperatorLabels) {
    const active = new Set(input.activeOperatorLabels.map((label) => label.trim()).filter(Boolean))
    const activeSlots = reservedCallsignSlots(input.activeOperatorLabels)
    const names = input.namePool ? validateAgentNames(input.namePool) : CALLSIGN_SLOTS
    for (const slot of names) {
      const candidate = `${fam}-${ws}-${slot}`
      if (!active.has(candidate) && !activeSlots.has(slot)) return candidate
    }
    let ordinal = Math.max(CALLSIGN_SLOTS.length + 1, names.length + 1)
    while (active.has(`${fam}-${ws}-${ordinal}`) || activeSlots.has(String(ordinal))) ordinal += 1
    return `${fam}-${ws}-${ordinal}`
  }

  return `${fam}-${ws}-${slot || ordinal}`
}

export function callsignSlotSuffix(label: string): string | null {
  const suffix = label.trim().toLowerCase().split('-').pop()
  return suffix || null
}

/** Collect normalized spoken callsign slot suffixes across any operator identity labels. */
export function reservedCallsignSlots(labels: Iterable<string> | undefined): Set<string> {
  const out = new Set<string>()
  for (const label of labels || []) {
    const slot = label && label.trim() ? callsignSlotSuffix(label) : null
    if (slot) out.add(slot)
  }
  return out
}
