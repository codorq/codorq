// Pure formatting + state-derivation helpers for the WezTerm tab-title sync helper.
// Kept side-effect-free so unit tests can exercise the logic without spawning processes.

/**
 * @typedef {Object} TabTitleTaskRef
 * @property {string} [id]
 * @property {string} [title]
 * @property {string} [status]
 */

/**
 * @typedef {Object} MyWorkShape
 * @property {boolean} [ok]
 * @property {TabTitleTaskRef[]} [myInProgress]
 * @property {TabTitleTaskRef[]} [assignedToMe]
 * @property {Array<{ topic?: string }>} [channelAttention]
 */

/**
 * @typedef {Object} StateInfo
 * @property {string} state
 * @property {string | null} taskShortId
 * @property {string | null} taskTitle
 */

export const TAB_TITLE_MAX_LENGTH = 80
export const PANE_TITLE_MAX_LENGTH = 60

const SEPARATOR = ' · '
const ELLIPSIS = '…'

export const FAMILY_ABBREV = Object.freeze({
  claude: 'cl',
  codex: 'cx',
  antigravity: 'ag',
  human: 'hm',
  system: 'sy'
})

export const MODEL_ABBREV = Object.freeze({
  'claude-opus-4-8': 'o48',
  'claude-opus-4-7': 'o47',
  'claude-opus-4-6': 'o46',
  'claude-opus-4.8-thinking': 'o48-T',
  'claude-opus-4.7-thinking': 'o47-T',
  'claude-opus-4.6-thinking': 'o46-T',
  'claude-sonnet-4-6': 's46',
  'claude-sonnet-4-5': 's45',
  'claude-sonnet-4.6-thinking': 's46-T',
  'claude-sonnet-4.5-thinking': 's45-T',
  'claude-haiku-4-5': 'h45',
  'claude-haiku-4-6': 'h46',
  'opus-4.8': 'o48',
  'opus-4.7': 'o47',
  'opus-4.6': 'o46',
  'sonnet-4.6': 's46',
  'sonnet-4.5': 's45',
  'haiku-4.5': 'h45',
  'haiku-4.6': 'h46',
  'gpt-5': 'gpt5',
  'gpt-5.1': 'gpt5',
  'gpt-5.3': 'gpt-5.3',
  'gpt-5.3-codex': 'codex',
  'gpt-5.3-codex-spark': 'spark',
  'gpt-5.4': 'gpt-5.4',
  'gpt-5.5': 'gpt-5.5',
  'Gemini 3.5 Flash (High)': 'g3.5f-H',
  'Claude Opus 4.8 (Thinking)': 'o48-T',
  'Claude Opus 4.7 (Thinking)': 'o47-T',
  'Claude Opus 4.6 (Thinking)': 'o46-T',
  'Gemini 3.5 Flash (Medium)': 'g3.5f-M',
  'Claude Sonnet 4.6 (Thinking)': 's46-T',
  'Gemini 3.1 Pro (High)': 'g3.1p-H',
  'Gemini 3.1 Pro (Low)': 'g3.1p-L',
  'Gemini 3.5 Flash (Low)': 'g3.5f-L',
  'GPT-OSS 120B (Medium)': 'gptoss'
})

export const ROLE_LETTER = Object.freeze({
  lead: 'L',
  dev: 'D',
  maintenance_dev: 'D',
  docs_dev: 'D',
  backend_dev: 'D',
  frontend_dev: 'D',
  reviewer: 'R',
  'reviewer-qa': 'R',
  qa: 'Q'
})

const ROLE_ORDER = ['L', 'D', 'R', 'Q']
const UNKNOWN_TOKEN = '?'

/**
 * Compose the compact display name `<fam>-<model>-<ROLES>-<N>`.
 *
 * - envHint (CODORQ_AGENT_DISPLAY_NAME) overrides the composed form verbatim.
 * - Unknown family/model map to `?` rather than dropping the segment.
 * - Roles concatenated in [L, D, R, Q] order, deduped; unknown role → trailing `?`; empty → `?`.
 * - Trailing `-N` is the integer tail of `agentId` (split by `-`); omitted if not integer.
 *
 * @param {{
 *   envHint?: string | null,
 *   agentId?: string | null,
 *   family?: string | null,
 *   model?: string | null,
 *   roles?: string[] | null
 * }} [params]
 * @returns {string}
 */
