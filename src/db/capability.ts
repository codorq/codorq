import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type pg from 'pg'
import { canonicalizeAntigravityModel } from '../../scripts/lib/antigravity-model.mjs'

export const FALLBACK_CAPABILITY_TIER = 3
export const DEFAULT_HARNESS_TIER = 3

export type CapabilityTier = 1 | 2 | 3 | 4 | 5 | 6
export type CostClass = 'low' | 'medium' | 'high'
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultracode' | 'auto' | 'unknown'

export interface AgentScore {
  modelTier: CapabilityTier
  harnessTier: CapabilityTier
  effectiveScore: number
  effectiveTier: CapabilityTier
  terminalScore?: number
  codingScore?: number
  reviewScore?: number
  safetyScore?: number
  costClass: CostClass
  effortLevel?: EffortLevel
  effortModifier?: number
}

export interface AgentScoreInput {
  modelTier: number
  harnessTier?: number
  effortLevel?: EffortLevel | string | null
  effortModifier?: number
  roleFitModifier?: number
  terminalScore?: number
  codingScore?: number
  reviewScore?: number
  safetyScore?: number
  costClass?: CostClass
}

export const DEFAULT_AGENT_SCORE_WEIGHTS = {
  modelTier: 0.55,
  harnessTier: 0.30,
  effort: 0.10,
  roleFit: 0.05
} as const

const EFFORT_MODIFIERS: Record<EffortLevel, number> = {
  low: -1,
  medium: 0,
  high: 0.3,
  xhigh: 0.5,
  max: 0.7,
  ultracode: 1,
  auto: 0,
  unknown: 0
}

export interface AgentCapabilityRow {
  id: string
  family: string
  model: string
  capabilityTier: number
  status: 'active' | 'retired'
  notes: string | null
  addedAt: string
  retiredAt: string | null
  updatedAt: string
  manualOverride?: number | null
  tierEdited?: boolean | number
}

export function normalizeCapabilityTier(value: number | null | undefined): CapabilityTier {
  if (typeof value !== 'number' || Number.isNaN(value)) return FALLBACK_CAPABILITY_TIER
  return Math.max(1, Math.min(6, Math.round(value))) as CapabilityTier
}

export function normalizeEffortLevel(value: EffortLevel | string | null | undefined): EffortLevel {
  if (!value) return 'unknown'
  // GPT-6.1 pickers label their top effort `ultra`, the level tab titles already show for
  // `ultracode`; score it as that level instead of losing it to `unknown`.
  if (value === 'ultra') return 'ultracode'
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max' || value === 'ultracode' || value === 'auto') return value
  return 'unknown'
}

export function effortModifierFor(value: EffortLevel | string | null | undefined): number {
  return EFFORT_MODIFIERS[normalizeEffortLevel(value)]
}

export function defaultHarnessTierForFamily(family: string | null | undefined): CapabilityTier {
  switch ((family ?? '').toLowerCase()) {
    case 'antigravity':
    case 'codex':
      return 5
    case 'claude':
    case 'gemini':
    case 'opencode':
      return 4
    default:
      return DEFAULT_HARNESS_TIER
  }
}

export function computeEffectiveCapabilityTier(input: AgentScoreInput): CapabilityTier {
  return normalizeCapabilityTier(computeEffectiveCapabilityScore(input))
}

export function computeEffectiveCapabilityScore(input: AgentScoreInput): number {
  const modelTier = normalizeCapabilityTier(input.modelTier)
  const harnessTier = normalizeCapabilityTier(input.harnessTier ?? DEFAULT_HARNESS_TIER)
  const effortModifier = input.effortModifier ?? effortModifierFor(input.effortLevel)
  const roleFitModifier = input.roleFitModifier ?? 0
  const effortTier = Math.max(1, Math.min(6, modelTier + effortModifier))
  const roleFitTier = Math.max(1, Math.min(6, modelTier + roleFitModifier))
  return Math.max(1, Math.min(6,
    modelTier * DEFAULT_AGENT_SCORE_WEIGHTS.modelTier +
    harnessTier * DEFAULT_AGENT_SCORE_WEIGHTS.harnessTier +
    effortTier * DEFAULT_AGENT_SCORE_WEIGHTS.effort +
    roleFitTier * DEFAULT_AGENT_SCORE_WEIGHTS.roleFit
  ))
}

export function buildAgentScore(input: AgentScoreInput): AgentScore {
  const effortLevel = normalizeEffortLevel(input.effortLevel)
  const effortModifier = input.effortModifier ?? effortModifierFor(effortLevel)
  const effectiveScore = computeEffectiveCapabilityScore({ ...input, effortLevel, effortModifier })
  return {
    modelTier: normalizeCapabilityTier(input.modelTier),
    harnessTier: normalizeCapabilityTier(input.harnessTier ?? DEFAULT_HARNESS_TIER),
    effectiveScore,
    effectiveTier: normalizeCapabilityTier(effectiveScore),
    terminalScore: input.terminalScore,
    codingScore: input.codingScore,
    reviewScore: input.reviewScore,
    safetyScore: input.safetyScore,
    costClass: input.costClass ?? 'medium',
    effortLevel,
    effortModifier
  }
}

const EXCEPTIONAL_USE_ASTRA_NOTES =
  'Provisional Codex top lane; most capable Codex model but approximately 2.5x the cost of gpt-5.6-sol. ' +
  'Exceptional use only: reserved for complexity-5 work or explicit lead/operator selection, never routine automatic routing. ' +
  'Benchmark evidence pending'

