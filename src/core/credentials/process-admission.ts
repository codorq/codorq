import { resolve } from 'node:path'
import { holdCoreAdmission, type CoreAdmissionConnectionFactory, type CoreAdmissionLease } from './admission-lock.js'

export interface AdmissionDomain { dataDir: string; engine: string; target: string }
export class ProcessAdmission {
  private state: 'none' | 'acquiring' | 'held' | 'lost' | 'released' | 'failed' | 'closing' = 'none'
  private domain?: string
  private pending?: Promise<void>
  private lease?: CoreAdmissionLease
  private loss?: Error
  private failure?: unknown
  private callers = 0
  private successfulMarkers = 0
  private firstGuardFailure?: unknown
  private handlers = new Set<() => void>()
  private releasePromise?: Promise<void>
  private references = 0
  private closedSuccessfully = false

  private key(domain: AdmissionDomain): string { return JSON.stringify([resolve(domain.dataDir), domain.engine, domain.target]) }
  async acquire(domain: AdmissionDomain, factory: CoreAdmissionConnectionFactory, beforeMarker: () => void | Promise<void>): Promise<void> {
    if (domain.engine !== 'postgres') { await beforeMarker(); return }
    const key = this.key(domain)
    if (this.domain && this.domain !== key) throw new Error('core_auth_admission_domain_mismatch')
    if (this.state === 'closing' || this.state === 'released') {
      await this.releasePromise
      if (this.state === 'released' && this.closedSuccessfully) {
        this.state = 'none'
        this.lease = undefined
        this.pending = undefined
        this.releasePromise = undefined
        this.closedSuccessfully = false
        this.successfulMarkers = 0
        this.firstGuardFailure = undefined
      }
    }
    if (this.state === 'failed') throw this.failure
    this.callers++
    let guardRefused = false
    try {
      if (this.state === 'none') {
        this.domain = key
        this.state = 'acquiring'
        this.pending = (async () => {
          try {
            this.lease = await holdCoreAdmission(factory, () => {}, error => {
              this.loss = error
              if (this.state === 'held') {
                this.state = 'lost'
                for (const handler of [...this.handlers]) { try { handler() } catch {} }
              }
              // While acquiring, record failure only. No running host exists.
            })
            if (this.loss || this.state !== 'acquiring') {
              await this.lease.release()
              throw this.loss ?? new Error('core_auth_admission_required')
            }
            this.state = 'held'
          } catch (error) {
            if (this.state !== 'released') { this.state = 'failed'; this.failure = error }
            throw error
          }
        })()
      }
      if (this.state === 'acquiring') await this.pending
      this.require(domain.dataDir, domain.engine)
      try {
        await beforeMarker() // Share the lease, never the caller's guard result.
        this.require(domain.dataDir, domain.engine)
        this.successfulMarkers++
      } catch (error) {
        guardRefused = true
        this.firstGuardFailure ??= error
        throw error
      }
    } finally {
      this.callers--
      // Failed caller guards never close a common lease with another successful,
      // retained or still-starting context. Initial all-refused setup owns cleanup.
      if (guardRefused && this.callers === 0 && this.successfulMarkers === 0 &&
        this.references === 0 && this.state === 'held') {
        this.state = 'failed'
        this.failure = this.firstGuardFailure
        this.releasePromise = this.lease!.release()
        try { await this.releasePromise } catch { /* Preserve caller guard failure. */ }
      }
    }
  }
  require(dataDir: string, engine: string): void {
    if (engine !== 'postgres') return
    if (this.domain && JSON.parse(this.domain)[0] !== resolve(dataDir)) throw new Error('core_auth_admission_domain_mismatch')
    if (this.state === 'failed') throw this.failure
    if (this.state !== 'held') throw new Error(this.state === 'lost' ? 'core_auth_admission_lost' : 'core_auth_admission_required')
    this.lease!.assertOpen()
  }
  onLost(handler: () => void): () => void {
    if (this.state === 'lost') handler()
    else this.handlers.add(handler)
    return () => { this.handlers.delete(handler) }
  }
  retain(): () => Promise<void> {
    this.references++
    let closed = false
    return async () => {
      if (closed) return
      closed = true
      if (--this.references === 0) await this.release()
    }
  }
  release(): Promise<void> {
    if (this.releasePromise) return this.releasePromise
    const intentional = this.state === 'held' && !this.loss && this.failure === undefined
    if (intentional) this.state = 'closing'
    this.releasePromise = (async () => {
      try {
        await this.lease?.release()
        if (intentional) { this.closedSuccessfully = true; this.state = 'released' }
      } catch (error) {
        this.failure = error
        this.state = 'failed'
        throw error
      }
    })()
    return this.releasePromise
  }
}

// Registers BEFORE setup; add() closes late-created resources after loss and
// refuses publication. No transport/process knowledge in this pure owner module.
export function admissionSetup(owner: ProcessAdmission | undefined, dataDir: string, engine: string) {
  const resources: (() => void | Promise<void>)[] = []
  const closeFailures: unknown[] = []
  let closed = false
  let pending: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (pending) return pending
    closed = true
    unsubscribe?.()
    pending = (async () => {
      for (const resource of resources.reverse()) {
        try { await resource() } catch (error) { closeFailures.push(error) }
      }
    })()
    return pending
  }
  let unsubscribe: (() => void) | undefined
  unsubscribe = owner?.onLost(() => { void close() })
  const check = () => {
    if (closed) throw new Error('core_auth_admission_lost')
    requireAdmission(owner, dataDir, engine)
  }
  return {
    check, close,
    async closeVerified(): Promise<void> {
      await close()
      if (closeFailures.length) throw new AggregateError(closeFailures, 'core_auth_shutdown_incomplete')
    },
    async afterSetup(cleanLate: () => void | Promise<void>) {
      if (closed) {
        try { await cleanLate() } finally { throw new Error('core_auth_admission_lost') }
      }
      check()
    },
    async add(resource: () => void | Promise<void>) {
      if (closed) { await resource(); throw new Error('core_auth_admission_lost') }
      resources.push(resource)
      check()
    }
  }
}
export function requireAdmission(owner: ProcessAdmission | undefined, dataDir: string, engine: string): void {
  if (engine === 'postgres' && !owner) throw new Error('core_auth_admission_required')
  owner?.require(dataDir, engine)
}
const serviceOwners = new WeakMap<object, ProcessAdmission>()
const serviceClosers = new WeakMap<object, () => Promise<void>>()
export function bindServiceAdmission(service: object, owner: ProcessAdmission, close?: () => Promise<void>): void { serviceOwners.set(service, owner); if (close) serviceClosers.set(service, close) }
export function serviceAdmissionClose(service: object): (() => Promise<void>) | undefined { return serviceClosers.get(service) }
export function serviceAdmission(service: object): ProcessAdmission | undefined { return serviceOwners.get(service) }
