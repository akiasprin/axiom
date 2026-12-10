import { Component, type ErrorInfo, type ReactNode } from "react";
import styles from "./ErrorBoundary.module.css";

export interface ErrorBoundaryProps {
  label?: string;
  rawText?: string;
  resetKey?: string | number | null;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is captured into local fallback UI; avoid breaking sibling UI trees.
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { label = "Content", rawText } = this.props;

    return (
      <div className={styles.fallback} role="alert">
        <div className={styles.head}>
          <span className={styles.title}>{`Couldn't render ${label}`}</span>
          <button type="button" className="pill-btn" onClick={this.handleRetry}>
            Retry
          </button>
        </div>
        <div className={styles.detail}>
          {error.message || "Unexpected rendering error."}
        </div>
        {rawText ? (
          <details className={styles.rawToggle}>
            <summary>View raw content</summary>
            <pre className={styles.rawPre}>{rawText}</pre>
          </details>
        ) : null}
      </div>
    );
  }
}