export function deriveDisplayName({ envHint, agentId, family, model, roles } = {}) {
  if (typeof envHint === 'string' && envHint.trim()) return envHint.trim()

  const famKey = typeof family === 'string' ? family.trim() : ''
  const famAbbrev = famKey ? FAMILY_ABBREV[famKey] || UNKNOWN_TOKEN : UNKNOWN_TOKEN

  const modelKey = typeof model === 'string' ? model.trim() : ''
  const modelAbbrev = modelKey ? MODEL_ABBREV[modelKey] || UNKNOWN_TOKEN : UNKNOWN_TOKEN

  const rolesSegment = composeRolesSegment(roles)

  let suffix = ''
  if (typeof agentId === 'string' && agentId.trim()) {
    const tail = agentId.trim().split('-').pop()
    if (tail && /^\d+$/.test(tail)) suffix = `-${tail}`
  }

  return `${famAbbrev}-${modelAbbrev}-${rolesSegment}${suffix}`
}

function composeRolesSegment(roles) {
  if (!Array.isArray(roles) || roles.length === 0) return UNKNOWN_TOKEN
  const known = new Set()
  let hasUnknown = false
  for (const r of roles) {
    if (typeof r !== 'string' || !r.trim()) continue
    const letter = ROLE_LETTER[r.trim()]
    if (letter) known.add(letter)
    else hasUnknown = true
  }
  let out = ROLE_ORDER.filter((l) => known.has(l)).join('')
  if (hasUnknown) out += UNKNOWN_TOKEN
  return out || UNKNOWN_TOKEN
}

/**
 * @param {{ topic?: string } | null | undefined} channel
 * @param {string | null | undefined} agentId
 * @returns {boolean}
 */
export function isChannelAddressedToAgent(channel, agentId) {
  if (!channel || !agentId) return false
  const topic = typeof channel.topic === 'string' ? channel.topic : ''
  return topic.includes(`/agent/${agentId}`)
}

/**
 * @param {MyWorkShape | null | undefined} myWork
 * @param {{ agentId?: string | null, roles?: string[] }} [opts]
 * @returns {StateInfo}
 */
export function deriveAgentState(myWork, { agentId, roles = [] } = {}) {
  const empty = { state: 'idle', taskShortId: null, taskTitle: null }
  if (!myWork || typeof myWork !== 'object') return empty

  const isLead = Array.isArray(roles) && roles.includes('lead')

  const inProgress = Array.isArray(myWork.myInProgress) ? myWork.myInProgress : []
  if (inProgress.length > 0) {
    const task = pickActiveTask(inProgress)
    const status = String(task?.status || '')
    let label = 'working'
    if (isLead && status === 'review_in_progress') label = 'lead/review'
    else if (isLead && status === 'qa_in_progress') label = 'lead/qa'
    return {
      state: label,
      taskShortId: shortId(task?.id),
      taskTitle: typeof task?.title === 'string' ? task.title : null
    }
  }

  const assigned = Array.isArray(myWork.assignedToMe) ? myWork.assignedToMe : []
  const assignedReady = assigned.find((t) => t && t.status === 'ready')
  if (assignedReady) {
    return {
      state: 'assigned',
      taskShortId: shortId(assignedReady.id),
      taskTitle: typeof assignedReady.title === 'string' ? assignedReady.title : null
    }
  }

  const channels = Array.isArray(myWork.channelAttention) ? myWork.channelAttention : []
  const addressed = channels.find((ch) => isChannelAddressedToAgent(ch, agentId))
  if (addressed) {
    return { state: 'waiting', taskShortId: null, taskTitle: null }
  }

  return empty
}

