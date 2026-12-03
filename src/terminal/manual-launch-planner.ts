import { type AgentRole } from '../agents.js'
import { type ExecutionAgentFamily } from '../shared-agent-families.js'
import { buildAgentLaunchCommand } from './command-builder.js'
import { type OpenCodeTerminalMode } from './command-builder.js'
import { computeLayout, type AgentRosterItem, type LayoutPlan } from './layout.js'
import {
  buildWorkspaceSessionName,
  CODORQ_PANE_BORDER_FORMAT,
  formatPaneTitle
} from './tmux-orchestrator.js'

export interface ManualLaunchRosterEntry {
  label: string
  family: ExecutionAgentFamily | string
  role: AgentRole | string
  model?: string
  effort?: string
  profile?: string
  projectPath?: string
  openCodeMode?: OpenCodeTerminalMode
}

export interface ManualLaunchPlanInput {
  workspaceId: string
  workspaceTitle?: string
  projectPath: string
  taskId?: string
  taskTitle?: string
  tmuxSessionName?: string
  tmuxWindowName?: string
  runtimeRoot?: string
  env?: Record<string, string | undefined>
  roster: ReadonlyArray<ManualLaunchRosterEntry>
}

export interface ManualLaunchPanePlan {
  index: number
  target: string
  label: string
  family: string
  role: string
  model?: string
  paneTitle: string
  launchCommand: string
  startupPrompt: string
}

export interface ManualLaunchPlan {
  workspaceId: string
  workspaceTitle?: string
  projectPath: string
  tmuxSessionName: string
  tmuxWindowName: string
  layout: LayoutPlan
  commands: string[]
  panes: ManualLaunchPanePlan[]
  safetyNotes: string[]
}

export function buildManualLaunchPlan(input: ManualLaunchPlanInput): ManualLaunchPlan {
  const workspaceId = requireNonBlank(input.workspaceId, 'workspaceId')
  const projectPath = requireNonBlank(input.projectPath, 'projectPath')
  const roster = normalizeRoster(input.roster)
  const tmuxSessionName = input.tmuxSessionName?.trim() || buildWorkspaceSessionName(workspaceId)
  const tmuxWindowName = input.tmuxWindowName?.trim() || 'agents'
  const layoutRoster: AgentRosterItem[] = roster.map((entry, index) => ({
    agentId: `pane-${index + 1}`,
    displayName: entry.label,
    role: entry.role,
    family: entry.family,
    model: entry.model,
    effort: entry.effort,
    profile: entry.profile
  }))
  const layout = computeLayout(layoutRoster)
  const paneByAgentId = new Map(layout.panes.map(pane => [pane.agentId, pane]))
  const commands = [
    `tmux new-session -d -s ${shellQuote(tmuxSessionName)} -n ${shellQuote(tmuxWindowName)} -c ${shellQuote(projectPath)}`,
    `tmux set-option -t ${shellQuote(tmuxSessionName)} pane-border-status top`,
    `tmux set-option -t ${shellQuote(tmuxSessionName)} pane-border-style 'fg=colour39'`,
    `tmux set-option -t ${shellQuote(tmuxSessionName)} pane-active-border-style 'fg=colour214,bold'`,
    `tmux set-option -t ${shellQuote(tmuxSessionName)} pane-border-format ${shellQuote(CODORQ_PANE_BORDER_FORMAT)}`,
    `tmux set-window-option -t ${shellQuote(tmuxSessionName)} allow-rename off`,
    `tmux set-window-option -t ${shellQuote(tmuxSessionName)} allow-set-title off`,
    `tmux set-window-option -t ${shellQuote(tmuxSessionName)} automatic-rename off`
  ]

  for (const split of layout.splits) {
    const flag = split.direction === 'vertical' ? '-v' : '-h'
    commands.push(
      `tmux split-window ${flag} -t ${shellQuote(`${tmuxSessionName}:0.${split.from}`)} -l ${split.percent}% -c ${shellQuote(projectPath)}`
    )
  }

  const panes: ManualLaunchPanePlan[] = roster.map((entry, index) => {
    const agentId = `pane-${index + 1}`
    const pane = paneByAgentId.get(agentId)
    const paneIndex = pane?.index ?? index
    const target = `${tmuxSessionName}:0.${paneIndex}`
    const projectPathForPane = entry.projectPath?.trim() || projectPath
    const paneTitle = formatPaneTitle({
      displayName: entry.label,
      role: entry.role,
      model: entry.model
    })
    const launchCommand = buildAgentLaunchCommand({
      family: entry.family,
      model: entry.model,
      effort: entry.effort,
      profile: entry.profile,
      cwd: projectPathForPane,
      workspaceId,
      adapterKey: entry.label,
      openCodeMode: entry.openCodeMode,
      runtimeRoot: input.runtimeRoot,
      env: input.env
    })
    const startupPrompt = buildRolePrompt({
      workspaceId,
      workspaceTitle: input.workspaceTitle,
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      label: entry.label,
      family: entry.family,
      role: entry.role
    })
    commands.push(`tmux select-pane -t ${shellQuote(target)} -T ${shellQuote(paneTitle)}`)
    return {
      index: paneIndex,
      target,
      label: entry.label,
      family: entry.family,
      role: entry.role,
      model: entry.model,
      paneTitle,
      launchCommand,
      startupPrompt
    }
  }).sort((a, b) => a.index - b.index)

  return {
    workspaceId,
    workspaceTitle: input.workspaceTitle,
    projectPath,
    tmuxSessionName,
    tmuxWindowName,
    layout,
    commands,
    panes,
    safetyNotes: [
      'Manual launch assistant only: commands create tmux panes and titles, but do not start agent CLIs.',
      'Review the command block before running it.',
      'No tmux kill-session or destructive cleanup command is generated.'
    ]
  }
}

