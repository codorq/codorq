import React, { useEffect, useRef, useState } from 'react'

export function StartAgent({ prompt }: { prompt: string }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const pending = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const generation = useRef(0)
  useEffect(() => {
    generation.current++
    setState('idle')
    return () => { generation.current++; clearTimeout(timer.current) }
  }, [prompt])
  const copy = async () => {
    if (pending.current) return
    pending.current = true
    const current = generation.current
    clearTimeout(timer.current)
    setState('copying')
    try {
      await navigator.clipboard.writeText(prompt)
      if (current !== generation.current) return
      setState('copied')
      timer.current = setTimeout(() => setState('idle'), 2500)
    } catch {
      if (current === generation.current) setState('failed')
    } finally { pending.current = false }
  }
  return <section className="start-agent" aria-label="Start agent manually">
    <h4>Start agent manually</h4>
    <p className="muted">Copies the startup prompt only; nothing is launched. Open an agent terminal in this workspace yourself and paste it. Codorq connects the agent before assigning eligible work.</p>
    <button type="button" onClick={() => void copy()} aria-disabled={state === 'copying'}>
      <span aria-hidden="true">⧉ </span>{state === 'copied' ? 'Copied' : state === 'copying' ? 'Copying…' : 'Copy startup prompt'}
    </button>
    {state === 'copied' && <div className="toast-container"><div className="toast toast-success" role="status">Startup prompt copied to clipboard</div></div>}
    {state === 'failed' && <div><p role="alert">Clipboard access failed. Select the prompt below and copy it manually.</p>
      <label>Startup prompt<textarea readOnly value={prompt} onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} /></label>
    </div>}
  </section>
}
