import { useState, useEffect } from 'react'
import type { MemoryTreeWorkspace, MemoryHierarchyNamespace, MemoryHierarchyCategory, MemoryHierarchyRecordSummary } from '../types'
import { asArray } from '../shared/runtimeValues'
import { memoryLabel } from './memoryLabels.js'

export type MemorySelection = {
  workspaceId: string
  namespace?: string
  category?: string
  recordId?: string
}

function ageBadge(updatedAt: string): string {
  if (!updatedAt) return ''
  const ageMs = Math.max(0, Date.now() - new Date(updatedAt).getTime())
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  const week = 7 * day
  if (ageMs < hour) return `${Math.max(1, Math.floor(ageMs / minute))}m`
  if (ageMs < day) return `${Math.floor(ageMs / hour)}h`
  if (ageMs < week * 2) return `${Math.floor(ageMs / day)}d`
  return `${Math.floor(ageMs / week)}w`
}

function selectedClass(active: boolean): string {
  return active ? ' memory-tree-node-selected' : ''
}

export function MemoryHierarchy({
  workspaces,
  selection,
  onSelect
}: {
  workspaces: MemoryTreeWorkspace[]
  selection: MemorySelection
  onSelect: (selection: MemorySelection) => void
}) {
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({
    'workspace:global': true
  })

  useEffect(() => {
    if (selection.workspaceId) {
      setExpandedNodes((prev) => ({
        ...prev,
        [`workspace:${selection.workspaceId}`]: true,
        ...(selection.namespace ? { [`namespace:${selection.workspaceId}:${selection.namespace}`]: true } : {}),
        ...(selection.category ? { [`category:${selection.workspaceId}:${selection.namespace}:${selection.category}`]: true } : {})
      }))
    }
  }, [selection.workspaceId, selection.namespace, selection.category])

  const safeWorkspaces = asArray<MemoryTreeWorkspace>(workspaces).map((workspace) => ({
    ...workspace,
    namespaces: asArray<MemoryHierarchyNamespace>(workspace.namespaces).map((namespace) => ({
      ...namespace,
      categories: asArray<MemoryHierarchyCategory>(namespace.categories).map((category) => ({
        ...category,
        recentRecords: asArray<MemoryHierarchyRecordSummary>(category.recentRecords)
      }))
    }))
  }))

  if (safeWorkspaces.length === 0) {
    return <p className="muted">No memory workspaces found.</p>
  }

  return (
    <div className="memory-tree">
      {safeWorkspaces.map((workspace) => (
        <details
          key={workspace.id}
          open={!!expandedNodes[`workspace:${workspace.id}`]}
          onToggle={(event) => {
            const nodeKey = `workspace:${workspace.id}`
            const open = (event.target as HTMLDetailsElement).open
            setExpandedNodes((prev) => ({ ...prev, [nodeKey]: open }))
          }}
        >
          <summary
            className={`memory-tree-node${selectedClass(selection.workspaceId === workspace.id && !selection.namespace)}`}
            onClick={(event) => {
              event.preventDefault()
              const nodeKey = `workspace:${workspace.id}`
              const currentlyOpen = !!expandedNodes[nodeKey]
              setExpandedNodes((prev) => ({ ...prev, [nodeKey]: !currentlyOpen }))
              onSelect({ workspaceId: workspace.id })
            }}
          >
            <span>{workspace.title}</span>
            <span className="muted-badge">{workspace.namespaces.reduce((total, item) => total + item.count, 0)}</span>
          </summary>
          <div className="memory-tree-children">
            {workspace.namespaces.length === 0 && <p className="muted">No records yet</p>}
            {workspace.namespaces.map((namespace) => (
              <details
                key={`${workspace.id}:${namespace.name}`}
                open={!!expandedNodes[`namespace:${workspace.id}:${namespace.name}`]}
                onToggle={(event) => {
                  const nodeKey = `namespace:${workspace.id}:${namespace.name}`
                  const open = (event.target as HTMLDetailsElement).open
                  setExpandedNodes((prev) => ({ ...prev, [nodeKey]: open }))
                }}
              >
                <summary
                  className={`memory-tree-node${selectedClass(selection.workspaceId === workspace.id && selection.namespace === namespace.name && !selection.category)}`}
                  onClick={(event) => {
                    event.preventDefault()
                    const nodeKey = `namespace:${workspace.id}:${namespace.name}`
                    const currentlyOpen = !!expandedNodes[nodeKey]
                    setExpandedNodes((prev) => ({ ...prev, [nodeKey]: !currentlyOpen }))
                    onSelect({ workspaceId: workspace.id, namespace: namespace.name })
                  }}
                >
                  <span>{memoryLabel(namespace.name)}</span>
                  <span className="memory-tree-meta">
                    <span className="muted-badge">{namespace.count}</span>
                    <span className="recency-badge">{ageBadge(namespace.lastUpdatedAt)}</span>
                  </span>
                </summary>
                <div className="memory-tree-children">
                  {namespace.categories.length === 0 && <p className="muted">No records yet</p>}
                  {namespace.categories.map((category) => (
                    <details
                      key={`${workspace.id}:${namespace.name}:${category.name}`}
                      open={!!expandedNodes[`category:${workspace.id}:${namespace.name}:${category.name}`]}
                      onToggle={(event) => {
                        const nodeKey = `category:${workspace.id}:${namespace.name}:${category.name}`
                        const open = (event.target as HTMLDetailsElement).open
                        setExpandedNodes((prev) => ({ ...prev, [nodeKey]: open }))
                      }}
                    >
                      <summary
                        className={`memory-tree-node${selectedClass(selection.workspaceId === workspace.id && selection.namespace === namespace.name && selection.category === category.name && !selection.recordId)}`}
                        onClick={(event) => {
                          event.preventDefault()
                          const nodeKey = `category:${workspace.id}:${namespace.name}:${category.name}`
                          const currentlyOpen = !!expandedNodes[nodeKey]
                          setExpandedNodes((prev) => ({ ...prev, [nodeKey]: !currentlyOpen }))
                          onSelect({ workspaceId: workspace.id, namespace: namespace.name, category: category.name })
                        }}
                      >
                        <span>{memoryLabel(category.name)}</span>
                        <span className="memory-tree-meta">
                          <span className="muted-badge">{category.count}</span>
                          <span className="recency-badge">{ageBadge(category.lastUpdatedAt)}</span>
                        </span>
                      </summary>
                      <div className="memory-tree-records">
                        {category.recentRecords.length === 0 && <p className="muted">No records yet</p>}
                        {category.recentRecords.map((record) => (
                          <button
                            className={`memory-record-link${selection.recordId === record.id ? ' memory-record-link-selected' : ''}`}
                            key={record.id}
                            onClick={() => onSelect({
                              workspaceId: workspace.id,
                              namespace: namespace.name,
                              category: category.name,
                              recordId: record.id
                            })}
                          >
                            <span>{record.title}</span>
                            <small>{ageBadge(record.updatedAt)}</small>
                          </button>
                        ))}
                      </div>
                    </details>
                  ))}
                </div>
              </details>
            ))}
          </div>
        </details>
      ))}
    </div>
  )
}
