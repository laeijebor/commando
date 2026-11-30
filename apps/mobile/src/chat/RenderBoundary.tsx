import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * Keeps one reply, or one block in it, from taking the chat down: a renderer
 * that throws (data from a newer daemon, a bug) is replaced by `fallback`, the
 * plain text it stood for, and the rest of the chat and the composer carry on.
 * A new `resetKey` (the reply streamed on) tries the renderer again.
 */
export class RenderBoundary extends Component<{ children: ReactNode; fallback: ReactNode; resetKey?: unknown; what?: string }, { failed: boolean }> {
  state = { failed: false }
  private logged = false

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (!__DEV__ || this.logged) return
    this.logged = true
    console.warn(`${this.props.what ?? 'A chat block'} failed to render; showing its text instead.`, error, info.componentStack)
  }

  componentDidUpdate(previous: { resetKey?: unknown }): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false })
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