const OPUS_5_5_NOTES =
  'Provisional Claude top lane, Astra/Fable-level capability; benchmark evidence pending. ' +
  'Routine routing reaches it only when no cheaper capable agent is idle'

const EXCEPTIONAL_USE_FABLE_NOTES =
  'Mythos-class; a tier above Opus. Reserve for the most demanding review/QA/audits; token-heavy. ' +
  'Exceptional use only: reserved for complexity-5 work or explicit lead/operator selection, never routine automatic routing'

const GEMINI_4_ARGON_NOTES =
  'Provisional Gemini 4 Argon lane. Operator calibration (22 Nov 2026), tier 6. AA Intelligence Index 50 at high. Live Argon MCP use was confirmed after a presence failure (21 Nov 2026, lesson c077cf31).'

// Capability tiers are local routing calibration, not published benchmark scores or effort ranks.
const GEMINI_4_HYDROGEN_NOTES =
  'Tier 6 operator calibration (22 Nov 2026). Everyday coding and agentic execution. ' +
  'AA Intelligence Index: medium 41, high 51, xhigh 54; preserve reported effort separately. ' +
  'See docs/research/MODEL_CATALOG_2026-11-21.md.'

const HAIKU_5_5_NOTES =
  'Provisional tier 3 bounded-work calibration (14 Nov 2026); fast summaries, classification and scoped coding assistance. ' +
  'Not Sonnet/Opus-level review or architecture calibration; see docs/research/MODEL_CATALOG_2026-11-14.md'

// GPT-6 Sol and Luna are provisional operator calibrations: Sol for complex coding, Luna for
// focused efficient work. The Codex picker order is a menu, not a measured ranking.
const CODEX_PICKER_ENTRIES: Array<{ family: string; model: string; capabilityTier: number; notes: string }> = [
  { family: 'codex', model: 'gpt-6.2-sol', capabilityTier: 6, notes: 'Provisional GPT-6.2 Sol top lane for routine coding; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-6.2-astra', capabilityTier: 6, notes: 'Provisional GPT-6.2 Astra top lane. Exceptional use only: reserved for complexity-5 work or explicit lead/operator selection. Benchmark evidence pending' },
  { family: 'codex', model: 'gpt-6.3-astra', capabilityTier: 6, notes: 'Provisional GPT-6.3 Astra top lane. Exceptional use only: reserved for complexity-5 work or explicit lead/operator selection. Benchmark evidence pending' },
  { family: 'codex', model: 'gpt-6.1-terra', capabilityTier: 5, notes: 'Provisional GPT-6.1 Terra lane; operator calibration (31 Oct 2026), benchmark evidence pending' },
  { family: 'codex', model: 'gpt-6-sol', capabilityTier: 5, notes: 'Provisional GPT-6 Sol lane for complex coding; picker order is not a ranking; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-6-luna', capabilityTier: 4, notes: 'Provisional GPT-6 Luna lane, tiered like gpt-5.6-luna; picker order is not a ranking; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-5.6-luna', capabilityTier: 4, notes: 'Provisional Codex 5.6 daily lane; benchmark evidence pending' }
]

const ANTIGRAVITY_EXCEPTIONAL_USE = 'Reserved for complexity-5 work or explicit lead/operator selection.'
const ANTIGRAVITY_GEMINI_QUOTA_NOTE = 'Antigravity Google AI quota bucket: Gemini Models.'
const GEMINI_4_CARBON_NOTES =
  'AA Intelligence Index 60 at high. Provisional operator calibration. Listed in the Gemini Models quota group in the operator account on 23 November 2026. Availability can vary by plan. ' +
  ANTIGRAVITY_EXCEPTIONAL_USE
const LEGACY_GEMINI_4_CARBON_NOTE =
  'AA Intelligence Index 60 at high. Provisional operator calibration. Available on Ultra and Enterprise. Gemini group placement is operator inference because Carbon is absent from the observed Pro quota page. ' +
  ANTIGRAVITY_EXCEPTIONAL_USE + ' ' + ANTIGRAVITY_GEMINI_QUOTA_NOTE
