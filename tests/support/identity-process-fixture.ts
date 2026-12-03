// Synthetic process IDs must never shadow the real provider process used by sessions.
// Keep allocation and ancestry in one pure helper so collision cases need no native probes.
export function createIdentityProcessFixture(providerPid: number, providerParentPid = 1) {
  if (!Number.isSafeInteger(providerPid) || providerPid <= 1) throw new Error('invalid fixture provider PID')
  const used = new Set([1, providerPid, providerParentPid])
  let next = 71010
  const allocate = () => {
    while (used.has(next)) next++
    const pid = next++
    used.add(pid)
    return pid
  }
  const paneRoot = allocate()
  const inPane = allocate()
  const helper = allocate()
  const caller = allocate()
  const otherPaneRoot = allocate()
  const otherInPane = allocate()
  const ids = { paneRoot, inPane, helper, caller, otherPaneRoot, otherInPane }
  const processTable = (panePid = paneRoot, family = 'claude') => [
    { pid: providerPid, ppid: panePid, command: family },
    { pid: paneRoot, ppid: 1, command: 'zsh' },
    { pid: inPane, ppid: paneRoot, command: 'node' },
    { pid: helper, ppid: providerPid, command: 'node /fixture/helper.mjs' },
    { pid: caller, ppid: helper, command: 'node' },
    { pid: otherPaneRoot, ppid: 1, command: 'zsh' },
    { pid: otherInPane, ppid: otherPaneRoot, command: 'node' }
  ]
  return { providerPid, ids, processTable }
}

export const identityProcesses = createIdentityProcessFixture(process.pid, process.ppid)
