import { fstatSync, readSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { credentialDigest, CoreCredentialAuthority } from './authority.js'
import { readPrivateCredential, writePrivateCredential, assertPrivateDirectory } from './private-files.js'
import { CoreAuthError, type CoreCredential, type CredentialTransaction, type CoreMaterializationEvidence } from './types.js'
import { coreAdapterUrl } from './loopback-endpoint.js'
import { readCoreHostState } from './host-state.js'
import { canonicalHash } from './canonical-json.js'
import { CORE_CLAIM_MANIFEST_MAX_BYTES, PostgresCoreClaimRecovery } from './claim-recovery.js'

const secretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const idSchema = z.string().min(1).max(200)
const actorSchema = z.object({ installationId: idSchema, workspaceId: idSchema, namespace: idSchema, agentId: idSchema, runtimeSessionId: idSchema, family: z.enum(['codex', 'claude', 'antigravity', 'opencode']), generation: z.number().int().positive() }).strict()
const prepareSchema = z.object({ operation: z.literal('prepare'), capability: secretSchema, actor: actorSchema, scopes: z.array(z.enum(['work:read', 'task:write', 'memory:read', 'memory:write', 'review:write', 'qa:write', 'channel:read', 'channel:write', 'continuation:write', 'self:write'])).min(1), roleCeiling: z.array(z.enum(['dev', 'frontend_dev', 'backend_dev', 'maintenance_dev', 'docs_dev', 'reviewer', 'qa'])).min(1), permissions: z.object({ createActor: z.boolean(), takeover: z.boolean() }).strict() }).strict()
const issueSchema = z.object({ operation: z.literal('issue'), capability: secretSchema, enrollmentSecret: secretSchema }).strict()
const revokeSchema = z.object({ operation: z.literal('revoke'), capability: secretSchema, credentialId: idSchema.optional(), agentId: idSchema.optional() }).strict().refine(value => Boolean(value.credentialId) !== Boolean(value.agentId))
const inspectClaimsSchema = z.object({ operation: z.literal('inspect-claims'), capability: secretSchema, agentId: idSchema }).strict()
const recoverClaimsSchema = z.object({ operation: z.literal('recover-claims'), capability: secretSchema, agentId: idSchema, recoveryId: z.string().uuid(), manifestHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const claimStatusSchema = recoverClaimsSchema.extend({ operation: z.literal('claim-recovery-status') })
const requestSchema = z.union([prepareSchema, issueSchema, revokeSchema, inspectClaimsSchema, recoverClaimsSchema, claimStatusSchema])
export type PrivateIssuerRequest = z.infer<typeof requestSchema>

export interface PrivateOperatorConfig {
  installationId: string
  issuerId: string
  capabilityHash: string
  credentialDirectory: string
  serverUrl: string
}

// Private authority/consumer startup is independent of legacy admission. A
// required-auth installation must still be administrable through its inherited
// private capability; this does not reopen legacy handlers or pending repair.
export interface PrivateCoreHostDiscovery {
  format: 1
  minimumReader: 1
  requireCredentials: boolean
  installationId: string
  hostFenceFile: string
  hostDir: string
}
// Locator only: no host fence/generation read or authority decision.
export function discoverPrivateCoreHost(dataDir: string): PrivateCoreHostDiscovery {
  try {
    const marker = z.object({ format: z.literal(1), minimumReader: z.literal(1), requireCredentials: z.boolean(), installationId: idSchema, hostFenceFile: z.string() }).strict().parse(readPrivateCredential(join(dataDir, 'core-auth', 'reader.json')))
    if (!isAbsolute(marker.hostFenceFile)) throw new Error()
    const outside = relative(dataDir, marker.hostFenceFile)
    if (outside !== '..' && !outside.startsWith(`..${sep}`) && !isAbsolute(outside)) throw new Error()
    return { ...marker, hostDir: dirname(marker.hostFenceFile) }
  } catch { throw new CoreAuthError('enrollment_denied') }
}
export function readPrivateCoreHostPolicy(dataDir: string): { installationId: string; generation: number; hostFenceFile: string; readHostGeneration(): number } {
  try {
    const marker = discoverPrivateCoreHost(dataDir)
    const readHostGeneration = () => {
      const host = readCoreHostState(marker.hostFenceFile, marker.installationId)
      if (host.status !== 'active' || host.requireCredentials !== marker.requireCredentials) throw new CoreAuthError('enrollment_denied')
      return host.generation
    }
    return { installationId: marker.installationId, generation: readHostGeneration(), hostFenceFile: marker.hostFenceFile, readHostGeneration }
  } catch { throw new CoreAuthError('enrollment_denied') }
}

export function readPrivateOperatorConfigAt(dataDir: string, hostDir: string, installationId: string): PrivateOperatorConfig {
  try {
    if (!isAbsolute(hostDir)) throw new Error()
    const root = relative(dataDir, hostDir)
    if (root !== '..' && !root.startsWith(`..${sep}`) && !isAbsolute(root)) throw new Error()
    const config = z.object({ installationId: idSchema, issuerId: idSchema, capabilityHash: z.string().regex(/^[a-f0-9]{64}$/), credentialDirectory: z.string().min(1), serverUrl: z.string().url() }).strict().parse(readPrivateCredential(join(hostDir, 'operator.json')))
    if (config.installationId !== installationId || !isAbsolute(config.credentialDirectory)) throw new Error()
    const path = relative(dataDir, config.credentialDirectory)
    if (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)) throw new Error()
    assertPrivateDirectory(config.credentialDirectory)
    coreAdapterUrl(config.serverUrl)
    return config
  } catch { throw new CoreAuthError('enrollment_denied') }
}
export function readPrivateOperatorConfig(dataDir: string): PrivateOperatorConfig {
  const policy = readPrivateCoreHostPolicy(dataDir)
  return readPrivateOperatorConfigAt(dataDir, dirname(policy.hostFenceFile), policy.installationId)
}

// The launcher passes an inherited descriptor, never a secret-valued argv/env
// flag. Bound memory and reject a terminal, socket or foreign/public file.
export function readPrivateIssuerDescriptor(fd: number): unknown {
  if (!Number.isInteger(fd) || fd < 3 || fd > 1024 || !process.getuid) throw new CoreAuthError('enrollment_denied')
  const stat = fstatSync(fd)
  if (stat.uid !== process.getuid() || !(stat.isFile() || stat.isFIFO()) || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.isFile() && stat.size > 16_384) throw new CoreAuthError('enrollment_denied')
  const buffer = Buffer.alloc(16_385)
  let size = 0
  while (size < buffer.length) {
    const count = readSync(fd, buffer, size, buffer.length - size, null)
    if (!count) break
    size += count
  }
  if (size > 16_384) throw new CoreAuthError('enrollment_denied')
  try { return JSON.parse(buffer.subarray(0, size).toString('utf8')) } catch { throw new CoreAuthError('enrollment_denied') }
}

export function authenticatePrivateIssuerRequest(raw: unknown, config: PrivateOperatorConfig): PrivateIssuerRequest {
  const parsed = requestSchema.safeParse(raw)
  if (!parsed.success || !/^[a-f0-9]{64}$/.test(config.capabilityHash)) throw new CoreAuthError('enrollment_denied')
  if (!timingSafeEqual(Buffer.from(credentialDigest(parsed.data.capability), 'hex'), Buffer.from(config.capabilityHash, 'hex'))) throw new CoreAuthError('enrollment_denied')
  if (parsed.data.operation === 'prepare' && parsed.data.actor.installationId !== config.installationId) throw new CoreAuthError('enrollment_denied')
  return parsed.data
}

export interface PrivateIssuerReceipt {
  operation: 'prepare' | 'issue' | 'revoke' | 'inspect-claims' | 'recover-claims' | 'claim-recovery-status'
  credentialId?: string
  enrollmentId?: string
  privateFile?: string
  expiresAt?: number
  recoveryId?: string
  manifestHash?: string
  claimCount?: number
  matchedReceipt?: boolean
  claimRecoveryRequired?: boolean
  actorGeneration?: number
  installationGeneration?: number
}

export class PrivateClaimRecoveryUnverifiedError extends Error {
  constructor() { super('private_claim_recovery_unverified: inspect private authority state before retrying') }
}

export class PrivateIssuerDeliveryError extends Error {
  constructor(readonly credentialId: string, readonly revocationConfirmed: boolean) {
    super(`private_issuer_delivery_failed: credential ${credentialId}; revocation ${revocationConfirmed ? 'confirmed' : 'unverified; operator recovery required'}`)
  }
}

export class PrivateCredentialIssuer {
  constructor(
    private readonly authority: CoreCredentialAuthority,
    private readonly config: PrivateOperatorConfig,
    private readonly materialize: (tx: CredentialTransaction, credential: Readonly<CoreCredential>) => Promise<void | CoreMaterializationEvidence>
  ) {}

  async execute(raw: unknown): Promise<PrivateIssuerReceipt> {
    const request = authenticatePrivateIssuerRequest(raw, this.config)
    if (request.operation === 'inspect-claims' || request.operation === 'recover-claims' || request.operation === 'claim-recovery-status') {
      // The authenticated descriptor supplies only a public recovery ID/hash.
      // Scope/session/individual task approvals come from the owner-private
      // manifest, then must match the complete authoritative set in one tx.
      try {
        if (request.operation === 'claim-recovery-status') {
          const current = await this.authority.claimRecoveryStatus(request.agentId)
          const prior = current.actor.lastClaimRecovery
          const matchedReceipt = prior?.recoveryId === request.recoveryId && prior.manifestHash === request.manifestHash
          return { operation: 'claim-recovery-status', recoveryId: request.recoveryId, manifestHash: request.manifestHash, matchedReceipt, claimRecoveryRequired: current.actor.claimRecoveryRequired === true, actorGeneration: current.actor.generation, installationGeneration: current.installationGeneration, ...(matchedReceipt ? { claimCount: prior.claimCount } : {}) }
        }
        const recovery = new PostgresCoreClaimRecovery(this.authority)
        if (request.operation === 'inspect-claims') {
          const manifest = await recovery.inspect(request.agentId)
          const privateFile = join(this.config.credentialDirectory, `claim-recovery-${manifest.recoveryId}.json`)
          if (Buffer.byteLength(JSON.stringify(manifest)) > CORE_CLAIM_MANIFEST_MAX_BYTES) throw new CoreAuthError('policy_denied')
          writePrivateCredential(privateFile, manifest)
          return { operation: 'inspect-claims', privateFile, recoveryId: manifest.recoveryId, manifestHash: canonicalHash(manifest), claimCount: manifest.claims.length, expiresAt: manifest.expiresAt }
        }
        const privateFile = join(this.config.credentialDirectory, `claim-recovery-${request.recoveryId}.json`)
        const manifest = readPrivateCredential(privateFile, CORE_CLAIM_MANIFEST_MAX_BYTES) as { recoveryId?: string; actor?: { agentId?: string } }
        if (manifest.recoveryId !== request.recoveryId || manifest.actor?.agentId !== request.agentId) throw new CoreAuthError('policy_denied')
        const claimCount = await recovery.recover(manifest, request.manifestHash)
        return { operation: 'recover-claims', recoveryId: request.recoveryId, manifestHash: request.manifestHash, claimCount }
      } catch {
        // A lost COMMIT response can mean recovery already committed. Do not
        // report rollback, expose SQL/file contents or blindly repeat recovery.
        throw new PrivateClaimRecoveryUnverifiedError()
      }
    }
    if (request.operation === 'prepare') {
      const grant = await this.authority.prepareEnrollment({ actor: { ...request.actor, mode: 'core-credential' }, scopes: request.scopes, roleCeiling: request.roleCeiling, permissions: request.permissions, issuer: this.config.issuerId })
      const privateFile = join(this.config.credentialDirectory, `enrollment-${grant.enrollmentId}.json`)
      writePrivateCredential(privateFile, grant)
      return { operation: 'prepare', enrollmentId: grant.enrollmentId, privateFile }
    }
    if (request.operation === 'revoke') {
      await this.authority.revoke(request)
      return { operation: 'revoke' }
    }
    const credential = await this.authority.consumeEnrollment(request.enrollmentSecret)
    const privateFile = join(this.config.credentialDirectory, `credential-${credential.credentialId}.json`)
    try {
      writePrivateCredential(privateFile, { ...credential, serverUrl: this.config.serverUrl, state: 'pending' })
      await this.authority.activateCredential(credential.credentialId, this.materialize)
      writePrivateCredential(privateFile, { ...credential, serverUrl: this.config.serverUrl, state: 'active' })
    } catch {
      let revocationConfirmed = false
      try {
        await this.authority.revoke({ credentialId: credential.credentialId })
        revocationConfirmed = true
        writePrivateCredential(privateFile, { credentialId: credential.credentialId, state: 'revoked' })
      } catch { /* The public receipt reports uncertainty; never imply revocation. */ }
      throw new PrivateIssuerDeliveryError(credential.credentialId, revocationConfirmed)
    }
    // The public receipt contains a path and ID only; the raw secret remains
    // confined to the private host file and never a tool, prompt or stdout.
    return { operation: 'issue', credentialId: credential.credentialId, expiresAt: credential.expiresAt, privateFile }
  }
}