const ANTIGRAVITY_ORCHESTRATOR_PLANNERS = new Map([
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon']
])
const ANTIGRAVITY_MODEL_ENTRIES = [
  { model: 'gemini-4-neon', capabilityTier: 6, notes: `AA Intelligence Index 61 at xhigh. ${ANTIGRAVITY_EXCEPTIONAL_USE}` },
  { model: 'gemini-4-carbon', capabilityTier: 6, notes: GEMINI_4_CARBON_NOTES },
  { model: 'gemini-4-argon', capabilityTier: 6, notes: GEMINI_4_ARGON_NOTES, quotaBucket: 'Argon weekly limit on Pro, Gemini Models on Ultra' },
  { model: 'gemini-4-hydrogen', capabilityTier: 6, notes: GEMINI_4_HYDROGEN_NOTES },
  { model: 'orchestrator', capabilityTier: 5, notes: `Planner unspecified. Provisional operator calibration. ${ANTIGRAVITY_EXCEPTIONAL_USE}` },
  { model: 'gemini-pro-orchestrator-neon', capabilityTier: 6, notes: `Neon planner with Hydrogen executor in the CLI. Provisional operator calibration. ${ANTIGRAVITY_EXCEPTIONAL_USE}` },
  { model: 'gemini-pro-orchestrator', capabilityTier: 6, notes: `Carbon planner with Hydrogen executor. Provisional operator calibration informed by Google’s Terminal-Bench 4.1 comparison. ${ANTIGRAVITY_EXCEPTIONAL_USE}` },
  { model: 'gemini-pro-orchestrator-argon', capabilityTier: 5, notes: 'Argon planner with Hydrogen executor in the CLI. Provisional operator calibration. Separate Pro Argon-limit accounting for this pair is unverified.' },
  { model: 'Gemini 3.8 Flash (Medium)', capabilityTier: 4, notes: 'Provisional Antigravity daily lane. AA Intelligence Index 30 at medium.' },
  { model: 'claude-opus-5-5', capabilityTier: 6, notes: 'AA Intelligence Index 59 at max. Matches the Claude-family tier.' },
  { model: 'claude-sonnet-5-5', capabilityTier: 4, notes: 'AA Intelligence Index 55 at max. Matches the Claude-family tier.' },
  { model: 'GPT-OSS 120B (Medium)', capabilityTier: 2, notes: 'OpenAI reports 52.6% SWE-bench Verified at medium.' }
].map(({ model, capabilityTier, notes, quotaBucket }) => ({
  model,
  capabilityTier,
  family: 'antigravity',
  notes: `${notes} Antigravity Google AI quota bucket: ${quotaBucket ?? (/^(claude-|GPT-OSS )/.test(model) ? 'Claude and GPT models' : 'Gemini Models')}.`
}))
const ANTIGRAVITY_PICKER_ENTRIES = ANTIGRAVITY_MODEL_ENTRIES.filter(entry => !ANTIGRAVITY_ORCHESTRATOR_PLANNERS.has(entry.model))
const LEGACY_ORCHESTRATOR_ROWS = ANTIGRAVITY_MODEL_ENTRIES.filter(entry => ANTIGRAVITY_ORCHESTRATOR_PLANNERS.has(entry.model))

// Models kept outside routine automatic routing because of cost or quota risk. Routing may still
// reach them for the hardest work or when a lead/operator pins them explicitly.
const EXCEPTIONAL_USE_MODELS = new Set<string>([
  'antigravity::gemini-4-neon',
  'antigravity::gemini-4-carbon',
  'antigravity::gemini-pro-orchestrator-neon',
  'antigravity::gemini-pro-orchestrator',
  'antigravity::orchestrator'
])

export const EXCEPTIONAL_USE_MIN_TASK_COMPLEXITY = 5

export function isExceptionalUseModel(family: string | null | undefined, model: string | null | undefined): boolean {
  if (!family || !model) return false
  const normalizedFamily = family.trim().toLowerCase()
  if (variantModel(normalizedFamily, model)?.exceptional) return true
  const id = normalizeCapabilityModelId(model)
  // Preserve the conservative Fable fence even for unrecognized Fable release qualifiers.
  if (normalizedFamily === 'claude' && /^claude-fable(?:-|$)/i.test(id)) return true
  const canonical = normalizedFamily === 'antigravity' ? canonicalizeAntigravityModel(id) : null
  return EXCEPTIONAL_USE_MODELS.has(`${normalizedFamily}::${(canonical ?? id).toLowerCase()}`)
}

