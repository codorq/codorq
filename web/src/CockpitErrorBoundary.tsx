import { Component, type ErrorInfo, type ReactNode } from 'react'

type Props = {
  children: ReactNode
  resetKey: string
}

type State = {
  error: Error | null
}

export class CockpitErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Cockpit view failed to render', error, info.componentStack)
  }

  componentDidUpdate(previousProps: Props) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (!this.state.error) return this.props.children

    return (
      <section className="cockpit-error-boundary" role="alert">
        <div>
          <p className="eyebrow">View error</p>
          <h3>This view could not be rendered</h3>
          <p className="muted">The rest of the cockpit remains available. Retry this view or switch tabs.</p>
          <details>
            <summary>Technical detail</summary>
            <pre>{this.state.error.message}</pre>
          </details>
        </div>
        <button type="button" onClick={() => this.setState({ error: null })}>Retry view</button>
      </section>
    )
  }
}
