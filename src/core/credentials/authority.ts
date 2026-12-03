import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  CoreAuthError, CORE_SCOPES, CREDENTIAL_TTL_MS, ENROLLMENT_TTL_MS,
  type CoreActor, type CoreCredential, type CorePrincipal, type CoreScope,
  type CredentialStore, type CredentialTransaction, type CurrentActorPolicy, type CoreMaterializationEvidence, type CoreClaimRecoveryEvidence
} from './types.js'

export function credentialDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function newSecret(): string { return randomBytes(32).toString('base64url') }
function validSecret(secret: string): boolean { return /^[A-Za-z0-9_-]{43}$/.test(secret) }
function deny(): never { throw new CoreAuthError('authentication_required') }

function validateActor(actor: CoreActor, installationId: string): void {
  if (actor.installationId !== installationId || !actor.agentId || !actor.runtimeSessionId || !actor.workspaceId || !actor.namespace || !actor.family || !Number.isSafeInteger(actor.generation) || actor.generation < 1) {
    throw new CoreAuthError('enrollment_denied')
  }
}

function validCredentialRecord(credential: CoreCredential): boolean {
  return typeof credential.id === 'string' && /^[a-f0-9]{64}$/.test(credential.tokenHash) &&
    Number.isSafeInteger(credential.installationGeneration) && credential.installationGeneration > 0 &&
    (credential.state === 'pending' || credential.state === 'active') &&
    Number.isFinite(credential.issuedAt) && Number.isFinite(credential.expiresAt) &&
    credential.expiresAt > credential.issuedAt && credential.expiresAt - credential.issuedAt <= CREDENTIAL_TTL_MS &&
    (credential.revokedAt === null || Number.isFinite(credential.revokedAt)) &&
    Number.isSafeInteger(credential.bindingGeneration) && credential.bindingGeneration >= 0 &&
    (credential.transportId === null || typeof credential.transportId === 'string' && credential.transportId.length > 0) &&
    Array.isArray(credential.scopes) && credential.scopes.length > 0 && credential.scopes.every(scope => CORE_SCOPES.includes(scope)) &&
    Boolean(credential.issuerPermissions) && typeof credential.issuerPermissions.createActor === 'boolean' && typeof credential.issuerPermissions.takeover === 'boolean' &&
    Array.isArray(credential.roleCeiling) && credential.roleCeiling.length > 0 && credential.roleCeiling.every(role => typeof role === 'string' && role !== 'lead')
}

// This object belongs to the private issuer/host process, never an MCP tool closure.
// The caller must already authenticate the operator/launcher at the private IPC boundary.
export class CoreCredentialAuthority {
  constructor(
    private readonly store: CredentialStore,
    readonly installationId: string,
    private readonly now: () => number = Date.now
  ) {}

  assertExternalHostFence(): void {
    if (!this.store.hostFenceConfigured) throw new CoreAuthError('policy_denied')
  }

  async prepareEnrollment(input: { actor: CoreActor; scopes: CoreScope[]; roleCeiling: string[]; issuer: string; permissions?: { createActor: boolean; takeover: boolean } }): Promise<{ enrollmentId: string; secret: string }> {
    validateActor(input.actor, this.installationId)
    if (!input.issuer || !input.scopes.length || input.scopes.some(scope => !CORE_SCOPES.includes(scope)) || !input.roleCeiling.length || input.roleCeiling.includes('lead')) {
      // v1 does not issue lead/operator credentials. A future lead profile needs independent review.
      throw new CoreAuthError('enrollment_denied')
    }
    const secret = newSecret()
    const id = randomUUID()
    const now = this.now()
    await this.store.transaction(async tx => {
      const existing = await tx.getActor(input.actor.agentId)
      if (existing && (existing.installationId !== input.actor.installationId || existing.workspaceId !== input.actor.workspaceId || existing.namespace !== input.actor.namespace || existing.family !== input.actor.family || input.actor.generation !== existing.generation + 1)) {
        throw new CoreAuthError('enrollment_denied')
      }
      if (!existing && input.actor.generation !== 1) throw new CoreAuthError('enrollment_denied')
      await tx.putEnrollment({ id, installationGeneration: tx.installationGeneration, tokenHash: credentialDigest(secret), actor: { ...input.actor, mode: 'core-credential' }, scopes: [...new Set(input.scopes)], roleCeiling: [...new Set(input.roleCeiling)], issuedAt: now, expiresAt: now + ENROLLMENT_TTL_MS, consumedAt: null, issuer: input.issuer, permissions: { createActor: input.permissions?.createActor === true, takeover: input.permissions?.takeover === true } })
      await tx.audit({ action: 'enrollment_prepared', agentId: input.actor.agentId, enrollmentId: id, at: now })
    })
    return { enrollmentId: id, secret }
  }

