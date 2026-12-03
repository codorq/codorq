import type { MemoryRecordDetail as MemoryRecordDetailType } from '../types'
import { RawJsonDetails } from '../components'
import { memoryDateLabel, memoryLabel } from './memoryLabels.js'
import { asArray } from '../shared/runtimeValues'

export function MemoryRecordDetail({ record }: { record: MemoryRecordDetailType | null }) {
  if (!record) {
    return (
      <div className="memory-record-empty">
        <h3>No record selected</h3>
        <p className="muted">Choose a record from the hierarchy to inspect its body and metadata.</p>
      </div>
    )
  }

  const auditLog = asArray<{ label: string; value: unknown }>(record.auditLog)
  const relatedLinks = asArray<string>(record.relatedLinks)
  const date = memoryDateLabel(record.updatedAt)

  return (
    <article className="memory-record-detail">
      <div className="section-head-inline">
        <div>
          <p className="eyebrow">{record.workspaceId} / {memoryLabel(record.namespace)} / {memoryLabel(record.category)}</p>
          <h3>{record.title}</h3>
          {date && <p className="muted">{date}</p>}
        </div>
      </div>

      <section>
        <h4>Body</h4>
        <pre className="dense-row-pre dense-row-pre-wrap memory-record-body">{record.body}</pre>
      </section>

      <section>
        <h4>Frontmatter</h4>
        <RawJsonDetails data={record.frontmatter} />
      </section>

      <section>
        <h4>Audit Log</h4>
        <div className="stack-list">
          {auditLog.map((entry) => (
            <div className="overview-metric-row" key={entry.label}>
              <span>{entry.label}</span>
              <strong>{String(entry.value ?? '-')}</strong>
            </div>
          ))}
          {auditLog.length === 0 && <p className="muted">No audit metadata recorded.</p>}
        </div>
      </section>

      <section>
        <h4>Related Links</h4>
        <div className="button-row">
          {relatedLinks.map((link) => (
            <span className="muted-badge" key={link}>{link}</span>
          ))}
          {relatedLinks.length === 0 && <p className="muted">No linked memories found.</p>}
        </div>
      </section>
    </article>
  )
}