const SEED_ENTRIES: Array<{
  family: string
  model: string
  capabilityTier: number
  notes: string
}> = [
  { family: 'claude', model: 'claude-fable-5', capabilityTier: 6, notes: EXCEPTIONAL_USE_FABLE_NOTES },
  { family: 'claude', model: 'claude-fable-5-1', capabilityTier: 6, notes: `Point release of claude-fable-5. ${EXCEPTIONAL_USE_FABLE_NOTES}` },
  { family: 'claude', model: 'claude-opus-5-5', capabilityTier: 6, notes: OPUS_5_5_NOTES },
  { family: 'claude', model: 'claude-opus-5-5[1m]', capabilityTier: 6, notes: `1M-context spelling of claude-opus-5-5. ${OPUS_5_5_NOTES}` },
  { family: 'claude', model: 'claude-opus-4-8', capabilityTier: 5, notes: 'Same capability class as claude-opus-4-7; extended thinking' },
  { family: 'claude', model: 'claude-opus-4-7', capabilityTier: 5, notes: 'Most capable; SWE-bench Pro 64.3%; extended thinking' },
  { family: 'claude', model: 'claude-sonnet-5-5', capabilityTier: 4, notes: 'New Sonnet generation; operator-selected tier 4 calibration' },
  { family: 'claude', model: 'claude-sonnet-4-6', capabilityTier: 3, notes: 'Balanced default for Claude Code' },
  { family: 'claude', model: 'claude-haiku-4-5', capabilityTier: 1, notes: 'Fastest; suited for subagents and lightweight tasks' },
  { family: 'claude', model: 'claude-haiku-5-5', capabilityTier: 3, notes: HAIKU_5_5_NOTES },
  { family: 'claude', model: 'claude-haiku-4-5-20251001', capabilityTier: 1, notes: 'Date-pinned alias for claude-haiku-4-5' },
  ...ANTIGRAVITY_PICKER_ENTRIES,
  { family: 'antigravity', model: 'Gemini 3.5 Flash (High)', capabilityTier: 5, notes: 'Terminal-heavy agent, tool orchestration, multi-step workflow' },
  { family: 'antigravity', model: 'Claude Opus 4.8 (Thinking)', capabilityTier: 5, notes: 'Same capability class as Claude Opus 4.7 Thinking; heavy coding, review, complex implementation' },
  { family: 'antigravity', model: 'Claude Opus 4.7 (Thinking)', capabilityTier: 5, notes: 'Heavy coding, review, complex implementation' },
  { family: 'antigravity', model: 'Claude Opus 4.6 (Thinking)', capabilityTier: 5, notes: 'Heavy coding, review, complex implementation' },
  { family: 'antigravity', model: 'Gemini 3.5 Flash (Medium)', capabilityTier: 4, notes: 'Strong default for agentic terminal/tool work' },
  { family: 'antigravity', model: 'Claude Sonnet 4.6 (Thinking)', capabilityTier: 4, notes: 'Strong daily dev agent, review, implementation' },
  { family: 'antigravity', model: 'Gemini 3.1 Pro (High)', capabilityTier: 4, notes: 'Strong agentic/tool model for complex workflows' },
  { family: 'antigravity', model: 'Gemini 3.1 Pro (Low)', capabilityTier: 3, notes: 'Cheaper/lighter agentic tasks' },
  { family: 'antigravity', model: 'Gemini 3.5 Flash (Low)', capabilityTier: 3, notes: 'Fast terminal/tool subagent; not critical decisions' },
  { family: 'antigravity', model: 'Gemini 2.5 Flash', capabilityTier: 2, notes: 'Older light Flash model reported by live Antigravity panes; docs and mechanical tasks, not review or QA of complex work' },
  { family: 'codex', model: 'gpt-5.5', capabilityTier: 5, notes: 'Previous-generation frontier model; no longer the Codex CLI default (gpt-6-astra)' },
  { family: 'codex', model: 'gpt-6-astra', capabilityTier: 6, notes: EXCEPTIONAL_USE_ASTRA_NOTES },
  { family: 'codex', model: 'gpt-6.1-sol', capabilityTier: 6, notes: 'Provisional GPT-6.1 Sol top lane; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-5.6-sol', capabilityTier: 6, notes: 'Provisional Codex 5.6 top lane, comparable to Fable-class work; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-5.6-terra', capabilityTier: 5, notes: 'Provisional Codex 5.6 strong lane for heavy implementation/review; benchmark evidence pending' },
  ...CODEX_PICKER_ENTRIES,
  { family: 'codex', model: 'gpt-5.3-codex', capabilityTier: 4, notes: 'Coding-optimized model' },
  { family: 'codex', model: 'gpt-5.3-codex-spark', capabilityTier: 1, notes: 'Low-cost constrained Codex lane; suited for docs, audits, link checks, mechanical role plumbing, simple tests, and bounded static artifacts; avoid lead, critical review, QA gatekeeping, architecture decisions, and high-risk UI implementation' },
  { family: 'codex', model: 'gpt-5.4', capabilityTier: 4, notes: 'Strong everyday coding; general purpose' },
  { family: 'codex', model: 'gpt-5.2', capabilityTier: 2, notes: 'Professional work; long-running agents' },
  { family: 'codex', model: 'gpt-5.4-mini', capabilityTier: 2, notes: 'Fast; cost-efficient; subagents' },
  { family: 'opencode', model: 'opencode-go/glm-5.3', capabilityTier: 5, notes: 'Provisional OpenCode calibration: GLM-5.3 Max; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/deepseek-v4-pro', capabilityTier: 4, notes: 'Provisional OpenCode calibration: DeepSeek V4 Pro 0813 Max; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/qwen3.8-max', capabilityTier: 4, notes: 'Provisional OpenCode calibration: Qwen 3.8 27B xhigh; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/minimax-m3', capabilityTier: 4, notes: 'Provisional OpenCode calibration: MiniMax M3; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/kimi-k2.7-code', capabilityTier: 3, notes: 'Provisional OpenCode calibration: Kimi K2.7 Code; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/mimo-v2.5', capabilityTier: 3, notes: 'Provisional OpenCode calibration: MiMo V2.5; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/glm-5.3-flash', capabilityTier: 3, notes: 'Provisional OpenCode calibration: GLM-5.3 Flash; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/hy3', capabilityTier: 3, notes: 'Provisional OpenCode calibration: HY3; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/deepseek-v4-flash', capabilityTier: 3, notes: 'Provisional OpenCode calibration: DeepSeek V4 Flash; benchmark evidence pending' },
  { family: 'opencode', model: 'ollama/qwen3-coder:32b', capabilityTier: 3, notes: 'Provisional local OpenCode smoke lane via Ollama; prefer 30B/32B-class Qwen3-Coder when hardware permits; benchmark evidence pending' },
  { family: 'opencode', model: 'ollama/qwen3-coder:30b-a3b', capabilityTier: 3, notes: 'Provisional local OpenCode smoke lane via Ollama; recommended first local open coding model; benchmark evidence pending' },
  { family: 'opencode', model: 'ollama/qwen3-coder:14b', capabilityTier: 2, notes: 'Provisional smaller Qwen3-Coder smoke fallback for constrained hardware; avoid critical review/QA until benchmark evidence exists' },
]

const PROVIDER_PREFIXES = ['anthropic/', 'openai/']

// Keep exact spellings available to operators while also recognizing provider and release aliases.
export function normalizeCapabilityModelId(model: string): string {
  let id = model.trim()
  const prefix = PROVIDER_PREFIXES.find((entry) => id.toLowerCase().startsWith(entry))
  if (prefix) id = id.slice(prefix.length)
  return id.replace(/\s*\[\d+(?:k|m)\]$/i, '').replace(/-\d{8}$/, '')
}

