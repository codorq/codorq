// channel-state holds one presence record per session (<family>-<sessionId>.json) beside files that
// are not presence claims: the reconcile diagnostics artifact, each daemon's <key>.<role>.live.json,
// and the claude-model-<sessionId>.json marker older model-sync builds wrote there. Read as claims,
// that marker gave every synced Claude agent a second claim and made it duplicate_identity (task
// b45211a8), so only real presence records count. Mirrored in scripts/lib/channel-state-prune.mjs.
export function isPresenceClaimFileName(name: string): boolean {
  return name.endsWith('.json') &&
    name !== 'binding-diagnostics.json' &&
    !name.endsWith('.live.json') &&
    !name.startsWith('claude-model-')
}
