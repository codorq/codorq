import test from 'node:test'
import assert from 'node:assert/strict'
import { PS_PROBE_ATTEMPTS, isOwnPresenceChildPid } from '../scripts/lib/process-ownership.mjs'
import { daemonLivenessStaleMs, isLiveRecordedDaemonPid } from '../scripts/lib/daemon-liveness.mjs'

/**
 * Finding 2baa7cfb. Before signalling a pid recorded in channel state, the presence hook asks ps
 * what that process is running, because the pid comes from a persisted file and may have been
 * recycled after the prior daemon exited. Two answers used to collapse into the empty string -
 * "ps says this pid runs something else" and "ps could not tell us" - so an unreadable probe was
 * read as "not ours" and the reap was skipped exactly when the machine was busiest, leaving a
 * superseded daemon refreshing a stale identity. Reading an unreadable probe as ownership instead
 * would be the opposite defect: a permanently unavailable or denied ps would make any live process
 * at that pid a SIGTERM target. The rule is therefore: retry a transient failure, fail closed on a
 * persistent one. The probe is exercised directly here because through the hook the reap decision
 * is preceded by another probe of the same pid, which absorbs the injected failure.
 */

const DAEMON_COMMAND = '/usr/local/bin/node /repo/scripts/channel-presence-heartbeat.mjs --registration-id reg-1'

function ownershipProbe(responses: Array<{ status: number; stdout?: string }>, options?: { alive?: boolean }) {
  const calls: string[][] = []
  return {
    calls,
    deps: {
      psBin: 'ps',
      spawnSync: (_command: string, args: string[]) => {
        calls.push(args)
        const response = responses[Math.min(calls.length - 1, responses.length - 1)]
        return { status: response.status, stdout: response.stdout ?? '' }
      },
      isProcessAlive: () => options?.alive ?? true,
      sleep: () => {}
    }
  }
}

test('a transiently failed ownership probe is retried and the daemon is identified', () => {
  const { calls, deps } = ownershipProbe([
    { status: 1 },
    { status: 0, stdout: `${DAEMON_COMMAND}\n` }
  ])
  assert.equal(isOwnPresenceChildPid(4242, deps), true, 'the retry must see the daemon the first attempt could not read')
  assert.equal(calls.length, 2, 'exactly one retry is needed once ps answers')
})

test('a persistently unreadable ownership probe never claims a live pid', () => {
  const { calls, deps } = ownershipProbe([{ status: 1 }])
  assert.equal(
    isOwnPresenceChildPid(4242, deps),
    false,
    'a pid whose ownership cannot be established must not be signalled - it may have been recycled'
  )
  assert.equal(calls.length, PS_PROBE_ATTEMPTS, 'the retry is bounded, not unlimited')
})

test('a probe that throws instead of exiting non-zero also fails closed', () => {
  let calls = 0
  const deps = {
    psBin: 'ps',
    spawnSync: () => {
      calls += 1
      throw new Error('EAGAIN')
    },
    isProcessAlive: () => true,
    sleep: () => {}
  }
  assert.equal(isOwnPresenceChildPid(4242, deps), false, 'a spawn that cannot run proves nothing about ownership')
  assert.equal(calls, PS_PROBE_ATTEMPTS)
})

test('a readable probe naming another command is a real answer and is not retried', () => {
  const { calls, deps } = ownershipProbe([{ status: 0, stdout: '/usr/bin/vim notes.md\n' }])
  assert.equal(isOwnPresenceChildPid(4242, deps), false, 'a recycled pid running something else stays untouched')
  assert.equal(calls.length, 1, 'ps answered, so there is nothing to retry')
})

test('ps exiting non-zero for a pid that is gone is a real answer, not a transient failure', () => {
  const { calls, deps } = ownershipProbe([{ status: 1 }], { alive: false })
  assert.equal(isOwnPresenceChildPid(4242, deps), false)
  assert.equal(calls.length, 1, 'a pid that no longer exists must not cost three attempts')
})

// ---------------------------------------------------------------------------
// Finding eaa8df88: ownership evidence the runtime writes itself.
//
// The reviewer's sandbox exits 127 with "operation not permitted: ps", so ownership can never be
// read there. With ps as the only evidence, the fail-closed rule above - correct in itself - left
// duplicate daemons stacking forever, which is the defect reaping exists to prevent. A daemon that
// keeps refreshing a file only it was told to write supplies the proof ps cannot; staleness is the
// safety boundary, because an old record says nothing about who holds the pid now.
// ---------------------------------------------------------------------------

