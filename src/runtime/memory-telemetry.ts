import { randomUUID } from 'node:crypto'
import { getHeapStatistics } from 'node:v8'
import type { RuntimeLogger } from './logger.js'

// The shared runtime once died on "Reached heap limit" after ~35 minutes with no heap trajectory in
// its logs, so neither a leak nor one oversized request could be told apart. This keeps a bounded,
// periodic memory record correlated with MCP tool activity. It stores tool names, counts and
// durations only; never arguments or results.

const MB = 1024 * 1024
// Callers pass registered tool names, a closed set of under a hundred. The cap only bounds state
// against a caller that does not.
const MAX_TOOL_CATEGORIES = 128

export interface MemoryReading {
  heapUsed: number
  heapTotal: number
  rss: number
  external: number
  arrayBuffers: number
}

export interface MemoryTelemetryOptions {
  logger: Pick<RuntimeLogger, 'info' | 'warn'>
  intervalMs?: number
  readMemory?: () => MemoryReading
  heapLimitBytes?: number
  now?: () => number
  uptimeSeconds?: () => number
  pid?: number
  runtimeStartId?: string
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void }
  clearInterval?: (handle: any) => void
  highWaterFraction?: number
  highWaterStepFraction?: number
  growthWindowSamples?: number
  growthWarnBytes?: number
  toolCallGrowthWarnBytes?: number
}

export interface MemoryTelemetry {
  readonly runtimeStartId: string
  trackToolCall: (tool: string) => () => void
  sample: () => void
  stop: () => void
}

interface ToolWindow {
  calls: number
  totalDurationMs: number
  maxDurationMs: number
}

