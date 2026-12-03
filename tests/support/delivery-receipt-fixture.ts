import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FIXTURE_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
}

export interface DeliveryRepo {
  repo: string
  base: string
  commit: string
  git(...args: string[]): string
  cleanup(): void
}

// A throwaway Git repository used as the workspace path: main is base -> candidate, and the local
// origin/main tracking ref already shows the candidate pushed, so a lead's tested -> done close can
// present a receipt whose target, ancestry and push the runtime re-checks.
export function createDeliveryRepo(): DeliveryRepo {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-delivery-')))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...FIXTURE_GIT_IDENTITY } }).trim()
  const commit = (message: string) => {
    git('commit', '-q', '--allow-empty', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  const base = commit('base')
  const candidate = commit('candidate')
  git('update-ref', 'refs/remotes/origin/main', candidate)
  return { repo, base, commit: candidate, git, cleanup: () => rmSync(repo, { recursive: true, force: true }) }
}

export function deliveryEvidence(delivery: DeliveryRepo, commit = delivery.commit): Record<string, unknown> {
  return { evidence: { branch: 'feat/delivery', commit } }
}

export function deliveryReceiptMetadata(
  delivery: DeliveryRepo,
  qaResultId: string,
  leadId: string,
  overrides: { targetCommit?: string } = {}
): Record<string, unknown> {
  const targetCommit = overrides.targetCommit ?? delivery.commit
  return {
    deliveryReceipt: {
      candidate: { commit: delivery.commit, qaResultId },
      integration: { targetRef: 'main', targetCommit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: targetCommit },
      ci: { state: 'passed', runRefs: ['ci-run-1'], commit: targetCommit },
      cleanup: { state: 'no_worktree', reason: 'test fixture without a task worktree', approvedBy: leadId }
    }
  }
}

export const LANE_CLAIM = { deliveryReceipt: { integration: { state: 'in_progress' } } }
