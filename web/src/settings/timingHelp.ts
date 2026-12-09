import type { WakeFloors } from '../types.js'

// Operator help for every timing and recovery setting the UI exposes (task 1fc39d92). The numbers
// here are also the bounds the fields render with, and tests/setting-info.test.ts pins them to the
// runtime's own validation, so the help cannot drift from what the server accepts.

export interface SettingHelp {
  title: string
  purpose: string
  unit: string
  defaultValue: number | string
  min?: number
  max?: number
  range: string
  shorter?: string
  longer?: string
  disable?: string
  applies: string
}

// Built-in production floors and lead backoff cap; an installation can raise or lower them, and
// /api/config reports the running values.
export const LEAD_WAKE_FLOOR_SEC = 120
export const WORKER_WAKE_FLOOR_SEC = 240
export const LEAD_WAKE_BACKOFF_MAX_MULTIPLIER = 30

const NEXT_TICK = 'Live: saving applies on the next scheduler tick. No restart is needed.'

/** Help for the two wake intervals, stated against the floors this installation actually enforces. */
export function wakeIntervalHelp(floors: WakeFloors) {
  return {
    leadWakeIntervalSec: {
      title: 'Lead idle-supervision period',
      purpose: 'How long a routine-enabled workspace may stay quiet before its lead gets a supervision check. A separate lightweight deadline dispatcher checks every 10 seconds, independently of full workspace scans. Confirmed event wakes, verified bound work activity and lead check-ins restart the period; transport keepalives do not.',
      unit: 'seconds',
      defaultValue: floors.leadSec,
      min: floors.leadSec,
      range: `${floors.leadSec} seconds or more. Lower values are raised to ${floors.leadSec}. After two quiet periods, a forced check bypasses no-op backoff while retaining hold, identity, pending-prompt, busy-pane, and operator-input safeguards. No check resubmits attention the lead has already acknowledged.`,
      shorter: 'The lead receives supervision checks sooner, with more prompts when it has not checked in.',
      longer: 'The lead receives fewer routine checks, but silent inactivity takes longer to surface.',
      disable: 'Turn off “Routine lead wake delivery” to stop periodic lead wakes. Assigned P0 work still reaches the lead.',
      applies: NEXT_TICK
    },
    workerWakeIntervalSec: {
      title: 'Worker wake interval',
      purpose: 'The minimum time between automatic check-ins for idle workers that have claimable work.',
      unit: 'seconds',
      defaultValue: floors.workerSec,
      min: floors.workerSec,
      range: `${floors.workerSec} seconds or more. Lower values are raised to ${floors.workerSec}. P0 work is delivered without waiting for this interval.`,
      shorter: 'Idle workers pick up new work sooner, with more check-in prompts in their panes.',
      longer: 'Quieter panes, but ready work can wait longer before someone claims it.',
      disable: 'Turn off “Routine worker wake delivery” to stop periodic worker check-ins. Assigned P0 work is still delivered.',
      applies: NEXT_TICK
    }
  }
}

