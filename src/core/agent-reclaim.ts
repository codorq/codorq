import { parseJsonObject } from './metadata-utils.js'

export { parseJsonObject }

export function withNamespace(
  metadata: Record<string, unknown> | undefined,
  namespace: string
): Record<string, unknown> {
  return { ...(metadata || {}), namespace }
}
