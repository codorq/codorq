import test from 'node:test'
import assert from 'node:assert/strict'
import { computeLayout, type AgentRoster } from '../src/terminal/layout.js'

test('roster=1 -> single pane', () => {
  const roster: AgentRoster = [
    { agentId: 'a1', displayName: 'Agent 1', role: 'dev', family: 'claude' }
  ]
  const layout = computeLayout(roster)
  
  assert.equal(layout.panes.length, 1)
  assert.deepEqual(layout.panes[0].geometry, { x: 0, y: 0, w: 100, h: 100 })
  assert.equal(layout.splits.length, 0)
})

test('roster=3 with lead -> lead on top, two followers split horizontally', () => {
  const roster: AgentRoster = [
    { agentId: 'a1', displayName: 'Agent 1', role: 'lead', family: 'claude' },
    { agentId: 'a2', displayName: 'Agent 2', role: 'dev', family: 'antigravity' },
    { agentId: 'a3', displayName: 'Agent 3', role: 'reviewer', family: 'codex' }
  ]
  const layout = computeLayout(roster)
  
  assert.equal(layout.panes.length, 3)
  assert.deepEqual(layout.panes[0].geometry, { x: 0, y: 0, w: 100, h: 30 }, 'Lead pane')
  assert.deepEqual(layout.panes[1].geometry, { x: 0, y: 30, w: 50, h: 70 }, 'Follower 1')
  assert.deepEqual(layout.panes[2].geometry, { x: 50, y: 30, w: 50, h: 70 }, 'Follower 2')

  assert.equal(layout.splits.length, 2)
  assert.deepEqual(layout.splits[0], { from: 0, direction: 'vertical', percent: 70 }, 'First split: vertical from lead')
  assert.deepEqual(layout.splits[1], { from: 1, direction: 'horizontal', percent: 50 }, 'Second split: horizontal between followers')
})

test('roster=3 without lead -> three panes side-by-side', () => {
  const roster: AgentRoster = [
    { agentId: 'a1', displayName: 'Agent 1', role: 'dev', family: 'claude' },
    { agentId: 'a2', displayName: 'Agent 2', role: 'dev', family: 'antigravity' },
    { agentId: 'a3', displayName: 'Agent 3', role: 'reviewer', family: 'codex' }
  ]
  const layout = computeLayout(roster)
  
  assert.equal(layout.panes.length, 3)
  assert.deepEqual(layout.panes[0].geometry, { x: 0, y: 0, w: 33, h: 100 })
  assert.deepEqual(layout.panes[1].geometry, { x: 33, y: 0, w: 33, h: 100 })
  assert.deepEqual(layout.panes[2].geometry, { x: 66, y: 0, w: 34, h: 100 }) // Absorbs remainder

  assert.equal(layout.splits.length, 2)
  assert.deepEqual(layout.splits[0], { from: 0, direction: 'horizontal', percent: 67 }) // 100-33=67, 67/100 -> ~67
  assert.deepEqual(layout.splits[1], { from: 1, direction: 'horizontal', percent: 51 }) // 67-33=34, 34/67 -> ~51
})

test('roster=5 with lead', () => {
  const roster: AgentRoster = Array.from({ length: 5 }).map((_, i) => ({
    agentId: `a${i}`, displayName: `A${i}`, role: i === 2 ? 'lead' : 'dev', family: 'claude'
  }))
  const layout = computeLayout(roster)
  
  assert.equal(layout.panes.length, 5)
  // Lead is at index 0 in the layout panes regardless of its position in the roster input
  assert.equal(layout.panes[0].agentId, 'a2')
  assert.deepEqual(layout.panes[0].geometry, { x: 0, y: 0, w: 100, h: 30 })

  // 4 followers, w=25 each
  assert.deepEqual(layout.panes[1].geometry, { x: 0, y: 30, w: 25, h: 70 })
  assert.deepEqual(layout.panes[2].geometry, { x: 25, y: 30, w: 25, h: 70 })
  assert.deepEqual(layout.panes[3].geometry, { x: 50, y: 30, w: 25, h: 70 })
  assert.deepEqual(layout.panes[4].geometry, { x: 75, y: 30, w: 25, h: 70 })

  assert.equal(layout.splits.length, 4)
  assert.equal(layout.splits[0].direction, 'vertical')
  assert.equal(layout.splits[1].direction, 'horizontal')
})

test('pure function and referential transparency', () => {
  const roster: AgentRoster = [
    { agentId: 'a1', displayName: 'Agent 1', role: 'lead', family: 'claude' },
    { agentId: 'a2', displayName: 'Agent 2', role: 'dev', family: 'antigravity' }
  ]
  const layout1 = computeLayout(roster)
  const layout2 = computeLayout(roster)

  assert.deepEqual(layout1, layout2)
})
