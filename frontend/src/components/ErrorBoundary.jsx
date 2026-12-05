import { Component } from 'react';
import Icon from './Icon';

/**
 * Last-resort guard. Without it a single render-time exception unmounts the whole
 * tree and the user only sees a blank page with no indication of what happened.
 * A page-level fault is reported here instead; the session is left untouched so
 * the user can retry or sign in again.
 */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // eslint-disable-next-line no-console
    console.error('Cipher Vault render error', error, info?.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="auth-page" style={{ gridTemplateColumns: 'minmax(0,1fr)' }}>
        <div className="auth-main">
          <div className="alert error" role="alert">
            <Icon name="alert" />
            <div className="alert-body">
              <span className="alert-code">RENDER_ERROR</span>
              <div className="alert-title">This screen could not be displayed</div>
              <div>
                Something on this page failed to render. Your account and documents are
                unaffected. Reload to try again.
              </div>
              <div style={{ marginTop: '0.8rem', display: 'flex', gap: '0.5rem' }}>
                <button type="button" className="secondary sm" onClick={() => window.location.reload()}>
                  Reload page
                </button>
                <button
                  type="button"
                  className="secondary sm"
                  onClick={() => {
                    this.setState({ error: null });
                    if (window.location.pathname !== '/app/dashboard') window.location.assign('/app/dashboard');
                  }}
                >
                  Go to Overview
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }
}