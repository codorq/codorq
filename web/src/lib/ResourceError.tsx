export function ResourceError({
  error,
  onRetry,
  label = 'Data load failed'
}: {
  error: Error | string
  onRetry: () => void
  label?: string
}) {
  const message = error instanceof Error ? error.message : error
  return (
    <div className="event">
      <div className="event-head">
        <strong className="danger-text">{label}</strong>
        <button className="secondary" onClick={onRetry}>Retry</button>
      </div>
      <details>
        <summary className="muted">Technical detail</summary>
        <pre className="dense-row-pre">{message}</pre>
      </details>
    </div>
  )
}

export function ResourceSkeleton({
  rows = 3,
  variant = 'rows'
}: {
  rows?: number
  variant?: 'rows' | 'table' | 'timeline' | 'cards'
}) {
  return (
    <div className={`resource-skeleton resource-skeleton-${variant}`} aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => (
        <div className="resource-skeleton-row" key={index}>
          <span className="resource-skeleton-mark" />
          <span className="resource-skeleton-line wide" />
          <span className="resource-skeleton-line" />
        </div>
      ))}
    </div>
  )
}