const CODEX_VARIANT_TIERS = { sol: 6, astra: 6, terra: 5, luna: 4 } as const
const CLAUDE_VARIANT_TIERS = { fable: 6, opus: 6, sonnet: 4, haiku: 3 } as const
const EFFORT_SUFFIX = '(?:low|medium|high|xhigh|max|ultra|ultracode|thinking|auto)'
const VARIANT_SUFFIXES = new RegExp(
  String.raw`(?:\s*(?:\[\d+(?:k|m)\]|\[${EFFORT_SUFFIX}\]|\(${EFFORT_SUFFIX}\))|(?:\s+|[-/:]\s*)${EFFORT_SUFFIX})+$`, 'i'
)

function variantModel(family: string, model: string): { id: string; tier: CapabilityTier; exceptional: boolean } | undefined {
  const id = normalizeCapabilityModelId(normalizeCapabilityModelId(model).replace(VARIANT_SUFFIXES, '')).toLowerCase()
  if (family === 'codex') {
    const match = /^(gpt-\d+(?:\.\d+)*)(?:-|\s+)(sol|astra|terra|luna)$/.exec(id)
    if (!match) return undefined
    const variant = match[2] as keyof typeof CODEX_VARIANT_TIERS
    return { id: `${match[1]}-${variant}`, tier: CODEX_VARIANT_TIERS[variant], exceptional: variant === 'astra' }
  }
  if (family !== 'claude' && family !== 'antigravity') return undefined
  if (family === 'antigravity' && !/^claude[-\s]/.test(id)) return undefined
  const match = /^claude-(fable|opus|sonnet|haiku)-(\d+(?:[.-]\d+)*)$/.exec(id)
    ?? /^(?:claude\s+)?(fable|opus|sonnet|haiku)(?:\s+(\d+(?:\.\d+)*))?$/.exec(id)
  if (!match) return undefined
  const variant = match[1] as keyof typeof CLAUDE_VARIANT_TIERS
  const version = match[2]?.replaceAll('.', '-')
  return { id: version ? `claude-${variant}-${version}` : id, tier: CLAUDE_VARIANT_TIERS[variant], exceptional: variant === 'fable' }
}

export function variantCapabilityTier(family: string, model: string): CapabilityTier | undefined {
  return variantModel(family, model)?.tier
}

// An active exact row takes precedence. Named Antigravity orchestrators share the planner row
// unless the operator has configured an active model-specific override.
export function capabilityLookupModels(family: string, model: string): string[] {
  const antigravity = family === 'antigravity' ? canonicalizeAntigravityModel(model) : null
  const planner = antigravity ? ANTIGRAVITY_ORCHESTRATOR_PLANNERS.get(antigravity) : undefined
  return [...new Set([model, antigravity, planner, variantModel(family, model)?.id, normalizeCapabilityModelId(model)]
    .filter((candidate): candidate is string => Boolean(candidate)))]
}

type CapabilityTierRow = Pick<AgentCapabilityRow, 'capabilityTier' | 'manualOverride' | 'tierEdited'> &
  Partial<Pick<AgentCapabilityRow, 'notes'>>

export function effectiveCapabilityRowTier(family: string, model: string, row: CapabilityTierRow): number {
  const variantTier = variantCapabilityTier(family, model)
  if (variantTier === undefined || row.manualOverride === 1 || row.manualOverride === undefined || row.tierEdited) {
    return row.capabilityTier
  }
  const stock = STOCK_CAPABILITY_ROWS.get(`${family}::${model}`)
  // Older rows carry no override flag. Preserve edited or custom rows. Unedited rows matching
  // the shipped calibration use the variant default.
  if (stock && stock.capabilityTier === row.capabilityTier && stock.notes === row.notes) {
    return variantTier
  }
  return row.capabilityTier
}

const CAPABILITY_TIER_FIELDS = 'capability_tier AS "capabilityTier", manual_override AS "manualOverride", notes, updated_at <> added_at AS "tierEdited"'

