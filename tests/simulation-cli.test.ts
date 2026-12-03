import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = process.cwd()
const srcEntry = join(root, 'src', 'index.ts')
const cliArgs = ['--import', 'tsx', srcEntry]

test('sim run writes JSON and Markdown reports for a completed scenario', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-sim-cli-pass-'))
  try {
    const scenarioPath = join(dir, 'scenario.json')
    const outDir = join(dir, 'reports')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(scenarioPath, JSON.stringify(completingScenario(), null, 2))

    const result = spawnSync(process.execPath, [
      ...cliArgs,
      'sim',
      'run',
      scenarioPath,
      '--out-dir',
      outDir,
      '--expect-complete',
      '--seed',
      '123'
    ], {
      cwd: root,
      encoding: 'utf8'
    })

    assert.equal(result.status, 0, `stderr: ${result.stderr}\nstdout: ${result.stdout}`)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.ok, true)
    assert.equal(summary.completed, true)
    assert.equal(summary.mode, 'in_memory')
    assert.equal(summary.coverageMode, 'fake_in_memory_simulation')
    assert.equal(summary.runnerMode, 'fake_in_memory')
    assert.ok(existsSync(summary.jsonReportPath))
    assert.ok(existsSync(summary.markdownReportPath))

    const report = JSON.parse(readFileSync(summary.jsonReportPath, 'utf8'))
    assert.equal(report.seed, 123)
    assert.equal(report.mode, 'in_memory')
    assert.equal(report.coverage.coverageMode, 'fake_in_memory_simulation')
    assert.ok(report.coverage.validates.some((item: string) => /deterministic fake-agent scheduling/.test(item)))
    assert.ok(report.coverage.outOfScope.some((item: string) => /real terminal pane creation/.test(item)))
    assert.ok(report.coverage.invariantChecks.every((check: { status: string }) => check.status === 'pass'))
    assert.equal(report.kpis.tasksCompleted, 1)
    assert.equal(report.kpis.makespan, 4)
    assert.ok(report.kpis.averageUtilization > 0)
    assert.equal(report.kpis.noAssignmentCount, report.kpis.wakeSkips)
    assert.ok(Array.isArray(report.events))
    assert.ok(report.events.some((event: { type: string }) => event.type === 'task_done'))

    const markdown = readFileSync(summary.markdownReportPath, 'utf8')
    assert.match(markdown, /^# Simulation Report: cli-completes/m)
    assert.match(markdown, /Coverage mode: fake_in_memory_simulation/)
    assert.match(markdown, /## Release Gate Coverage/)
    assert.match(markdown, /real terminal pane creation/)
    assert.match(markdown, /Makespan: 4/)
    assert.match(markdown, /Average utilization:/)
    assert.match(markdown, /Wake attempts\/refusals\/skips:/)
    assert.match(markdown, /Wrong\/no assignments:/)
    assert.match(markdown, /Lead interventions:/)
    assert.match(markdown, /## Agent Utilization/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sim run returns non-zero and still writes reports for invariant failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-sim-cli-fail-'))
  try {
    const scenarioPath = join(dir, 'stalled.json')
    const outDir = join(dir, 'reports')
    writeFileSync(scenarioPath, JSON.stringify(stalledScenario(), null, 2))

    const result = spawnSync(process.execPath, [
      ...cliArgs,
      'sim',
      'run',
      scenarioPath,
      '--out-dir',
      outDir,
      '--expect-complete'
    ], {
      cwd: root,
      encoding: 'utf8'
    })

    assert.equal(result.status, 1, `stderr: ${result.stderr}\nstdout: ${result.stdout}`)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.ok, false)
    assert.equal(summary.completed, false)
    assert.equal(summary.coverageMode, 'fake_in_memory_simulation')
    assert.ok(existsSync(summary.jsonReportPath))
    assert.ok(existsSync(summary.markdownReportPath))
    assert.ok(summary.invariantFailures.some((failure: { code: string }) => failure.code === 'simulation_stalled'))
    assert.ok(summary.invariantFailures.some((failure: { code: string }) => failure.code === 'expected_completion_not_met'))

    const report = JSON.parse(readFileSync(summary.jsonReportPath, 'utf8'))
    assert.equal(report.ok, false)
    assert.equal(report.stalled, true)
    assert.ok(report.coverage.invariantChecks.some((check: { code: string; status: string }) =>
      check.code === 'simulation_stalled' && check.status === 'fail'
    ))
    assert.ok(report.events.some((event: { type: string }) => event.type === 'simulation_stalled'))
    const markdown = readFileSync(summary.markdownReportPath, 'utf8')
    assert.match(markdown, /## Invariant Failures/)
    assert.match(markdown, /Needs a dev \(dev-task\):ready/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function completingScenario(): unknown {
  return {
    id: 'cli-completes',
    seed: 1,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 3, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'gemini', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'task-1',
            title: 'Complete through QA',
            status: 'ready',
            priority: 1,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 2, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 100 }
  }
}

function stalledScenario(): unknown {
  return {
    id: 'cli-stalls',
    seed: 1,
    agents: [
      { id: 'reviewer-only', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'dev-task',
            title: 'Needs a dev',
            status: 'ready',
            priority: 0,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 1, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 20 }
  }
}
