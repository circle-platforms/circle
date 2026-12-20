import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Tooltip } from 'radix-ui';
import { ChevronRight } from 'lucide-react';
import { CopyButton } from './common';
import { btnClass } from 'circle-design/components/button';
import { ERROR_PARTS, errorClass } from 'circle-design/components/error-state';
import { BASE } from 'circle-design/base';

const BUTTON = btnClass({ size: 'sm' });
import { t } from '../i18n';
import { TOOLTIP_DELAY_MS } from '../model/tooltip';
interface Props {
  name: string;
  resetKey?: string;
  children: ReactNode;
  onError?: (error: Error, info: ErrorInfo) => void;
}
interface State {
  error: Error | null;
}
/** A renderer failure resets this surface only. It never cancels an Agent,
 * closes a PTY, or invokes a workspace mutation as part of recovery. */
export class NativeResourceBoundary extends Component<Props, State> {
  state: State = { error: null };
  static getDerivedStateFromError(value: unknown) {
    return {
      error: value instanceof Error ? value : Error(String(value)),
    };
  }
  componentDidUpdate(previous: Props) {
    if (previous.resetKey !== this.props.resetKey && this.state.error)
      this.setState({ error: null });
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    try {
      this.props.onError?.(error, info);
    } catch {
      /* diagnostics must never crash another resource */
    }
  }
  render() {
    const error = this.state.error;
    if (!error) return this.props.children;
    // The last view left must not depend on what is around it: it brings its own tips
    return (
      <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS}>
        <section
          className={`${errorClass({ framed: true })} native-resource-error`}
          role="alert"
          aria-label={t('{name} unavailable', { name: this.props.name })}
        >
          <h3 className={ERROR_PARTS.title}>
            {t('{name} could not be displayed', { name: this.props.name })}
          </h3>
          <p className={ERROR_PARTS.text}>
            {t('your other views and running work are preserved')}
          </p>
          <div className={ERROR_PARTS.actions}>
            <button
              className={BUTTON}
              onClick={() => this.setState({ error: null })}
            >
              {t('retry this view')}
            </button>
            <CopyButton
              text={error.stack ?? error.message}
              label={t('copy diagnostic')}
            />
          </div>
          <details className={ERROR_PARTS.more}>
            <summary>
              <ChevronRight
                size={12}
                className={BASE.icon}
                aria-hidden="true"
              />
              {t('diagnostic details')}
            </summary>
            <pre>{error.stack ?? error.message}</pre>
          </details>
        </section>
      </Tooltip.Provider>
    );
  }
}
