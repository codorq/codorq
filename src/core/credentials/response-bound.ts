import { CoreAuthError } from './types.js'

// Fixed host limit, independent of legacy file-cache/environment settings.
// Existing compact/detail, list limits and memory line ranges remain the way to
// narrow a read. No unowned file or bearer-readable response cache is created.
export const CORE_MAX_RESULT_BYTES = 1024 * 1024

export class CoreResponseTooLargeError extends CoreAuthError {
  constructor() { super('policy_denied'); this.message = 'core_response_too_large' }
}

// Snapshot before COMMIT: later observers or reused handler objects cannot grow
// a result after the size check. Refuse a non-JSON payload rather than echoing an
// arbitrary serializer/SDK/DB exception. Size counts serialized UTF-8 bytes.
export function boundedCoreResponse<T>(value: T): T {
  if (value === undefined) return value
  let serialized: string | undefined
  try { serialized = JSON.stringify(value) } catch { throw new CoreAuthError('policy_denied') }
  if (serialized === undefined) throw new CoreAuthError('policy_denied')
  if (Buffer.byteLength(serialized, 'utf8') > CORE_MAX_RESULT_BYTES) throw new CoreResponseTooLargeError()
  return JSON.parse(serialized) as T
}