  async consumeEnrollment(secret: string): Promise<{ credentialId: string; secret: string; expiresAt: number }> {
    if (!validSecret(secret)) throw new CoreAuthError('enrollment_denied')
    return this.store.transaction(async tx => {
      const enrollment = await tx.getEnrollment(credentialDigest(secret))
      const now = this.now()
      if (!enrollment || enrollment.installationGeneration !== tx.installationGeneration || enrollment.consumedAt !== null || enrollment.expiresAt <= now || enrollment.actor.installationId !== this.installationId) throw new CoreAuthError('enrollment_denied')
      const existing = await tx.getActor(enrollment.actor.agentId)
      if (existing ? enrollment.actor.generation !== existing.generation + 1 : enrollment.actor.generation !== 1) throw new CoreAuthError('enrollment_denied')
      const token = newSecret()
      const credential: CoreCredential = {
        id: randomUUID(), installationGeneration: tx.installationGeneration, state: 'pending', tokenHash: credentialDigest(token), actor: { ...enrollment.actor },
        scopes: [...enrollment.scopes], roleCeiling: [...enrollment.roleCeiling],
        issuedAt: now, expiresAt: now + CREDENTIAL_TTL_MS, revokedAt: null,
        enrollmentId: enrollment.id, predecessorId: null, issuerPermissions: { ...enrollment.permissions }, transportId: null, bindingGeneration: 0
      }
      await tx.putCredential(credential)
      await tx.putEnrollment({ ...enrollment, consumedAt: now })
      await tx.audit({ action: 'credential_issued', agentId: credential.actor.agentId, credentialId: credential.id, enrollmentId: enrollment.id, generation: credential.actor.generation, at: now })
      return { credentialId: credential.id, secret: token, expiresAt: credential.expiresAt }
    })
  }

  // Private issuer activates only after the pending secret has been durably
  // delivered. Activation and logical-session materialization share one tx.
  // A lost delivery leaves the old generation active; no grace accepts both.
  async activateCredential(credentialId: string, materialize: (tx: CredentialTransaction, credential: Readonly<CoreCredential>) => Promise<void | CoreMaterializationEvidence>): Promise<void> {
    await this.store.transaction(async tx => {
      const credential = await tx.getCredentialById(credentialId)
      if (!credential || !validCredentialRecord(credential) || credential.installationGeneration !== tx.installationGeneration || !credential.actor || credential.state !== 'pending' || credential.revokedAt !== null || credential.expiresAt <= this.now() || credential.actor.installationId !== this.installationId) throw new CoreAuthError('enrollment_denied')
      const existing = await tx.getActor(credential.actor.agentId)
      if (existing ? credential.actor.generation !== existing.generation + 1 : credential.actor.generation !== 1) throw new CoreAuthError('enrollment_denied')
      const nextActor: CoreActor = { ...credential.actor }
      if (existing?.lastClaimRecovery) nextActor.lastClaimRecovery = structuredClone(existing.lastClaimRecovery)
      // S1 recovery is a fresh requirement computed by the authority, never a
      // caller-supplied exemption. Renewal cannot clear an outstanding fence.
      delete nextActor.previousRuntimeSessionId
      delete nextActor.claimRecoveryRequired
      if (existing && existing.runtimeSessionId !== nextActor.runtimeSessionId) {
        nextActor.previousRuntimeSessionId = existing.runtimeSessionId
        nextActor.claimRecoveryRequired = true
      } else if (existing?.claimRecoveryRequired) {
        nextActor.previousRuntimeSessionId = existing.previousRuntimeSessionId
        nextActor.claimRecoveryRequired = true
      }
      const active: CoreCredential = { ...credential, actor: nextActor, state: 'active' }
      const evidence = await materialize(tx, Object.freeze({ ...active, actor: Object.freeze({ ...nextActor }) }))
      // First enrollment of an existing legacy actor may have no registry actor
      // yet. Its locked session provenance still fences successor claims (S1).
      if (evidence?.previousRuntimeSessionId && evidence.previousRuntimeSessionId !== nextActor.runtimeSessionId) {
        nextActor.previousRuntimeSessionId = evidence.previousRuntimeSessionId
        nextActor.claimRecoveryRequired = true
      }
      await tx.putActor(nextActor)
      await tx.putCredential(active)
      await tx.audit({ action: 'credential_activated', credentialId, agentId: nextActor.agentId, generation: nextActor.generation, at: this.now() })
    })
  }

