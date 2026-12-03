import { createContext } from 'react'

// The release scope is owned by the workspace view that has the task graph, but it is shown beside
// the workspace switchers in the shell (task b780506b). The view publishes the control here and the
// shell renders it, so Overview and Board share one visible selection.
export interface ReleaseScopeControl {
  disabled?: boolean
  value: string
  options: ReadonlyArray<{ value: string; label: string }>
  onChange: (value: string) => void
}

export const PublishReleaseScopeContext = createContext<(control: ReleaseScopeControl | null) => void>(() => {})

export function ReleaseScopeSelect({ id, control }: { id: string; control: ReleaseScopeControl }) {
  const selectedLabel = control.options.find((option) => option.value === control.value)?.label

  return (
    <div className="release-scope-field">
      <label htmlFor={id}>Release</label>
      <select
        id={id}
        className="release-scope-select"
        title={selectedLabel}
        disabled={control.disabled}
        value={control.value}
        onChange={(event) => control.onChange(event.target.value)}
      >
        {control.options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </div>
  )
}
