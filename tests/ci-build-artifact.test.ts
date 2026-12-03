import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Task a0aa92fd: CI keeps the built backend and frontend of a verified commit, and nothing else.
test('CI retains only the verified dist and web/dist build output, after Test, per commit, for 7 days', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const steps = workflow.split(/\n      - name: /)
  const retain = steps.filter((step) => /^Retain verified build output\n/.test(step))
  assert.equal(retain.length, 1, 'exactly one build-output upload step')
  const step = retain[0]
  assert.match(step, /if: \$\{\{ success\(\) \}\}/)
  assert.match(step, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+(?:\.\d+)*\n/)
  assert.match(step, /name: build-dist-\$\{\{ env\.CHECKOUT_SHA \}\}/, 'named after the commit actually checked out')
  assert.match(step, /path: \|\n {12}dist\/\n {12}web\/dist\/\n/)
  assert.match(step, /if-no-files-found: error/)
  assert.match(step, /retention-days: 7/)
  assert.doesNotMatch(step, /node_modules|~\/|\$HOME|include-hidden-files: true|\.codorq/)

  const order = steps.map((entry) => entry.split('\n')[0])
  const verify = order.slice(0, order.indexOf('Pure-unit tests') === -1 ? order.length : order.indexOf('Pure-unit tests'))
  assert.ok(verify.indexOf('Build backend') < verify.indexOf('Test'), 'built before the suite')
  assert.ok(verify.indexOf('Test') < verify.indexOf('Retain verified build output'), 'retained only after the suite')
  assert.equal(workflow.match(/build-dist-/g)?.length, 1, 'the pure-unit lane uploads no build output')
})

// Task 2c2fddfd: a pull_request run must test the reviewed PR head, not GitHub's synthetic merge ref,
// so a QA acceptance can name the commit CI actually executed. Main pushes test the pushed commit.
test('both CI jobs check out one explicit commit, confirm it, and name the build output after it', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const header = workflow.slice(0, workflow.indexOf('\njobs:\n'))
  assert.match(header, /\nenv:\n  CHECKOUT_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}\n/)
  assert.equal(workflow.match(/CHECKOUT_SHA:/g)?.length, 1, 'one definition, shared by both jobs')
  // Comments may explain the merge ref; only operative YAML must never name it.
  const operative = workflow.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
  assert.match(workflow, /^# .*refs\/pull\/N\/merge/m, 'the scope comment is present, so this filter is not vacuous')
  assert.doesNotMatch(operative, /refs\/pull|github\.head_ref|pull_request_target|workflow_dispatch/)

  const jobs = workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n  (?=[a-z-]+:\n)/).slice(1)
  assert.deepEqual(jobs.map((job) => job.split(':')[0]), ['verify', 'pure-units'])
  for (const job of jobs) {
    const steps = job.split(/\n      - name: /)
    const names = steps.map((step) => step.split('\n')[0])
    assert.equal(names[1], 'Checkout', 'checkout is the first step')
    assert.equal(names[2], 'Confirm checked-out commit', 'the checked-out commit is confirmed before anything runs')
    assert.match(steps[1], /uses: actions\/checkout@[0-9a-f]{40} # v\d+(?:\.\d+)*\n {8}with:\n {10}ref: \$\{\{ env\.CHECKOUT_SHA \}\}\n/)
    assert.match(steps[2], /run: test "\$\(git rev-parse HEAD\)" = "\$CHECKOUT_SHA" && echo "checked out \$CHECKOUT_SHA"/)
  }
  assert.equal(workflow.match(/uses: actions\/checkout@/g)?.length, 2, 'no other checkout')
  assert.doesNotMatch(workflow, /build-dist-\$\{\{ github\.sha \}\}/, 'the merge-commit sha never names the artifact')
})