  private async authenticate(tx: CredentialTransaction, secret: string): Promise<CoreCredential> {
    if (!validSecret(secret)) deny()
    const credential = await tx.getCredential(credentialDigest(secret))
    if (!credential || !validCredentialRecord(credential) || credential.installationGeneration !== tx.installationGeneration || credential.state !== 'active' || !credential.actor || credential.actor.installationId !== this.installationId || credential.revokedAt !== null || credential.expiresAt <= this.now()) deny()
    try { validateActor(credential.actor, this.installationId) } catch { deny() }
    const actor = await tx.getActor(credential.actor.agentId)
    if (!actor || actor.installationId !== this.installationId || actor.agentId !== credential.actor.agentId || actor.mode !== 'core-credential' || actor.generation !== credential.actor.generation || actor.runtimeSessionId !== credential.actor.runtimeSessionId || actor.workspaceId !== credential.actor.workspaceId || actor.namespace !== credential.actor.namespace || actor.family !== credential.actor.family) deny()
    return credential
  }

  async bind(secret: string, input: { transportId: string; previousTransportId: string | null; expectedGeneration: number }, bindSession?: (tx: CredentialTransaction, credential: Readonly<CoreCredential>, previousTransportId: string | null) => Promise<void>): Promise<number> {
    if (!input.transportId || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) throw new CoreAuthError('binding_conflict')
    return this.store.transaction(async tx => {
      const credential = await this.authenticate(tx, secret)
      if (credential.bindingGeneration !== input.expectedGeneration || credential.transportId !== input.previousTransportId) throw new CoreAuthError('binding_conflict')
      const generation = credential.bindingGeneration + 1
      const bound = { ...credential, transportId: input.transportId, bindingGeneration: generation }
      await bindSession?.(tx, bound, input.previousTransportId)
      if (credential.expiresAt <= this.now()) deny()
      await tx.putCredential(bound)
      await tx.audit({ action: 'transport_bound', agentId: credential.actor.agentId, credentialId: credential.id, generation, at: this.now() })
      return generation
    })
  }

  assertDisclosureCurrent(tx: CredentialTransaction, principal: CorePrincipal): void {
    tx.assertExternalFenceCurrent()
    if (principal.actor.installationId !== this.installationId || principal.credentialExpiresAt <= this.now()) deny()
  }

  async withRequest<T>(input: { secret: string; transportId: string; bindingGeneration: number; scope?: CoreScope }, policy: (tx: CredentialTransaction, actor: CoreActor) => Promise<CurrentActorPolicy>, operation: (tx: CredentialTransaction, principal: CorePrincipal) => Promise<T>): Promise<T> {
    return this.store.transaction(async tx => {
      const credential = await this.authenticate(tx, input.secret)
      if (credential.transportId !== input.transportId || credential.bindingGeneration !== input.bindingGeneration) deny()
      if (input.scope && !credential.scopes.includes(input.scope)) throw new CoreAuthError('scope_denied')
      const current = await policy(tx, credential.actor)
      if (!current.active || !current.familyEnabled || !current.workspaceAvailable || current.agentId !== credential.actor.agentId || current.runtimeSessionId !== credential.actor.runtimeSessionId || current.workspaceId !== credential.actor.workspaceId || current.namespace !== credential.actor.namespace || current.family !== credential.actor.family) throw new CoreAuthError('policy_denied')
      const roles = current.roles.filter(role => credential.roleCeiling.includes(role))
      if (!roles.length) throw new CoreAuthError('policy_denied')
      if (input.scope === 'review:write' && !roles.includes('reviewer')) throw new CoreAuthError('policy_denied')
      if (input.scope === 'qa:write' && !roles.includes('qa')) throw new CoreAuthError('policy_denied')
      const actor = await tx.getActor(credential.actor.agentId)
      if (!actor) deny()
      if (actor.claimRecoveryRequired && input.scope && ['task:write', 'review:write', 'qa:write'].includes(input.scope)) throw new CoreAuthError('policy_denied')
      const principal: CorePrincipal = Object.freeze({ credentialId: credential.id, credentialExpiresAt: credential.expiresAt, actor: Object.freeze({ ...actor }), scopes: Object.freeze([...credential.scopes]), roles: Object.freeze(roles), roleCeiling: Object.freeze([...credential.roleCeiling]), transportId: input.transportId, bindingGeneration: credential.bindingGeneration })
      const result = await operation(tx, principal)
      // Detect clock expiry during long work. The store rolls back all transactional DB effects.
      if (credential.expiresAt <= this.now()) deny()
      return result
    }, 'request')
  }

