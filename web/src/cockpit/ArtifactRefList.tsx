import { useState } from 'react'

export type ArtifactRef = { label: string; path: string }

const isOpenableUrl = (path: string): boolean => /^https?:\/\//i.test(path)

/**
 * A structured deliverable reference is not just card text -- the operator must be able to act
 * on it, not just read it (task 0b7ff5cc, finding 7629b00e). Every reference gets an explicit
 * copy action; one that looks like an actual URL also gets an explicit open action. Shared
 * between the Awaiting Human card and the Inspector so the same reference behaves the same way
 * in both places.
 */
export function ArtifactRefList({ refs }: { refs: ArtifactRef[] }) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)

  if (refs.length === 0) {
    return <p className="operator-inbox-item-artifact muted">No artifact produced.</p>
  }

  const copy = async (index: number, path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      setCopiedIndex(index)
      setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 1500)
    } catch {
      // Clipboard access can be denied by the browser; the path is still visible to copy by hand.
    }
  }

  return (
    <ul className="operator-inbox-item-artifact-list muted">
      {refs.map((ref, index) => (
        <li key={index} className="artifact-ref-row">
          <span>{ref.label}: {ref.path}</span>
          <span className="artifact-ref-actions">
            <button type="button" className="link-button" onClick={() => void copy(index, ref.path)}>
              {copiedIndex === index ? 'Copied' : 'Copy'}
            </button>
            {isOpenableUrl(ref.path) && (
              <a href={ref.path} target="_blank" rel="noreferrer">Open</a>
            )}
          </span>
        </li>
      ))}
    </ul>
  )
}