/**
 * @param {{
 *   workspace?: string | null,
 *   displayName?: string | null,
 *   state?: string | null,
 *   taskShortId?: string | null,
 *   taskTitle?: string | null,
 *   maxLen?: number
 * }} [params]
 * @returns {string}
 */
export function formatTabTitle({
  workspace,
  displayName,
  state,
  taskShortId = null,
  taskTitle = null,
  maxLen = TAB_TITLE_MAX_LENGTH
} = {}) {
  const ws = String(workspace || 'workspace').trim() || 'workspace'
  const dn = String(displayName || 'agent').trim() || 'agent'
  const stateBracket = `[${state || 'idle'}]`

  const taskSuffix = taskShortId && taskTitle
    ? ` ${taskShortId} ${taskTitle}`
    : taskShortId
      ? ` ${taskShortId}`
      : ''

  let composed = `${ws}${SEPARATOR}${dn}${SEPARATOR}${stateBracket}${taskSuffix}`
  if (composed.length <= maxLen) return composed

  if (taskShortId && taskTitle) {
    const fixed = `${ws}${SEPARATOR}${dn}${SEPARATOR}${stateBracket} ${taskShortId} `
    const remaining = maxLen - fixed.length - ELLIPSIS.length
    if (remaining >= 1) {
      const truncated = taskTitle.slice(0, remaining) + ELLIPSIS
      composed = `${fixed}${truncated}`
      if (composed.length <= maxLen) return composed
    }
    composed = `${ws}${SEPARATOR}${dn}${SEPARATOR}${stateBracket} ${taskShortId}`
    if (composed.length <= maxLen) return composed
  }

  const tail = `${SEPARATOR}${stateBracket}${taskShortId ? ` ${taskShortId}` : ''}`
  const head = `${ws}${SEPARATOR}`
  const dnBudget = maxLen - head.length - tail.length - ELLIPSIS.length
  if (dnBudget >= 1) {
    composed = `${head}${dn.slice(0, dnBudget)}${ELLIPSIS}${tail}`
    if (composed.length <= maxLen) return composed
  }

  return composed.slice(0, Math.max(1, maxLen - ELLIPSIS.length)) + ELLIPSIS
}

/**
 * Compose the neutral WezTerm tab title used when Codorq is running inside
 * tmux. All tmux panes share one outer WezTerm tab, so the title must NOT
 * carry per-agent identity — every pane writes the same workspace-level
 * value, which clears any stale per-agent label from before tmux attached.
 *
 * @param {{ workspace?: string | null, maxLen?: number }} [params]
 * @returns {string}
 */
export function formatWorkspaceTabTitle({
  workspace,
  maxLen = TAB_TITLE_MAX_LENGTH
} = {}) {
  const ws = String(workspace || 'workspace').trim() || 'workspace'
  const suffix = `${SEPARATOR}[tmux]`
  const composed = `${ws}${suffix}`
  if (composed.length <= maxLen) return composed
  // Keep the marker: the native window formatter recognizes workspace tabs by it.
  const workspaceBudget = Math.max(1, maxLen - suffix.length - ELLIPSIS.length)
  return ws.slice(0, workspaceBudget) + ELLIPSIS + suffix
}

/**
 * Compose a short tmux pane-border title. Do not include the stable tmux pane
 * id here: Codorq's tmux pane border format renders `#{pane_id}` separately,
 * and duplicating it inside `#{pane_title}` makes live panes appear stale or
 * ambiguous.
 *
 * @param {{
 *   paneId?: string | null,
 *   displayName?: string | null,
 *   role?: string | null,
 *   roles?: string[] | null,
 *   model?: string | null,
 *   effortLevel?: string | null,
 *   state?: string | null,
 *   taskTitle?: string | null,
 *   maxLen?: number
 * }} [params]
 * @returns {string}
 */
