import { ERROR_PARTS, errorClass } from 'circle-design/components/error-state';
import { CircleAlert } from 'lucide-react';
import { Component } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../components/common';
import { t } from '../i18n';
/** Contains React render failures; it is not code or process isolation. */
export class PluginBoundary extends Component<
  { name: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div
        className={`${errorClass({ inline: true })} plugin-error`}
        role="alert"
      >
        <CircleAlert
          className={ERROR_PARTS.icon}
          size={16}
          aria-hidden="true"
        />
        <div className={ERROR_PARTS.body}>
          <strong className={ERROR_PARTS.title}>
            {t('{name} could not be displayed', { name: this.props.name })}
          </strong>
          <p className={ERROR_PARTS.text}>
            {t('The conversation and other components remain available.')}
          </p>
          <div className={ERROR_PARTS.actions}>
            <Button onClick={() => this.setState({ failed: false })}>
              {t('retry')}
            </Button>
          </div>
        </div>
      </div>
    ) : (
      this.props.children
    );
  }
}
