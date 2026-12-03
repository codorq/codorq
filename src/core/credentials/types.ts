// Host-only contracts. Never serialize a CredentialSecret through an MCP result.
export const CORE_AUTH_FORMAT = 1
export const CORE_HTTP_AUTH_MODE = 'core-credential-v1'
export const ENROLLMENT_TTL_MS = 60_000
export const CREDENTIAL_TTL_MS = 8 * 60 * 60 * 1000

export type CoreDenialReason = 'authentication_required' | 'policy_denied' | 'scope_denied' | 'binding_conflict' | 'enrollment_denied' | 'internal_failure'

export function coreDenialReason(error: unknown): CoreDenialReason {
  return error instanceof CoreAuthError && error.code !== 'credential_feature_incomplete' ? error.code : 'internal_failure'
}

export type CoreScope = 'work:read' | 'task:write' | 'memory:read' | 'memory:write' | 'review:write' | 'qa:write' | 'channel:read' | 'channel:write' | 'continuation:write' | 'self:write'
export const CORE_SCOPES: readonly CoreScope[] = ['work:read', 'task:write', 'memory:read', 'memory:write', 'review:write', 'qa:write', 'channel:read', 'channel:write', 'continuation:write', 'self:write']

export interface CoreActor {
  installationId: string
  workspaceId: string
  namespace: string
  agentId: string
  runtimeSessionId: string
  family: string
  generation: number
  mode: 'legacy-pane' | 'core-credential'
  previousRuntimeSessionId?: string
  claimRecoveryRequired?: boolean
  lastClaimRecovery?: CoreClaimRecoveryEvidence & { recoveredAt: number }
}

export interface CoreClaimRecoveryEvidence {
  recoveryId: string
  manifestHash: string
  claimCount: number
  installationGeneration: number
  actorGeneration: number
  fromRuntimeSessionId: string
  toRuntimeSessionId: string
}

export interface Enrollment {
  id: string
  installationGeneration: number
  tokenHash: string
  actor: CoreActor
  scopes: CoreScope[]
  roleCeiling: string[]
  issuedAt: number
  expiresAt: number
  consumedAt: number | null
  issuer: string
  permissions: { createActor: boolean; takeover: boolean }
}

export interface CoreCredential {
  id: string
  installationGeneration: number
  state: 'pending' | 'active'
  tokenHash: string
  actor: CoreActor
  scopes: CoreScope[]
  roleCeiling: string[]
  issuedAt: number
  expiresAt: number
  revokedAt: number | null
  enrollmentId: string
  predecessorId: string | null
  issuerPermissions: { createActor: boolean; takeover: boolean }
  transportId: string | null
  bindingGeneration: number
}

export interface CorePrincipal {
  credentialId: string
  credentialExpiresAt: number
  actor: Readonly<CoreActor>
  scopes: readonly CoreScope[]
  roles: readonly string[]
  roleCeiling: readonly string[]
  transportId: string
  bindingGeneration: number
}

export interface CurrentActorPolicy {
  workspaceId: string
  namespace: string
  agentId: string
  runtimeSessionId: string
  family: string
  roles: string[]
  active: boolean
  familyEnabled: boolean
  workspaceAvailable: boolean
}

export interface CoreMaterializationEvidence {
  previousRuntimeSessionId?: string
}

// One transaction owns authentication, live policy, tool DB effects and generation fencing.
// Implementations must never delegate DB writes to a different pool/connection.
export interface CredentialTransaction {
  readonly installationGeneration: number
  // Synchronous fresh host-fence read immediately before external disclosure.
  assertExternalFenceCurrent(): void
  advanceInstallationGeneration(next: number): Promise<void>
  getActor(agentId: string): Promise<CoreActor | null>
  putActor(actor: CoreActor): Promise<void>
  getEnrollment(tokenHash: string): Promise<Enrollment | null>
  putEnrollment(enrollment: Enrollment): Promise<void>
  getCredential(tokenHash: string): Promise<CoreCredential | null>
  getCredentialById(id: string): Promise<CoreCredential | null>
  putCredential(credential: CoreCredential): Promise<void>
  audit(event: { action: string; agentId?: string; credentialId?: string; enrollmentId?: string; generation?: number; at: number }): Promise<void>
}

export interface CredentialStore {
  readonly hostFenceConfigured?: boolean
  transaction<T>(operation: (tx: CredentialTransaction) => Promise<T>, mode?: 'request' | 'authority'): Promise<T>
}

export class CoreAuthError extends Error {
  constructor(readonly code: 'authentication_required' | 'policy_denied' | 'scope_denied' | 'binding_conflict' | 'enrollment_denied' | 'credential_feature_incomplete') {
    super(code)
    this.name = 'CoreAuthError'
  }
}
