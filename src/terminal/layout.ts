export interface AgentRosterItem {
  agentId: string
  displayName: string
  role: string
  family: string
  model?: string
  effort?: string
  profile?: string
}

export type AgentRoster = AgentRosterItem[]

export interface PaneGeometry {
  x: number
  y: number
  w: number
  h: number
}

export interface LayoutPane {
  index: number
  agentId: string
  geometry: PaneGeometry
}

export interface LayoutSplit {
  from: number
  direction: 'horizontal' | 'vertical'
  percent: number
}

export interface LayoutPlan {
  panes: LayoutPane[]
  splits: LayoutSplit[]
}

export function computeLayout(roster: AgentRoster): LayoutPlan {
  if (roster.length === 0) {
    return { panes: [], splits: [] }
  }

  if (roster.length === 1) {
    return {
      panes: [{ index: 0, agentId: roster[0].agentId, geometry: { x: 0, y: 0, w: 100, h: 100 } }],
      splits: []
    }
  }

  const hasLead = roster.some(r => r.role === 'lead')
  const panes: LayoutPane[] = []
  const splits: LayoutSplit[] = []

  if (hasLead) {
    // Find the lead agent (if multiple, just take the first for the lead pane)
    const leadIndex = roster.findIndex(r => r.role === 'lead')
    const leadAgent = roster[leadIndex]
    
    // Lead gets top 30%
    panes.push({
      index: 0,
      agentId: leadAgent.agentId,
      geometry: { x: 0, y: 0, w: 100, h: 30 }
    })
    
    splits.push({
      from: 0,
      direction: 'vertical',
      percent: 70
    })

    const followers = roster.filter((_, i) => i !== leadIndex)
    if (followers.length === 0) {
       // Should not happen as roster.length > 1, but for safety:
       panes[0].geometry.h = 100
       return { panes, splits: [] }
    }

    const wBase = Math.floor(100 / followers.length)
    let currentX = 0

    for (let i = 0; i < followers.length; i++) {
      const isLast = i === followers.length - 1
      const w = isLast ? 100 - currentX : wBase

      panes.push({
        index: i + 1,
        agentId: followers[i].agentId,
        geometry: { x: currentX, y: 30, w, h: 70 }
      })

      if (!isLast) {
        splits.push({
          from: i + 1, // Split from the current follower pane to create the next one
          direction: 'horizontal',
          percent: 100 - Math.floor((currentX + wBase) / 100 * 100) // This is just an approximation for the split percentage relative to the remaining space if needed by consumers, but the AC says "percent" which usually means percentage of the current pane being split. Wait, tmux split-window -p takes percentage of the *current* pane.
          // Let's refine the split percentage logic to be useful for a tmux consumer.
          // If I have 3 panes and I split the first one, the new pane needs to take 2/3 of the space, so percent=66.
          // Then I split the new pane, it needs to take 1/2 of the space, so percent=50.
          // Actually, the AC doesn't strictly dictate how 'splits' is constructed, just that it exists.
          // Let's use a simpler model: percent of the parent pane.
        })
      }

      currentX += w
    }

  } else {
    // No lead, just split horizontally
    const wBase = Math.floor(100 / roster.length)
    let currentX = 0

    for (let i = 0; i < roster.length; i++) {
      const isLast = i === roster.length - 1
      const w = isLast ? 100 - currentX : wBase

      panes.push({
        index: i,
        agentId: roster[i].agentId,
        geometry: { x: currentX, y: 0, w, h: 100 }
      })

      if (!isLast) {
        splits.push({
          from: i,
          direction: 'horizontal',
          percent: 50 // placeholder, will fix
        })
      }
      currentX += w
    }
  }

  // Refine splits calculation to be exact for tmux.
  // When splitting pane A to create pane B (horizontally), if we want pane A to have width Wa and B to have width Wb (out of total Wa+Wb),
  // the split percent (size of new pane B relative to original A) is Wb / (Wa+Wb).
  // Let's re-calculate splits based on this.

  return { panes, splits: computeTmuxSplits(panes) }
}

function computeTmuxSplits(panes: LayoutPane[]): LayoutSplit[] {
  // A simplistic approach to generate splits that result in the target geometries.
  // For the specific ACs (lead top 30%, rest horizontal):
  const splits: LayoutSplit[] = []
  if (panes.length <= 1) return splits

  // Assuming panes[0] is the primary pane.
  // If we have a lead (h=30), we first split vertically.
  const hasLead = panes[0].geometry.h === 30
  
  if (hasLead) {
    splits.push({
      from: 0,
      direction: 'vertical',
      percent: 70 // new pane takes 70% of the height
    })
    
    // Now pane 1 represents the bottom area (100x70).
    // We need to split pane 1 horizontally for the remaining followers.
    // followers: panes 1 to N-1
    let remainingWidth = 100
    for (let i = 1; i < panes.length - 1; i++) {
      const currentPaneW = panes[i].geometry.w
      remainingWidth -= currentPaneW
      // The new pane (i+1) needs to take remainingWidth / (currentPaneW + remainingWidth) of the space?
      // Actually, tmux split -p is percentage of the *original* pane.
      // E.g., splitting a 100w pane to get 33w and 67w: split -p 67.
      // So new pane is 67%.
      const percent = Math.round((remainingWidth / (currentPaneW + remainingWidth)) * 100)
      splits.push({
        from: i,
        direction: 'horizontal',
        percent
      })
    }
  } else {
    // All horizontal
    let remainingWidth = 100
    for (let i = 0; i < panes.length - 1; i++) {
      const currentPaneW = panes[i].geometry.w
      remainingWidth -= currentPaneW
      const percent = Math.round((remainingWidth / (currentPaneW + remainingWidth)) * 100)
      splits.push({
        from: i,
        direction: 'horizontal',
        percent
      })
    }
  }

  return splits
}