export const TIMING_HELP = {
  ...wakeIntervalHelp({ leadSec: LEAD_WAKE_FLOOR_SEC, workerSec: WORKER_WAKE_FLOOR_SEC, leadBackoffMaxMultiplier: LEAD_WAKE_BACKOFF_MAX_MULTIPLIER }),
  leadRecoveryIntervalMin: {
    title: 'Lead recovery check',
    purpose: 'How often Codorq retries telling the lead about a completed delivery milestone whose wake never reached it, and alerts you if it still cannot.',
    unit: 'minutes (whole numbers)',
    defaultValue: 5,
    min: 1,
    max: 60,
    range: '1 to 60 whole minutes. Other values are rejected when you save, not adjusted.',
    shorter: 'A missed milestone reaches the lead sooner, with more retries.',
    longer: 'Fewer retries, but a missed milestone can sit longer before anyone sees it.',
    disable: 'Clear “Enable lead recovery” to stop this retry and its operator alert. Ordinary lead wakes keep working.',
    applies: NEXT_TICK
  },
  routineLeadWakeEnabled: {
    title: 'Routine lead wake delivery',
    purpose: 'Whether the lead receives periodic supervision check-ins at all.',
    unit: 'on or off',
    defaultValue: 'on',
    range: 'On or off.',
    disable: 'Off means no periodic check-in reaches the lead pane. Assigned P0 work is still delivered, and task state, backlog fill and finding routing continue unchanged.',
    applies: NEXT_TICK
  },
  routineWorkerWakeEnabled: {
    title: 'Routine worker wake delivery',
    purpose: 'Whether idle workers receive periodic check-ins for claimable work at all.',
    unit: 'on or off',
    defaultValue: 'on',
    range: 'On or off.',
    disable: 'Off means no periodic check-in reaches worker panes. Assigned P0 work is still delivered.',
    applies: NEXT_TICK
  },
  agentHeartbeatTtlMinutes: {
    title: 'Agent live TTL',
    purpose: 'How long an agent may go without a heartbeat before Codorq treats it as gone, releases its binding and makes its active work recoverable by others.',
    unit: 'minutes',
    defaultValue: 10,
    min: 1,
    max: 1440,
    range: '1 to 1440 minutes (24 hours).',
    shorter: 'A crashed or closed agent is noticed and its work recovered sooner, but an agent that is only slow or asleep can be expired by mistake.',
    longer: 'Fewer false expiries, but work held by a dead agent stays stuck longer.',
    applies: 'Live until the next restart: Apply changes the running runtime at once. To keep the value after a restart, also set the environment variable shown below.'
  },
  softPct: {
    title: 'Soft threshold',
    purpose: 'When a worker’s context use crosses this percentage, it is asked to save a checkpoint and compact. The Claude family inherits a product preset of 50 here unless its own override sets a value.',
    unit: 'percent of the context window',
    defaultValue: 60,
    min: 0,
    max: 100,
    range: '0 to 100. Must stay below the hard threshold.',
    shorter: 'Lower: workers checkpoint earlier and compact more often.',
    longer: 'Higher: workers run longer before compacting, with less room left when they do.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  },
  leadSoftPct: {
    title: 'Lead soft threshold',
    purpose: 'The same checkpoint request as the soft threshold, for the workspace lead. The Claude family inherits a product preset of 50 here unless its own override sets a value.',
    unit: 'percent of the context window',
    defaultValue: 60,
    min: 0,
    max: 100,
    range: '0 to 100. Must stay below the hard threshold.',
    shorter: 'Lower: the lead checkpoints earlier and compacts more often.',
    longer: 'Higher: the lead runs longer before compacting, with less room left when it does.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  },
  hardPct: {
    title: 'Hard threshold',
    purpose: 'Above this percentage the checkpoint request is delivered even into a busy pane, because the agent is close to running out of context.',
    unit: 'percent of the context window',
    defaultValue: 90,
    min: 0,
    max: 100,
    range: '0 to 100. Must be above both soft thresholds.',
    shorter: 'Lower: busy agents are interrupted earlier.',
    longer: 'Higher: fewer interruptions, with a greater risk an agent hits its context limit first.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  },
  cooldownMinutes: {
    title: 'Cooldown',
    purpose: 'How long an unanswered checkpoint request waits before it is replaced by a new one. It also spaces the operator reminders, at least one minute apart.',
    unit: 'minutes',
    defaultValue: 20,
    min: 0,
    max: 1440,
    range: '0 to 1440 minutes (24 hours). 0 replaces an unanswered request on the next tick.',
    shorter: 'Unanswered requests and reminders repeat sooner.',
    longer: 'Fewer repeats, but an agent that missed the request is reminded later.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  },
  boundaryClearPct: {
    title: 'Boundary clear threshold',
    purpose: 'When an agent finishes a task above this percentage, it is asked to clear its context instead of compacting. The Claude family inherits a product preset of 50 here unless its own override sets a value.',
    unit: 'percent of the context window',
    defaultValue: 45,
    min: 0,
    max: 100,
    range: '0 to 100.',
    shorter: 'Lower: agents start fresh between tasks more often.',
    longer: 'Higher: agents keep more context across tasks and compact instead.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  },
  waitingCompactPct: {
    title: 'Waiting-task compact threshold',
    purpose: 'While a task the agent contributed to still awaits review, QA, findings or rework, ordinary compact waits until usage reaches this percentage, so the agent keeps the context it needs for that work. Clear stays blocked until every contributed task is done or cancelled; the hard threshold still applies. The Claude family inherits a product preset of 50 here unless its own override sets a value.',
    unit: 'percent of the context window',
    defaultValue: 80,
    min: 0,
    max: 100,
    range: '0 to 100. The hard threshold still acts first, so a value at or above it has no further effect.',
    shorter: 'Lower: a waiting agent compacts sooner and keeps less of its task context.',
    longer: 'Higher: a waiting agent keeps its context longer, closer to the hard threshold.',
    applies: 'Live: saving applies on the next idle-wake tick. No restart is needed.'
  }
} satisfies Record<string, SettingHelp>

export type TimingHelpKey = keyof typeof TIMING_HELP
