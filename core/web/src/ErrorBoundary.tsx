// A render error in one page shows a message in its place instead of unmounting the whole board: the nav above it stays
// usable, and changing the route (resetKey) drops the error. main.tsx keeps one around <App/> as the last resort.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./ui";
import { reportError } from "./error-report";

interface Props {
  children: ReactNode;
  /** The route the page is on: a new value clears a caught error, so the next page renders. */
  resetKey?: string;
  /** What the fallback calls what failed ("page" by default; the overlay's says "panel"). */
  noun?: string;
}
interface State {
  error: Error | null;
  /** The component stack of the caught error, shown under the message so the next occurrence names its source. */
  stack?: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page failed to render", error, info.componentStack);
    reportError(error);
    this.setState({ stack: info.componentStack ?? "" });
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null, stack: undefined });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const retry = () => this.setState({ error: null, stack: undefined });
    const trace = [error.stack?.split("\n").slice(0, 6).join("\n"), this.state.stack?.trim() && `Components:\n${this.state.stack.trim().split("\n").slice(0, 12).join("\n")}`].filter(Boolean).join("\n\n");
    return (
      <main className="page wide error-boundary" role="alert">
        <h1>This {this.props.noun ?? "page"} failed to load</h1>
        <p className="muted">The rest of the board still works; use the navigation, or try this page again.</p>
        <pre className="error-boundary-detail">{error.message || error.name}</pre>
        {trace && (
          <details>
            <summary>Details</summary>
            <pre className="error-boundary-detail">{trace}</pre>
          </details>
        )}
        <div className="error-boundary-actions">
          <Button variant="primary" onClick={retry}>
            Retry
          </Button>
          <Button onClick={() => location.reload()}>Reload page</Button>
        </div>
      </main>
    );
  }
}