export function formatPaneTitle({
  displayName,
  role,
  roles,
  model,
  effortLevel,
  state,
  taskTitle,
  maxLen = PANE_TITLE_MAX_LENGTH
} = {}) {
  const label = String(displayName || 'agent').trim() || 'agent'
  const roleHint = normalizePaneRoleHint(role, roles)
  const modelHint = normalizeModelHint(model, effortLevel)
  const workHint = normalizePaneWorkHint(state, taskTitle)
  const parts = [label, roleHint, modelHint, workHint].filter(Boolean)
  const composed = parts.join(' ')
  if (composed.length <= maxLen) return composed
  return composed.slice(0, Math.max(1, maxLen - ELLIPSIS.length)) + ELLIPSIS
}

function normalizePaneRoleHint(role, roles) {
  if (typeof role === 'string' && role.trim()) return normalizeRoleHint(role)
  if (Array.isArray(roles) && roles.length > 1) {
    const composed = composeRolesSegment(roles)
    return composed === UNKNOWN_TOKEN ? '' : composed
  }
  return normalizeRoleHint(pickPrimaryRole(roles))
}

/**
 * Compose the pane-border title for a pane whose agent identity could not be
 * resolved. Do not include the stable pane id because the tmux border already
 * renders `#{pane_id}` ahead of this title.
 *
 * Not length-capped: the resolution reason is a diagnostic the operator needs in
 * full, and tmux truncates the pane border for display on its own.
 *
 * @param {{ paneId?: string | null, reason?: string | null }} [params]
 * @returns {string}
 */
export function formatUnboundPaneTitle({ paneId, reason } = {}) {
  const reasonText = typeof reason === 'string' && reason.trim() ? ` (${reason.trim()})` : ''
  return `unbound · run c / report identity${reasonText}`
}

function normalizePaneIdToken(paneId) {
  return typeof paneId === 'string' && paneId.trim() ? paneId.trim() : ''
}

function pickPrimaryRole(roles) {
  if (!Array.isArray(roles)) return null
  const preferred = ['lead', 'dev', 'frontend_dev', 'backend_dev', 'maintenance_dev', 'docs_dev', 'reviewer', 'qa']
  for (const role of preferred) {
    if (roles.includes(role)) return role
  }
  return roles.find((role) => typeof role === 'string' && role.trim()) || null
}

function normalizeRoleHint(value) {
  if (typeof value !== 'string') return ''
  const normalized = value.trim()
  if (!normalized) return ''
  if (normalized === 'frontend_dev') return 'frontend'
  if (normalized === 'backend_dev') return 'backend'
  if (normalized === 'maintenance_dev') return 'maint'
  if (normalized === 'docs_dev') return 'docs'
  return normalized
}

function normalizeModelHint(value, effortLevel) {
  if (typeof value !== 'string') return ''
  const normalized = value.trim()
  if (!normalized) return ''
  const modelHint = MODEL_ABBREV[normalized] || normalized
  const effortHint = normalizeEffortHint(effortLevel)
  if (!effortHint) return modelHint
  if (modelHint.toLowerCase().endsWith(`-${effortHint}`)) return modelHint
  return `${modelHint}-${effortHint}`
}

function normalizeEffortHint(value) {
  if (typeof value !== 'string') return ''
  const effort = value.trim().toLowerCase()
  if (!effort || effort === 'medium' || effort === 'auto' || effort === 'unknown') return ''
  if (effort === 'ultracode') return 'ultra'
  return effort
}

function normalizePaneWorkHint(state, taskTitle) {
  const normalizedState = typeof state === 'string' && state.trim()
    ? state.trim()
    : 'idle'
  const normalizedTitle = typeof taskTitle === 'string' && taskTitle.trim()
    ? taskTitle.trim()
    : ''
  if (normalizedTitle) return `· ${normalizedTitle}`
  if (normalizedState === 'idle') return '· idle'
  return `· ${normalizedState}`
}

function shortId(id) {
  if (typeof id !== 'string' || !id) return null
  return id.slice(0, 8)
}

function pickActiveTask(list) {
  const priority = ['in_progress', 'review_in_progress', 'qa_in_progress']
  for (const status of priority) {
    const match = list.find((t) => t && t.status === status)
    if (match) return match
  }
  return list[0]
}