export function resolveCapabilityTier(family: string, model: string | null | undefined, db: Database.Database): number {
  if (!model) return FALLBACK_CAPABILITY_TIER
  const lookup = db.prepare(
    `SELECT ${CAPABILITY_TIER_FIELDS} FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  )
  for (const lookupModel of capabilityLookupModels(family, model)) {
    const row = lookup.get(family, lookupModel) as CapabilityTierRow | undefined
    if (row) return effectiveCapabilityRowTier(family, lookupModel, row)
  }
  return variantCapabilityTier(family, model) ?? FALLBACK_CAPABILITY_TIER
}

export async function resolveCapabilityTierAsync(family: string, model: string | null | undefined, pool: pg.Pool): Promise<number> {
  if (!model) return FALLBACK_CAPABILITY_TIER
  for (const lookupModel of capabilityLookupModels(family, model)) {
    const result = await pool.query<CapabilityTierRow>(
      `SELECT ${CAPABILITY_TIER_FIELDS} FROM agent_capabilities WHERE family = $1 AND model = $2 AND status = 'active' LIMIT 1`,
      [family, lookupModel]
    )
    if (result.rows[0]) return effectiveCapabilityRowTier(family, lookupModel, result.rows[0])
  }
  return variantCapabilityTier(family, model) ?? FALLBACK_CAPABILITY_TIER
}

const INSERT_CAPABILITY_IF_MISSING_SQLITE = `
  INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
  VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
  ON CONFLICT (family, model) DO NOTHING
`

const INSERT_CAPABILITY_IF_MISSING_POSTGRES = `
  INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
  VALUES ($1, $2, $3, $4, 'active', $5, $6, $7)
  ON CONFLICT (family, model) DO NOTHING
`

export function seedCapabilityMatrix(db: Database.Database): void {
  const count = (db.prepare('SELECT COUNT(*) as n FROM agent_capabilities').get() as { n: number }).n
  if (count > 0) return
  const now = new Date().toISOString()
  const stmt = db.prepare(INSERT_CAPABILITY_IF_MISSING_SQLITE)
  for (const entry of SEED_ENTRIES) {
    stmt.run(randomUUID(), entry.family, entry.model, entry.capabilityTier, entry.notes, now, now)
  }
}

export async function seedCapabilityMatrixAsync(pool: pg.Pool): Promise<void> {
  const result = await pool.query<{ n: string }>('SELECT COUNT(*) as n FROM agent_capabilities')
  if (parseInt(result.rows[0].n, 10) > 0) return
  const now = new Date().toISOString()
  for (const entry of SEED_ENTRIES) {
    await pool.query(
      INSERT_CAPABILITY_IF_MISSING_POSTGRES,
      [randomUUID(), entry.family, entry.model, entry.capabilityTier, entry.notes, now, now]
    )
  }
}

// Frontier models that must exist even after the initial seed. seedCapabilityMatrix
// only runs on an empty table, so a newly-shipped top-tier model would otherwise
// never appear on an already-seeded runtime and would fall back to tier 3. These
// are backfilled insert-if-missing on every startup: they add a missing frontier
// model without overwriting an operator's later manual tier changes.
const FRONTIER_BACKFILL_ENTRIES: Array<{ family: string; model: string; capabilityTier: number; notes: string }> = [
  { family: 'claude', model: 'claude-haiku-5-5', capabilityTier: 3, notes: HAIKU_5_5_NOTES },
  ...ANTIGRAVITY_PICKER_ENTRIES,
  { family: 'claude', model: 'claude-fable-5', capabilityTier: 6, notes: EXCEPTIONAL_USE_FABLE_NOTES },
  { family: 'claude', model: 'claude-fable-5-1', capabilityTier: 6, notes: `Point release of claude-fable-5. ${EXCEPTIONAL_USE_FABLE_NOTES}` },
  { family: 'claude', model: 'claude-opus-5-5', capabilityTier: 6, notes: OPUS_5_5_NOTES },
  { family: 'claude', model: 'claude-opus-5-5[1m]', capabilityTier: 6, notes: `1M-context spelling of claude-opus-5-5. ${OPUS_5_5_NOTES}` },
  { family: 'claude', model: 'claude-sonnet-5-5', capabilityTier: 4, notes: 'New Sonnet generation; operator-selected tier 4 calibration' },
  { family: 'codex', model: 'gpt-6-astra', capabilityTier: 6, notes: EXCEPTIONAL_USE_ASTRA_NOTES },
  { family: 'antigravity', model: 'Gemini 2.5 Flash', capabilityTier: 2, notes: 'Older light Flash model reported by live Antigravity panes; docs and mechanical tasks, not review or QA of complex work' },
  { family: 'codex', model: 'gpt-6.1-sol', capabilityTier: 6, notes: 'Provisional GPT-6.1 Sol top lane; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-5.6-sol', capabilityTier: 6, notes: 'Provisional Codex 5.6 top lane, comparable to Fable-class work; benchmark evidence pending' },
  { family: 'codex', model: 'gpt-5.6-terra', capabilityTier: 5, notes: 'Provisional Codex 5.6 strong lane for heavy implementation/review; benchmark evidence pending' },
  ...CODEX_PICKER_ENTRIES,
  { family: 'opencode', model: 'opencode-go/glm-5.3', capabilityTier: 5, notes: 'Provisional OpenCode calibration: GLM-5.3 Max; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/deepseek-v4-pro', capabilityTier: 4, notes: 'Provisional OpenCode calibration: DeepSeek V4 Pro 0813 Max; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/qwen3.8-max', capabilityTier: 4, notes: 'Provisional OpenCode calibration: Qwen 3.8 27B xhigh; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/minimax-m3', capabilityTier: 4, notes: 'Provisional OpenCode calibration: MiniMax M3; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/kimi-k2.7-code', capabilityTier: 3, notes: 'Provisional OpenCode calibration: Kimi K2.7 Code; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/mimo-v2.5', capabilityTier: 3, notes: 'Provisional OpenCode calibration: MiMo V2.5; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/glm-5.3-flash', capabilityTier: 3, notes: 'Provisional OpenCode calibration: GLM-5.3 Flash; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/hy3', capabilityTier: 3, notes: 'Provisional OpenCode calibration: HY3; benchmark evidence pending' },
  { family: 'opencode', model: 'opencode-go/deepseek-v4-flash', capabilityTier: 3, notes: 'Provisional OpenCode calibration: DeepSeek V4 Flash; benchmark evidence pending' }
]

const STOCK_CAPABILITY_ROWS = new Map(
  [...SEED_ENTRIES, ...FRONTIER_BACKFILL_ENTRIES].map(entry => [`${entry.family}::${entry.model}`, entry])
)

// The credential-scoped SQL read projects only its existing four policy fields. Match legacy
// stock notes in the database, so operator notes do not cross that read boundary.
const stockVariantTierOverrides = [...STOCK_CAPABILITY_ROWS.values()].flatMap(entry => {
  const variantTier = variantCapabilityTier(entry.family, entry.model)
  return variantTier !== undefined && variantTier !== entry.capabilityTier ? [{ ...entry, variantTier }] : []
})

export const POSTGRES_CAPABILITY_POLICY_QUERY = `
  SELECT a.family, a.model, CASE
    WHEN a.manual_override IS DISTINCT FROM 1 AND a.updated_at = a.added_at
    THEN COALESCE((
      SELECT stock."variantTier"
      FROM jsonb_to_recordset($1::jsonb) AS stock(family text, model text, "capabilityTier" int, notes text, "variantTier" int)
      WHERE stock.family = a.family AND stock.model = a.model
        AND stock."capabilityTier" = a.capability_tier AND stock.notes = a.notes
    ), a.capability_tier)
    ELSE a.capability_tier
    END AS "capabilityTier", a.status
  FROM agent_capabilities a ORDER BY a.family, a.capability_tier DESC, a.model LIMIT 257
`

export const POSTGRES_CAPABILITY_POLICY_ARGS = [JSON.stringify(stockVariantTierOverrides)]

const LEGACY_MODEL_ALIASES: Array<{ family: string; legacyModel: string; currentModel: string }> = [
  { family: 'codex', legacyModel: 'gpt-5.6-lun', currentModel: 'gpt-5.6-luna' }
]

function retireLegacyModel(db: Database.Database, family: string, model: string, now: string): void {
  db.prepare(`
    UPDATE agent_capabilities
    SET status = 'retired', retired_at = ?, updated_at = ?
    WHERE family = ? AND model = ? AND status = 'active'
  `).run(now, now, family, model)
}

async function retireLegacyModelAsync(pool: pg.Pool, family: string, model: string, now: string): Promise<void> {
  await pool.query(
    `UPDATE agent_capabilities
     SET status = 'retired', retired_at = $1, updated_at = $2
     WHERE family = $3 AND model = $4 AND status = 'active'`,
    [now, now, family, model]
  )
}

export function backfillCapabilityMatrix(db: Database.Database): void {
  const now = new Date().toISOString()
  const insert = db.prepare(INSERT_CAPABILITY_IF_MISSING_SQLITE)
  for (const entry of FRONTIER_BACKFILL_ENTRIES) {
    const legacy = LEGACY_MODEL_ALIASES.find((alias) => alias.family === entry.family && alias.currentModel === entry.model)
    const existing = db.prepare(
      `SELECT id FROM agent_capabilities WHERE family = ? AND model = ?`
    ).get(entry.family, entry.model)
    if (!existing) {
      const legacyRow = legacy && db.prepare(
        `SELECT capability_tier as capabilityTier, notes FROM agent_capabilities
         WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
      ).get(legacy.family, legacy.legacyModel) as { capabilityTier: number; notes: string | null } | undefined
      insert.run(randomUUID(), entry.family, entry.model, legacyRow?.capabilityTier ?? entry.capabilityTier,
        legacyRow?.notes ?? entry.notes, now, now)
    }

    if (legacy) retireLegacyModel(db, legacy.family, legacy.legacyModel, now)
  }
  // Retire the generated duplicates after filling the planner rows. Keep operator decisions intact.
  const retireStockOrchestrator = db.prepare(`
    UPDATE agent_capabilities SET status = 'retired', retired_at = ?, updated_at = ?
    WHERE family = ? AND model = ? AND capability_tier = ? AND notes = ?
      AND status = 'active' AND COALESCE(manual_override, 0) = 0 AND added_at = updated_at
  `)
  for (const row of LEGACY_ORCHESTRATOR_ROWS) {
    retireStockOrchestrator.run(now, now, row.family, row.model, row.capabilityTier, row.notes)
  }
  // Refresh the generated note without setting the tier-edited timestamp signal.
  db.prepare(`
    UPDATE agent_capabilities SET notes = ?
    WHERE family = 'antigravity' AND model = 'gemini-4-carbon' AND capability_tier = 6
      AND notes = ? AND status = 'active' AND COALESCE(manual_override, 0) = 0 AND added_at = updated_at
  `).run(GEMINI_4_CARBON_NOTES + ' ' + ANTIGRAVITY_GEMINI_QUOTA_NOTE, LEGACY_GEMINI_4_CARBON_NOTE)
}