export function formatManualLaunchPlan(plan: ManualLaunchPlan): string {
  const lines: string[] = [
    `Manual Codorq launch assistant for ${plan.workspaceId}`,
    plan.workspaceTitle ? `Workspace: ${plan.workspaceTitle}` : '',
    `Project path: ${plan.projectPath}`,
    '',
    'Safety:',
    ...plan.safetyNotes.map(note => `- ${note}`),
    '',
    'Tmux setup commands:',
    '```sh',
    ...plan.commands,
    '```',
    '',
    'Per-pane startup instructions:'
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '')

  for (const pane of plan.panes) {
    lines.push(
      '',
      `Pane ${pane.index}: ${pane.paneTitle}`,
      `Target: ${pane.target}`,
      `Launch command to type manually: ${pane.launchCommand}`,
      'Startup prompt:',
      '```text',
      pane.startupPrompt,
      '```'
    )
  }

  return `${lines.join('\n')}\n`
}

function normalizeRoster(roster: ReadonlyArray<ManualLaunchRosterEntry>): ManualLaunchRosterEntry[] {
  if (roster.length === 0) {
    throw new Error('roster must include at least one entry')
  }
  return roster.map((entry, index) => ({
    ...entry,
    label: requireNonBlank(entry.label, `roster[${index}].label`),
    family: requireNonBlank(entry.family, `roster[${index}].family`),
    role: requireNonBlank(entry.role, `roster[${index}].role`),
    model: optionalTrim(entry.model),
    effort: optionalTrim(entry.effort),
    profile: optionalTrim(entry.profile),
    projectPath: optionalTrim(entry.projectPath),
    openCodeMode: normalizeOpenCodeMode(entry.openCodeMode, `roster[${index}].openCodeMode`)
  }))
}

function buildRolePrompt(input: {
  workspaceId: string
  workspaceTitle?: string
  taskId?: string
  taskTitle?: string
  label: string
  family: string
  role: string
}): string {
  const taskLine = input.taskId
    ? `Assigned task: ${input.taskTitle ? `${input.taskTitle} (${input.taskId})` : input.taskId}.`
    : 'No task is pre-assigned; run a normal Codorq check-in and take eligible work.'
  return [
    `You are ${input.label}, the ${input.role} ${input.family} agent for Codorq workspace ${input.workspaceId}${input.workspaceTitle ? ` (${input.workspaceTitle})` : ''}.`,
    taskLine,
    'Register or rejoin through Codorq MCP, then use workspace_my_work as the source of truth.',
    'Persist task updates, review findings, QA results, and blockers through Codorq before reporting terminal status.',
    'If the current task is already assigned and ready, move it to in_progress before implementation.'
  ].join('\n')
}

function requireNonBlank(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} is required`)
  }
  return value.trim()
}

function optionalTrim(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function normalizeOpenCodeMode(value: unknown, field: string): OpenCodeTerminalMode | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value === 'linear' || value === 'native-tui') return value
  throw new Error(`${field} must be linear or native-tui`)
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}
