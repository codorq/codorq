import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const guide = readFileSync(
  join(import.meta.dirname, '..', 'docs/user/RELEASE_PLANNING_OPERATOR_GUIDE.md'),
  'utf8'
)

// Finding 8057a938: the guide used to assert "main is c84caa5 and does not contain it". True when
// written, false the instant the branch merges, and false in the damaging direction -- an operator
// told a feature is absent stops looking for it. A statement about what main contains is not
// something a document can keep true about itself, so the guide must not make one.
//
// Matching is done on a normalised copy: the source carries backticks, bold markers and hard line
// wraps, so a pattern written against the rendered claim silently matches nothing and the guard
// passes vacuously. Strip the markup and collapse whitespace first, then assert on the claim.
const plain = guide.replace(/[`*_]/g, '').replace(/\s+/g, ' ')

test('the guide asserts nothing about what main contains', () => {
  const claimsAboutMain = [
    /\bmain\b[^.]{0,80}\bdoes not contain\b/i,
    /\bmain is [0-9a-f]{7,40}\b/i,
    /\bnot (?:yet )?(?:merged|on) main\b/i,
    /\bmain\b[^.]{0,40}\bdoes not have\b/i,
    // An enumerated verb list is the wrong shape for this guard, and it let one through: the
    // rewrite fixed the Tested build section but the guide's intro still said the feature was
    // "not yet released on main", which none of the patterns above match because they only know
    // "merged" and "on". Match the SHAPE instead — a negated claim about the feature's presence in
    // main, whatever verb carries it. Bounded to a preposition before `main` so ordinary
    // prohibitions ("do not edit main", "never push to main") stay unmatched.
    /\bnot (?:yet )?[a-z]+(?: [a-z]+)? (?:on|in|to|into) main\b/i
  ]
  for (const pattern of claimsAboutMain) {
    assert.doesNotMatch(
      plain,
      pattern,
      `the guide states a fact about main (${pattern}) that inverts when the branch merges`
    )
  }
})

test('the guide lets operators verify their own build without private Git history', () => {
  assert.match(guide, /git rev-parse HEAD/)
  assert.doesNotMatch(guide, /\b[0-9a-f]{7,40}\b/i, 'historical private object IDs belong in private evidence')
})

test('the guide keeps stating what it did not verify', () => {
  assert.match(guide, /Not verified/i, 'the unverified-areas list must survive the rewrite')
})