export async function backfillCapabilityMatrixAsync(pool: pg.Pool): Promise<void> {
  const now = new Date().toISOString()
  for (const entry of FRONTIER_BACKFILL_ENTRIES) {
    const legacy = LEGACY_MODEL_ALIASES.find((alias) => alias.family === entry.family && alias.currentModel === entry.model)
    const existing = await pool.query<{ id: string }>(
      `SELECT id FROM agent_capabilities WHERE family = $1 AND model = $2`,
      [entry.family, entry.model]
    )
    if (!existing.rows[0]) {
      const legacyResult = legacy && await pool.query<{ capabilityTier: number; notes: string | null }>(
        `SELECT capability_tier as "capabilityTier", notes FROM agent_capabilities
         WHERE family = $1 AND model = $2 AND status = 'active' LIMIT 1`,
        [legacy.family, legacy.legacyModel]
      )
      const legacyRow = legacyResult?.rows[0]
      await pool.query(INSERT_CAPABILITY_IF_MISSING_POSTGRES,
        [randomUUID(), entry.family, entry.model, legacyRow?.capabilityTier ?? entry.capabilityTier,
          legacyRow?.notes ?? entry.notes, now, now])
    }

    if (legacy) await retireLegacyModelAsync(pool, legacy.family, legacy.legacyModel, now)
  }
  for (const row of LEGACY_ORCHESTRATOR_ROWS) {
    await pool.query(`
      UPDATE agent_capabilities SET status = 'retired', retired_at = $1, updated_at = $1
      WHERE family = $2 AND model = $3 AND capability_tier = $4 AND notes = $5
        AND status = 'active' AND COALESCE(manual_override, 0) = 0 AND added_at = updated_at
    `, [now, row.family, row.model, row.capabilityTier, row.notes])
  }
  await pool.query(`
    UPDATE agent_capabilities SET notes = $1
    WHERE family = 'antigravity' AND model = 'gemini-4-carbon' AND capability_tier = 6
      AND notes = $2 AND status = 'active' AND COALESCE(manual_override, 0) = 0 AND added_at = updated_at
  `, [GEMINI_4_CARBON_NOTES + ' ' + ANTIGRAVITY_GEMINI_QUOTA_NOTE, LEGACY_GEMINI_4_CARBON_NOTE])
}

