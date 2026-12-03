import React, { useEffect, useRef, useState } from 'react'
import { SETUP_FAMILIES, type SetupFamily, type SetupSession, type SetupSnapshot, type SetupProgress } from '../../../src/setup/contracts.js'

const STEP_LABELS: Record<string, string> = { preflight: 'Fresh prerequisite and ownership check', database: 'Database ownership',
  initialize: 'Canonical schema initialization', migrations: 'Migration readback', codex: 'Codex configuration',
  claude: 'Claude configuration', antigravity: 'Antigravity configuration', record: 'Installation version recorded' }
export function SetupWizard() {
  const [session, setSession] = useState<SetupSession | null>(null)
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null)
  const [step, setStep] = useState<'intro' | 'clients' | 'checks'>('intro')
  const [families, setFamilies] = useState<SetupFamily[]>([])
  const [progress, setProgress] = useState<SetupProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const start = useRef<HTMLButtonElement>(null)
  const request = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const [reload, setReload] = useState(0)
  const running = progress?.phase === 'running'
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/setup/session', { signal: controller.signal, cache: 'no-store' })
      .then(response => { if (!response.ok) throw new Error('unavailable'); return response.json() as Promise<SetupSession> })
      .then(value => { if (!controller.signal.aborted) {
        setSession(value); setSnapshot(value.snapshot); setProgress(value.progress ?? null); setError('')
      } })
      .catch(() => { if (!controller.signal.aborted) setError('The setup guide is unavailable. Check that the local guide is running, then reload.') })
    return () => { controller.abort(); request.current?.abort(); generation.current++ }
  }, [reload])
  useEffect(() => { if (step !== 'intro' || progress) heading.current?.focus() }, [step, progress?.phase])
  useEffect(() => {
    if (!running || !progress || !session) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const response = await fetch('/api/setup/status', { method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-Codorq-Setup-Token': session.token }, body: JSON.stringify({ runId: progress.id }) })
        if (!response.ok) throw new Error('unavailable')
        const value = await response.json() as SetupProgress
        if (!controller.signal.aborted) {
          setProgress(value); if (value.snapshot) setSnapshot(value.snapshot)
          setError(''); setNotice(value.message)
          if (value.phase === 'running') timer = setTimeout(() => { void poll() }, 500)
        }
      } catch {
        if (!controller.signal.aborted) { setError('Progress could not be read. Setup may still be running. Reload to reconnect before retrying.'); timer = setTimeout(() => { void poll() }, 2000) }
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [running, progress?.id, session])
  const cancel = async () => {
    if (running && session && progress) {
      try {
        const response = await fetch('/api/setup/cancel', { method: 'POST', headers: {
          'Content-Type': 'application/json', 'X-Codorq-Setup-Token': session.token }, body: JSON.stringify({ runId: progress.id }) })
        if (!response.ok) throw new Error('unavailable')
        setNotice('Cancellation requested. Waiting for the current step; completed changes remain.')
      } catch { setError('Cancellation could not be confirmed. Reload to reconnect to the running setup.') }
      return
    }
    generation.current++; request.current?.abort()
    setBusy(false); setStep('intro'); setProgress(null); setError('')
    setNotice(progress ? 'Setup closed. Completed changes remain; no rollback was performed.' : 'Setup cancelled. No installation changes were made.')
    queueMicrotask(() => start.current?.focus())
  }
  const action = async (install: boolean) => {
    if (!session || busy || running) return
    const id = ++generation.current
    request.current?.abort()
    const controller = new AbortController(); request.current = controller
    setBusy(true); setError(''); setNotice(install ? 'Starting a new prerequisite check before any installation writes.' : 'Checking prerequisites. No installation changes are being made.')
    try {
      const response = await fetch(install ? '/api/setup/install' : '/api/setup/preflight', {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json', 'X-Codorq-Setup-Token': session.token },
        body: JSON.stringify({ families }) })
      if (!response.ok) throw new Error('unavailable')
      const value = await response.json()
      if (id !== generation.current) return
      if (install) setProgress(value as SetupProgress)
      else { setSnapshot(value as SetupSnapshot); setProgress(null); setNotice('Inspection finished. Review the items below.'); setStep('checks') }
      heading.current?.focus()
    } catch {
      if (id === generation.current && !controller.signal.aborted) setError(install ? 'Setup could not be started. Reload to check for an active run before retrying.' : 'The check could not finish. Reload the guide if the session expired, then retry.')
    } finally { if (id === generation.current) setBusy(false) }
  }
  const existing = snapshot?.mode === 'existing'
  const complete = progress?.phase === 'succeeded' && progress.verified.includes('record')
  return <div className="setup-shell">
    <a className="skip" href="#setup-main">Skip to setup</a>
    <header><span className="wordmark">CODORQ</span><span>Local setup guide</span><a href="/docs/user/GETTING_STARTED.md" target="_blank" rel="noreferrer">Help</a></header>
    <main id="setup-main">
      <p className="eyebrow">{progress ? 'Installation progress' : existing ? 'Installation status' : 'Before installation'}</p>
      <h1 ref={heading} tabIndex={-1}>{complete ? 'Setup verified' : running ? 'Setting up Codorq' : existing ? 'Review your installation' : step === 'intro' ? 'Prepare Codorq on this machine' : step === 'clients' ? 'Choose optional clients' : 'Prerequisite checklist'}</h1>
      <p className="lead">{existing ? 'An installation exists. Use the status and upgrade guidance; fresh setup will not overwrite it.' : 'PostgreSQL is required for core storage. Terminal adapters and coding clients are optional. Installation runs only when you choose Install.'}</p>
      <p role="status" aria-live="polite">{notice || (!session && !error ? 'Loading local installation status…' : '')}</p>
      {error && <div role="alert"><p>{error}</p><button onClick={() => { setError(''); setSession(null); setReload(value => value + 1) }}>Reload guide</button></div>}
      {progress && <section aria-label="Verified setup progress" aria-busy={running}>
        <ul className="checks">{progress.verified.map(item => <li key={item}><strong>{STEP_LABELS[item]}</strong><span className="check-state pass"> · Verified</span></li>)}</ul>
        {progress.current && !progress.verified.includes(progress.current) && <p>{running ? 'In progress' : 'Unverified step'}: {STEP_LABELS[progress.current]}. This step has not been verified yet.</p>}
        <p>{progress.message}</p>
        <p>Cancellation waits for the current step. Completed database or client changes remain; setup does not roll them back.</p>
        {running && <button onClick={() => { void cancel() }}>Cancel after current step</button>}
        {complete && <p>Version {snapshot?.targetVersion} is recorded. Start the runtime explicitly when you are ready. Setup has not started or restarted it.</p>}
      </section>}
      {existing ? <section aria-label="Existing installation">
        <dl><dt>Recorded version</dt><dd>{snapshot?.installedVersion || 'Unknown'}</dd><dt>Package version</dt><dd>{snapshot?.targetVersion}</dd></dl>
        <p>Review database readiness and the version history before upgrading. This guide does not perform upgrades.</p>
        <a href="/docs/release/RELEASE_HISTORY.md">Read version history and upgrade guidance</a>
      </section> : !running && !complete && <>
        <ol className="steps" aria-label="Setup stages"><li aria-current={step === 'intro' ? 'step' : undefined}>1. Introduction</li><li aria-current={step === 'clients' ? 'step' : undefined}>2. Optional clients</li><li aria-current={step === 'checks' ? 'step' : undefined}>3. Checklist</li></ol>
        {step === 'intro' && <section><h2>Start with a read-only check</h2>
          <p>The guide opens without PostgreSQL. A missing record or unreachable database does not prove a fresh installation. Check prerequisites to verify the configured target.</p>
          <button ref={start} disabled={!session} onClick={() => { setStep('clients'); setNotice(''); setError('') }}>Start setup</button></section>}
        {step === 'clients' && <section><fieldset disabled={busy}><legend>Clients to configure</legend>
          <p>Leave every client unchecked to install core Codorq. OpenCode configuration is not supported by this package; deselect it to continue.</p>
          {SETUP_FAMILIES.map(family => <label className="client" key={family}><input type="checkbox" checked={families.includes(family)} onChange={event => {
            setFamilies(value => event.target.checked ? [...value, family] : value.filter(item => item !== family))
            setSnapshot(value => value ? { ...value, installAvailable: false } : value)
          }}/>{family}</label>)}
        </fieldset><div className="actions"><button disabled={busy} onClick={() => { setStep('intro'); queueMicrotask(() => start.current?.focus()) }}>Back</button><button disabled={busy || !session} onClick={() => { void action(false) }}>{busy ? 'Checking…' : 'Check prerequisites'}</button><button onClick={() => { void cancel() }}>Cancel</button></div></section>}
        {step === 'checks' && <section aria-busy={busy}><ul className="checks">{snapshot?.checks.map(item => <li key={item.id}>
          <div><h2>{item.label}</h2><span className={`check-state ${item.status}`}>{item.status === 'pass' ? 'Ready' : item.status === 'optional' ? 'Optional' : 'Not verified'}{item.required ? ' · Required' : ''}</span></div>
          <p>{item.detail}</p>{item.status !== 'pass' && <p className="remediation">{item.remediation}</p>}
        </li>)}</ul><div className="actions"><button disabled={busy} onClick={() => setStep('clients')}>Back</button><button disabled={busy} onClick={() => { void action(false) }}>{busy ? 'Checking…' : 'Retry checks'}</button><button onClick={() => { void cancel() }}>Cancel</button><button disabled={busy || !snapshot?.installAvailable} onClick={() => { void action(true) }}>{snapshot?.mode === 'resume' ? 'Retry installation' : 'Install'}</button></div>
          <p>Install repeats every required check before writing. Only verified steps count as complete. PostgreSQL and selected client settings may change; OS packages and the runtime are not started automatically.</p></section>}
      </>}
      <footer><a href="/docs/user/CONFIGURATION.md">Configuration guide</a><span>{complete ? 'Verified installation' : progress ? 'Changes may remain after a stopped run' : 'No installation changes made'}</span></footer>
    </main>
  </div>
}