export function startMemoryTelemetry(options: MemoryTelemetryOptions): MemoryTelemetry {
  const readMemory = options.readMemory ?? (() => process.memoryUsage())
  const heapLimit = options.heapLimitBytes ?? getHeapStatistics().heap_size_limit
  const now = options.now ?? Date.now
  const uptimeSeconds = options.uptimeSeconds ?? process.uptime
  const pid = options.pid ?? process.pid
  const runtimeStartId = options.runtimeStartId ?? randomUUID()
  const highWaterFraction = options.highWaterFraction ?? 0.6
  const highWaterStep = options.highWaterStepFraction ?? 0.1
  const growthWindow = Math.max(2, options.growthWindowSamples ?? 10)
  const growthWarnBytes = options.growthWarnBytes ?? 512 * MB
  const toolCallGrowthWarnBytes = options.toolCallGrowthWarnBytes ?? 256 * MB

  // Every collection is bounded: in-flight entries are removed when their call ends, the per-tool
  // window is cleared on every sample and keyed by tool name (a closed set), and the growth window
  // keeps at most growthWindow numbers.
  const inFlight = new Map<number, { tool: string; startedAt: number }>()
  let nextCallId = 0
  let maxInFlight = 0
  const toolWindow = new Map<string, ToolWindow>()
  const recentHeap: number[] = []
  let highWater = 0
  let nextHighWaterWarnAt = highWaterFraction
  let growthWarned = false
  let stopped = false

  const base = () => ({ pid, runtimeStartId, uptimeSeconds: Math.round(uptimeSeconds()) })
  const inFlightTools = () => [...new Set([...inFlight.values()].map((call) => call.tool))].slice(0, 10)

  const sample = () => {
    if (stopped) return
    const reading = readMemory()
    const tools = [...toolWindow.entries()]
      .sort((a, b) => b[1].calls - a[1].calls)
      .slice(0, 10)
      .map(([tool, window]) => ({
        tool,
        calls: window.calls,
        avgDurationMs: Math.round(window.totalDurationMs / window.calls),
        maxDurationMs: window.maxDurationMs
      }))
    options.logger.info('runtime', 'memory-sample', {
      ...base(),
      heapUsedMb: toMb(reading.heapUsed),
      heapTotalMb: toMb(reading.heapTotal),
      rssMb: toMb(reading.rss),
      externalMb: toMb(reading.external),
      arrayBuffersMb: toMb(reading.arrayBuffers),
      heapLimitMb: toMb(heapLimit),
      inFlight: inFlight.size,
      maxInFlight,
      toolCalls: [...toolWindow.values()].reduce((sum, window) => sum + window.calls, 0),
      tools
    })
    toolWindow.clear()
    maxInFlight = inFlight.size

    if (reading.heapUsed > highWater) highWater = reading.heapUsed
    const fraction = heapLimit > 0 ? reading.heapUsed / heapLimit : 0
    if (fraction >= nextHighWaterWarnAt) {
      options.logger.warn('runtime', 'memory-high-water', {
        ...base(),
        heapUsedMb: toMb(reading.heapUsed),
        heapLimitMb: toMb(heapLimit),
        heapLimitPercent: Math.round(fraction * 100),
        rssMb: toMb(reading.rss),
        inFlight: inFlight.size,
        inFlightTools: inFlightTools()
      }, `heap at ${Math.round(fraction * 100)}% of the V8 limit`)
      while (nextHighWaterWarnAt <= fraction) nextHighWaterWarnAt += highWaterStep
    }

    recentHeap.push(reading.heapUsed)
    if (recentHeap.length > growthWindow) recentHeap.shift()
    const growing = recentHeap.length === growthWindow
      && recentHeap.every((value, index) => index === 0 || value > recentHeap[index - 1])
      && recentHeap[recentHeap.length - 1] - recentHeap[0] >= growthWarnBytes
    if (growing && !growthWarned) {
      growthWarned = true
      options.logger.warn('runtime', 'memory-sustained-growth', {
        ...base(),
        samples: growthWindow,
        growthMb: toMb(recentHeap[recentHeap.length - 1] - recentHeap[0]),
        heapUsedMb: toMb(reading.heapUsed),
        highWaterMb: toMb(highWater),
        heapLimitMb: toMb(heapLimit)
      }, `heap grew on ${growthWindow} consecutive samples`)
    } else if (!growing) {
      growthWarned = false
    }
  }

  const trackToolCall = (tool: string) => {
    if (stopped) return () => {}
    const id = nextCallId++
    const startedAt = now()
    const heapBefore = readMemory().heapUsed
    inFlight.set(id, { tool, startedAt })
    if (inFlight.size > maxInFlight) maxInFlight = inFlight.size
    let ended = false
    return () => {
      if (ended) return
      ended = true
      inFlight.delete(id)
      if (stopped) return
      const durationMs = now() - startedAt
      const key = toolWindow.has(tool) || toolWindow.size < MAX_TOOL_CATEGORIES ? tool : 'other'
      const window = toolWindow.get(key) ?? { calls: 0, totalDurationMs: 0, maxDurationMs: 0 }
      window.calls += 1
      window.totalDurationMs += durationMs
      window.maxDurationMs = Math.max(window.maxDurationMs, durationMs)
      toolWindow.set(key, window)
      const heapAfter = readMemory().heapUsed
      if (heapAfter - heapBefore >= toolCallGrowthWarnBytes) {
        options.logger.warn('runtime', 'memory-tool-call-growth', {
          ...base(),
          tool,
          durationMs,
          heapGrowthMb: toMb(heapAfter - heapBefore),
          heapUsedMb: toMb(heapAfter),
          inFlight: inFlight.size,
          inFlightTools: inFlightTools()
        }, `tool=${tool}`)
      }
    }
  }

  const setTimer = options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
  const clearTimer = options.clearInterval ?? ((handle: any) => clearInterval(handle))
  const timer = setTimer(sample, options.intervalMs ?? 60_000)
  timer.unref?.()

  return {
    runtimeStartId,
    trackToolCall,
    sample,
    stop: () => {
      if (stopped) return
      stopped = true
      clearTimer(timer)
      inFlight.clear()
      toolWindow.clear()
      recentHeap.length = 0
    }
  }
}

// One telemetry per process: memory is process-wide, while MCP servers are created per transport.
let active: MemoryTelemetry | undefined

export function setActiveMemoryTelemetry(telemetry: MemoryTelemetry | undefined): void {
  active = telemetry
}

export function trackMemoryToolCall(tool: string): () => void {
  return active ? active.trackToolCall(tool) : () => {}
}

function toMb(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10
}
