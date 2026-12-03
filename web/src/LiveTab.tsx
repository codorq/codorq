import { useState, useEffect } from 'react'
import type { LiveItem } from './types'
import { fetchJson, formatLivePreview, formatTs } from './utils'
import { RawJsonDetails } from './components'

export type CollapsedLiveRow = {
  item: LiveItem
  preview: string
  count: number
}

export function collapseLiveTimeline(items: LiveItem[]): CollapsedLiveRow[] {
  const rows: CollapsedLiveRow[] = []
  for (const item of items) {
    const preview = formatLivePreview(item)
    const previous = rows[rows.length - 1]
    if (previous && previous.item.source === item.source && previous.preview === preview) {
      previous.count += 1
      continue
    }
    rows.push({ item, preview, count: 1 })
  }
  return rows
}

export type LiveTimelineState =
  | { kind: 'loading'; label: string }
  | { kind: 'error'; label: string }
  | { kind: 'empty'; label: string }
  | { kind: 'ready'; label: string }

export function describeLiveState(input: {
  error: string
  updatedAt: string
  itemCount: number
}): LiveTimelineState {
  if (input.error) {
    const suffix = input.updatedAt
      ? ` Showing data from the last successful poll at ${formatTs(input.updatedAt)}.`
      : ' No data has been loaded yet.'
    return { kind: 'error', label: `Live feed unavailable: ${input.error}.${suffix}` }
  }
  if (!input.updatedAt) {
    return { kind: 'loading', label: 'Loading live events…' }
  }
  if (input.itemCount === 0) {
    return { kind: 'empty', label: 'No events match the current filter in the last 60 minutes.' }
  }
  return { kind: 'ready', label: `Updated: ${formatTs(input.updatedAt)}` }
}

export function LiveTab({ namespace }: { namespace: string }) {
  const [filterDraft, setFilterDraft] = useState('')
  const [filter, setFilter] = useState('')
  const [items, setItems] = useState<LiveItem[]>([])
  const [updatedAt, setUpdatedAt] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const query = new URLSearchParams({ namespace })
      if (filter.trim()) query.set('q', filter.trim())
      try {
        const data = await fetchJson<{ timeline: LiveItem[] }>(`/api/live?${query.toString()}`)
        if (cancelled) return
        setItems(data.timeline || [])
        setUpdatedAt(new Date().toISOString())
        setError('')
      } catch (fetchError) {
        if (cancelled) return
        setError(fetchError instanceof Error ? fetchError.message : String(fetchError))
      }
    }

    void load()
    const timer = setInterval(() => {
      void load()
    }, 10000)

    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [namespace, filter])

  const state = describeLiveState({ error, updatedAt, itemCount: items.length })
  const rows = collapseLiveTimeline(items)

  return (
    <div>
      <div className="toolbar">
        <label>
          Timeline filter:
          <input
            placeholder="Filter by topic, sender, event, task id..."
            value={filterDraft}
            onChange={(event) => setFilterDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                setFilter(filterDraft.trim())
              }
            }}
          />
        </label>
        <button onClick={() => setFilter(filterDraft.trim())}>Apply</button>
        <button className="secondary" onClick={() => { setFilterDraft(''); setFilter('') }}>Clear</button>
        <span className="muted">
          {state.kind === 'error'
            ? 'Live feed error'
            : state.kind === 'loading'
              ? state.label
              : `Updated: ${formatTs(updatedAt)}`}
        </span>
      </div>
      {state.kind === 'error' && (
        <div className="live-error-banner" role="alert">{state.label}</div>
      )}
      <div className="timeline dense-events-scroll">
        {state.kind === 'loading' && (
          <article className="event">
            <p className="muted">{state.label}</p>
          </article>
        )}
        {state.kind === 'empty' && (
          <article className="event">
            <p className="muted">{state.label}</p>
          </article>
        )}
        {rows.map((row, index) => (
          <div className={`dense-event-row event-${row.item.source}`} key={`${row.item.source}-${row.item.timestamp}-${index}`}>
            <div className="dense-row-main">
              <span className="dense-row-time">{formatTs(row.item.timestamp)}</span>
              <span className="dense-row-source">{row.item.source.toUpperCase()}</span>
              <span className="dense-row-text">{row.preview}</span>
              {row.count > 1 && <span className="dense-row-repeat">×{row.count}</span>}
            </div>
            <div className="dense-row-details">
              <RawJsonDetails data={row.item.payload} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