const deniedPs = {
  psBin: 'ps',
  spawnSync: () => ({ status: 127, stdout: '' }),
  isProcessAlive: () => true,
  sleep: () => {}
}

test('a daemon with a fresh liveness record is owned even when ps is denied', () => {
  assert.equal(
    isOwnPresenceChildPid(4242, { ...deniedPs, isLiveRecordedDaemonPid: (pid: number) => pid === 4242 }),
    true
  )
})

test('liveness evidence is the fallback for a denied probe, and costs the bounded retry first', () => {
  let attempts = 0
  const counted = {
    ...deniedPs,
    spawnSync: () => {
      attempts += 1
      return { status: 127, stdout: '' }
    },
    isLiveRecordedDaemonPid: () => true
  }
  assert.equal(isOwnPresenceChildPid(4242, counted), true)
  assert.equal(
    attempts,
    PS_PROBE_ATTEMPTS,
    'ps is asked first and only a probe that never answers falls through to our own record'
  )
})

test('an answering ps naming an unrelated process outranks a fresh liveness record (finding a66895c7)', () => {
  // The record describes who held the pid when it was written; ps describes who holds it now. Only
  // a clean exit clears the record, so after an ungraceful daemon death it survives naming a pid
  // the OS is free to hand to somebody else. Consulting it first made that stale record decisive
  // and put an unrelated live process - an operator's editor, another agent's fixture - one
  // recycled pid away from a SIGTERM, which is precisely the hazard finding 2baa7cfb exists for.
  const answeringPsNamesSomeoneElse = {
    psBin: 'ps',
    spawnSync: () => ({ status: 0, stdout: '/Applications/Some.app/Contents/MacOS/SomeEditor --file\n' }),
    isProcessAlive: () => true,
    sleep: () => {}
  }
  assert.equal(
    isOwnPresenceChildPid(4242, {
      ...answeringPsNamesSomeoneElse,
      isLiveRecordedDaemonPid: (pid: number) => pid === 4242
    }),
    false,
    'a readable ps that says the pid is something else must veto the record'
  )
})

test('an answering ps still recognises our own daemon when a record also names it', () => {
  const answeringPsNamesOurDaemon = {
    psBin: 'ps',
    spawnSync: () => ({ status: 0, stdout: 'node /repo/scripts/channel-presence-heartbeat.mjs --topic agents/presence\n' }),
    isProcessAlive: () => true,
    sleep: () => {}
  }
  assert.equal(
    isOwnPresenceChildPid(4242, {
      ...answeringPsNamesOurDaemon,
      isLiveRecordedDaemonPid: (pid: number) => pid === 4242
    }),
    true,
    'the reorder must not cost us the ordinary case where both signals agree'
  )
})

test('a pid with no liveness record of its own is still not signalled under a denied ps', () => {
  assert.equal(
    isOwnPresenceChildPid(4242, { ...deniedPs, isLiveRecordedDaemonPid: () => false }),
    false,
    'the recycled-pid guard from finding 2baa7cfb must survive the new evidence path'
  )
})

test('a stale liveness record proves nothing: freshness is the safety boundary', () => {
  const path = '/tmp/does-not-matter.live.json'
  const record = (agoMs: number) => () => JSON.stringify({
    pid: 4242,
    at: new Date(Date.now() - agoMs).toISOString()
  })

  assert.equal(
    isLiveRecordedDaemonPid(4242, [path], { staleMs: 90_000, readFile: record(1_000) }),
    true,
    'a record refreshed a second ago is live'
  )
  assert.equal(
    isLiveRecordedDaemonPid(4242, [path], { staleMs: 90_000, readFile: record(10 * 60_000) }),
    false,
    'a ten-minute-old record must not authorise a signal - the pid may have been recycled since'
  )
  assert.equal(
    isLiveRecordedDaemonPid(9999, [path], { staleMs: 90_000, readFile: record(1_000) }),
    false,
    'a record naming another pid is not evidence about this one'
  )
  assert.equal(
    isLiveRecordedDaemonPid(4242, [path], {
      staleMs: 90_000,
      readFile: () => { throw new Error('ENOENT') }
    }),
    false,
    'no record at all is not evidence'
  )
})

test('the freshness window follows the configured beat and never drops below a floor', () => {
  assert.equal(daemonLivenessStaleMs(30_000), 90_000)
  assert.equal(daemonLivenessStaleMs(60_000), 180_000, 'three missed refreshes at the configured beat')
  assert.equal(daemonLivenessStaleMs(200), 90_000, 'a fast test interval keeps the floor')
  assert.equal(daemonLivenessStaleMs(undefined), 90_000)
})
