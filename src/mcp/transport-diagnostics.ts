import { createHash } from 'node:crypto'

// Correlate opaque transport handles without logging bearer values or their prefixes.
export function transportFingerprint(value: string | undefined): string | undefined {
  return value ? createHash('sha256').update(value).digest('hex') : undefined
}
