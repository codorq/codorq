#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const args = process.argv.slice(2)
const readArg = (name, fallback) => {
  const index = args.indexOf(name)
  if (index === -1 || index + 1 >= args.length) return fallback
  return args[index + 1]
}

const session = readArg('--session', process.env.CODORQ_TMUX_SESSION || 'codorq')
const seconds = Math.max(2, Number(readArg('--seconds', '60')) || 60)
const iface = readArg('--interface', 'wifi')

if (process.platform !== 'darwin') {
  console.error('agent-net-usage currently uses macOS nettop and only runs on Darwin.')
  process.exit(2)
}

const execText = (cmd, cmdArgs, options = {}) =>
  execFileSync(cmd, cmdArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })

const paneRows = execText('tmux', [
  'list-panes',
  '-t',
  session,
  '-F',
  '#{pane_id}\t#{pane_pid}\t#{pane_title}\t#{pane_current_command}',
])
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [paneId, pidText, title, command] = line.split('\t')
    return { paneId, rootPid: Number(pidText), title, command }
  })
  .filter((pane) => Number.isFinite(pane.rootPid))

const psRows = execText('ps', ['-axo', 'pid=,ppid=,comm=,args='])
  .split('\n')
  .map((line) => {
    const parts = line.trim().split(/\s+/, 4)
    if (parts.length < 3) return null
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) return null
    const argsStart = line.indexOf(parts[2]) + parts[2].length
    return {
      pid,
      ppid,
      command: parts[2],
      args: line.slice(argsStart).trim(),
    }
  })
  .filter(Boolean)

const childrenByParent = new Map()
const processByPid = new Map()
for (const proc of psRows) {
  processByPid.set(proc.pid, proc)
  const children = childrenByParent.get(proc.ppid) || []
  children.push(proc.pid)
  childrenByParent.set(proc.ppid, children)
}

const descendants = (rootPid) => {
  const out = []
  const stack = [rootPid]
  const seen = new Set()
  while (stack.length) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    out.push(pid)
    for (const child of childrenByParent.get(pid) || []) stack.push(child)
  }
  return out
}

const panes = paneRows.map((pane) => ({
  ...pane,
  pids: descendants(pane.rootPid),
}))

const pidToPane = new Map()
for (const pane of panes) {
  for (const pid of pane.pids) pidToPane.set(pid, pane)
}

const trackedPids = [...new Set(panes.flatMap((pane) => pane.pids))]
if (trackedPids.length === 0) {
  console.error(`No processes found under tmux session ${session}.`)
  process.exit(1)
}

const chunks = []
for (let index = 0; index < trackedPids.length; index += 20) {
  chunks.push(trackedPids.slice(index, index + 20))
}

const first = new Map()
const last = new Map()
const names = new Map()

const runNettop = async (chunk) => {
  const nettopArgs = ['-L', String(seconds + 1), '-P', '-x', '-t', iface]
  for (const pid of chunk) nettopArgs.push('-p', String(pid))
  const { stdout } = await execFileAsync('nettop', nettopArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: (seconds + 8) * 1000,
  })
  return stdout
}

const nettopOutput = (await Promise.all(chunks.map((chunk) => runNettop(chunk)))).join('\n')

for (const line of nettopOutput.split('\n')) {
  if (!line || line.startsWith('time,')) continue
  const row = line.split(',')
  if (row.length < 6) continue
  const processName = row[1]
  const match = /\.(\d+)$/.exec(processName)
  if (!match) continue
  const pid = Number(match[1])
  const bytesIn = Number(row[4] || 0)
  const bytesOut = Number(row[5] || 0)
  if (!Number.isFinite(bytesIn) || !Number.isFinite(bytesOut)) continue
  names.set(pid, processName)
  if (!first.has(pid)) first.set(pid, { bytesIn, bytesOut })
  last.set(pid, { bytesIn, bytesOut })
}

const fmt = (bytes) => {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

console.log(
  `Codorq tmux network sample: session=${session}, interface=${iface}, seconds=${seconds}, pid_chunks=${chunks.length}`
)
console.log('')

for (const pane of panes) {
  const details = []
  let totalIn = 0
  let totalOut = 0
  for (const pid of pane.pids) {
    if (!first.has(pid) || !last.has(pid)) continue
    const start = first.get(pid)
    const end = last.get(pid)
    const deltaIn = Math.max(0, end.bytesIn - start.bytesIn)
    const deltaOut = Math.max(0, end.bytesOut - start.bytesOut)
    if (deltaIn === 0 && deltaOut === 0) continue
    totalIn += deltaIn
    totalOut += deltaOut
    const proc = processByPid.get(pid)
    details.push({
      pid,
      name: names.get(pid) || proc?.command || String(pid),
      in: deltaIn,
      out: deltaOut,
    })
  }

  const total = totalIn + totalOut
  const hourly = total * (3600 / seconds)
  console.log(`${pane.paneId} ${pane.title}`)
  console.log(`  in=${fmt(totalIn)} out=${fmt(totalOut)} total=${fmt(total)} projected_hour=${fmt(hourly)}`)
  for (const detail of details.sort((a, b) => b.in + b.out - (a.in + a.out))) {
    console.log(`  - ${detail.name} pid=${detail.pid} in=${fmt(detail.in)} out=${fmt(detail.out)}`)
  }
  console.log('')
}
