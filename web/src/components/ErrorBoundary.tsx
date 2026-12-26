import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/ArrowClockwise';
import { WarningCircle } from '@phosphor-icons/react/WarningCircle';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || '界面渲染出现意外异常' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Botein UI ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="error-boundary-shell">
        <div className="error-boundary-card">
          <div className="error-boundary-icon">
            <WarningCircle size={22} weight="fill" />
          </div>
          <h2>工作台视图遇到意外中断</h2>
          <p>{this.state.message}</p>
          <div className="error-boundary-actions">
            <button
              type="button"
              className="btn-ink"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              <ArrowClockwise size={14} /> 尝试恢复视图
            </button>
            <button
              type="button"
              className="btn-outline"
              onClick={() => window.location.reload()}
            >
              重新加载工作台
            </button>
          </div>
        </div>
      </div>
    );
  }
}
