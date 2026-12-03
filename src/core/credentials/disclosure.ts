// A socket/stdio enqueue is irreversible. A later SQL failure cannot roll it
// back. Fixed labels record possible disclosure without retaining payloads,
// credentials, raw errors or caller-controlled identifiers.
export class CoreOutputUncertainError extends Error {
  readonly enqueueAttempted = true
  readonly disclosure = 'possible'
  constructor(readonly reason: 'fence_or_commit_unverified' | 'transport_completion_unverified') {
    super(`core_output_${reason}: disclosure_possible`)
  }
}