  // No renew/refresh method exists. A new private enrollment advances actor generation,
  // invalidating every predecessor atomically. The adapter must stop on ambiguous delivery.
  // Private issuer-only global fence. The trusted host persists its independent
  // rollback fence before registry COMMIT; an ambiguous failure is never reported
  // as confirmed revocation. Existing actor/session/claim provenance is retained.
  async revokeInstallation(persistHostFence: (next: number) => Promise<void>): Promise<number> {
    return this.store.transaction(async tx => {
      const next = tx.installationGeneration + 1
      if (!Number.isSafeInteger(next)) throw new CoreAuthError('enrollment_denied')
      await persistHostFence(next)
      await tx.advanceInstallationGeneration(next)
      await tx.audit({ action: 'installation_credentials_revoked', generation: next, at: this.now() })
      return next
    })
  }

  async revoke(input: { credentialId?: string; agentId?: string }): Promise<void> {
    if (Boolean(input.credentialId) === Boolean(input.agentId)) throw new CoreAuthError('enrollment_denied')
    await this.store.transaction(async tx => {
      const now = this.now()
      if (input.credentialId) {
        const credential = await tx.getCredentialById(input.credentialId)
        if (credential) {
          await tx.putCredential({ ...credential, revokedAt: now, transportId: null, bindingGeneration: credential.bindingGeneration + 1 })
          await tx.audit({ action: 'credential_revoked', credentialId: credential.id, agentId: credential.actor.agentId, at: now })
        }
      } else if (input.agentId) {
        const actor = await tx.getActor(input.agentId)
        if (actor) {
          await tx.putActor({ ...actor, generation: actor.generation + 1 })
          await tx.audit({ action: 'actor_credentials_revoked', agentId: actor.agentId, generation: actor.generation + 1, at: now })
        }
      }
    })
  }

  // Private issuer operation only. The callback must recover individually authorized
  // claims on tx, without changing task phase/candidate/evidence/attribution.
  // There is deliberately no model-facing tool for clearing this fence.
  async recoverClaims(agentId: string, recover: (tx: CredentialTransaction, actor: Readonly<CoreActor>) => Promise<CoreClaimRecoveryEvidence>): Promise<void> {
    await this.store.transaction(async tx => {
      const actor = await tx.getActor(agentId)
      this.assertClaimRecoveryActor(actor)
      const evidence = await recover(tx, Object.freeze({ ...actor }))
      if (!evidence || !/^[0-9a-f-]{36}$/.test(evidence.recoveryId) || !/^[a-f0-9]{64}$/.test(evidence.manifestHash) || !Number.isSafeInteger(evidence.claimCount) || evidence.claimCount < 0 || evidence.installationGeneration !== tx.installationGeneration || evidence.actorGeneration !== actor.generation || evidence.fromRuntimeSessionId !== actor.previousRuntimeSessionId || evidence.toRuntimeSessionId !== actor.runtimeSessionId) throw new CoreAuthError('policy_denied')
      await tx.putActor({ ...actor, claimRecoveryRequired: false, lastClaimRecovery: { ...evidence, recoveredAt: this.now() } })
      await tx.audit({ action: 'claims_explicitly_recovered', agentId, generation: actor.generation, at: this.now() })
    })
  }

  // Private receipt inspection also works after a lost COMMIT response, when the
  // recovery fence may already be clear. It grants no model execution authority.
  async claimRecoveryStatus(agentId: string): Promise<{ installationGeneration: number; actor: CoreActor }> {
    return this.store.transaction(async tx => {
      const actor = await tx.getActor(agentId)
      if (!actor || actor.installationId !== this.installationId || actor.mode !== 'core-credential') throw new CoreAuthError('policy_denied')
      return { installationGeneration: tx.installationGeneration, actor: structuredClone(actor) }
    })
  }

  // Private inspection does not clear the fence. The returned snapshot must be
  // separately approved over the private issuer channel and matched afresh by
  // recoverClaims. No model tool can reach either authority port.
  async inspectClaimRecovery<T>(agentId: string, inspect: (tx: CredentialTransaction, actor: Readonly<CoreActor>) => Promise<T>): Promise<T> {
    return this.store.transaction(async tx => {
      const actor = await tx.getActor(agentId)
      this.assertClaimRecoveryActor(actor)
      return inspect(tx, Object.freeze({ ...actor }))
    })
  }

  private assertClaimRecoveryActor(actor: CoreActor | null): asserts actor is CoreActor {
    if (!actor || actor.installationId !== this.installationId || actor.mode !== 'core-credential' || !actor.claimRecoveryRequired || !actor.previousRuntimeSessionId || actor.previousRuntimeSessionId === actor.runtimeSessionId) throw new CoreAuthError('policy_denied')
  }
}