export function listCapabilities(db: Database.Database): AgentCapabilityRow[] {
  return (db.prepare(
    `SELECT id, family, model, capability_tier as capabilityTier, status, notes, added_at as addedAt, retired_at as retiredAt, updated_at as updatedAt,
       manual_override as manualOverride, updated_at <> added_at as tierEdited
     FROM agent_capabilities ORDER BY family, capability_tier DESC, model`
  ).all() as AgentCapabilityRow[])
}

export async function listCapabilitiesAsync(pool: pg.Pool): Promise<AgentCapabilityRow[]> {
  const result = await pool.query<AgentCapabilityRow>(
    `SELECT id, family, model, capability_tier as "capabilityTier", status, notes,
       added_at as "addedAt", retired_at as "retiredAt", updated_at as "updatedAt",
       manual_override as "manualOverride", updated_at <> added_at as "tierEdited"
     FROM agent_capabilities ORDER BY family, capability_tier DESC, model`
  )
  return result.rows
}

export function upsertCapability(db: Database.Database, entry: {
  id?: string
  family: string
  model: string
  capabilityTier: number
  notes?: string
  status?: 'active' | 'retired'
}): AgentCapabilityRow {
  const now = new Date().toISOString()
  const existing = db.prepare(
    `SELECT id FROM agent_capabilities WHERE family = ? AND model = ?`
  ).get(entry.family, entry.model) as { id: string } | undefined

  if (existing) {
    db.prepare(`
      UPDATE agent_capabilities
      SET capability_tier = ?, notes = ?, status = ?, retired_at = ?, updated_at = ?, manual_override = 1
      WHERE id = ?
    `).run(
      entry.capabilityTier,
      entry.notes ?? null,
      entry.status ?? 'active',
      entry.status === 'retired' ? now : null,
      now,
      existing.id
    )
    return db.prepare(
      `SELECT id, family, model, capability_tier as capabilityTier, status, notes, added_at as addedAt, retired_at as retiredAt, updated_at as updatedAt,
         manual_override as manualOverride, updated_at <> added_at as tierEdited
       FROM agent_capabilities WHERE id = ?`
    ).get(existing.id) as AgentCapabilityRow
  }

  const id = entry.id ?? randomUUID()
  db.prepare(`
    INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, manual_override)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, entry.family, entry.model, entry.capabilityTier, entry.status ?? 'active', entry.notes ?? null, now, now)
  return db.prepare(
    `SELECT id, family, model, capability_tier as capabilityTier, status, notes, added_at as addedAt, retired_at as retiredAt, updated_at as updatedAt,
       manual_override as manualOverride, updated_at <> added_at as tierEdited
     FROM agent_capabilities WHERE id = ?`
  ).get(id) as AgentCapabilityRow
}

export async function upsertCapabilityAsync(pool: pg.Pool, entry: {
  id?: string
  family: string
  model: string
  capabilityTier: number
  notes?: string
  status?: 'active' | 'retired'
}): Promise<AgentCapabilityRow> {
  const now = new Date().toISOString()
  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM agent_capabilities WHERE family = $1 AND model = $2`,
    [entry.family, entry.model]
  )

  if (existing.rows[0]) {
    const id = existing.rows[0].id
    await pool.query(
      `UPDATE agent_capabilities
       SET capability_tier = $1, notes = $2, status = $3, retired_at = $4, updated_at = $5, manual_override = 1
       WHERE id = $6`,
      [entry.capabilityTier, entry.notes ?? null, entry.status ?? 'active',
       entry.status === 'retired' ? now : null, now, id]
    )
    const result = await pool.query<AgentCapabilityRow>(
      `SELECT id, family, model, capability_tier as "capabilityTier", status, notes,
         added_at as "addedAt", retired_at as "retiredAt", updated_at as "updatedAt",
         manual_override as "manualOverride", updated_at <> added_at as "tierEdited"
       FROM agent_capabilities WHERE id = $1`,
      [id]
    )
    return result.rows[0]
  }

  const id = entry.id ?? randomUUID()
  await pool.query(
    `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, manual_override)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
    [id, entry.family, entry.model, entry.capabilityTier, entry.status ?? 'active', entry.notes ?? null, now, now]
  )
  const result = await pool.query<AgentCapabilityRow>(
    `SELECT id, family, model, capability_tier as "capabilityTier", status, notes,
       added_at as "addedAt", retired_at as "retiredAt", updated_at as "updatedAt",
       manual_override as "manualOverride", updated_at <> added_at as "tierEdited"
     FROM agent_capabilities WHERE id = $1`,
    [id]
  )
  return result.rows[0]
}
