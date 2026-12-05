import Icon from './Icon';
import { SecurityPoint } from './Logo';

/**
 * Shared frame for sign-in, registration and MFA: brand story on the left,
 * the form on the right. On phones the brand column collapses to a compact
 * header so the form stays above the fold.
 */
export default function AuthLayout({ children, footer }) {
  return (
    <div className="auth-page">
      <aside className="auth-aside">
        <div>
          <div className="brand" style={{ padding: 0 }}>
            <span className="brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3l7 2.9v5.4c0 4.3-2.9 8.1-7 9.4-4.1-1.3-7-5.1-7-9.4V5.9z" />
                <circle cx="12" cy="11.4" r="1.9" />
                <path d="M12 13.3v3.2" />
              </svg>
            </span>
            <div>
              <div className="brand-name">
                Cipher <span>Vault</span>
              </div>
              <div className="brand-sub" style={{ paddingLeft: 0 }}>Encrypted document exchange</div>
            </div>
          </div>
        </div>

        <div>
          <h2 className="auth-headline">Share documents under access rules, not trust.</h2>
          <p className="auth-lede">
            Every package is encrypted before it leaves your device and released only after the full access
            chain clears.
          </p>
          <ul className="auth-points" style={{ marginTop: '2rem' }}>
            <SecurityPoint
              icon="lock"
              title="Encrypted at rest and in transit"
              text="AES-256-GCM with a per-package key. Plaintext never touches the database."
            />
            <SecurityPoint
              icon="users"
              title="Receiver authorization by User ID"
              text="QR possession alone grants nothing. Only authorized accounts can redeem."
            />
            <SecurityPoint
              icon="shield"
              title="Geofence, expiry and revocation"
              text="Location, validity window and emergency revoke are enforced server-side on every request."
            />
            <SecurityPoint
              icon="cpu"
              title="Local AI, no cloud model"
              text="Indexing and answers run on your own machine through Ollama with page-level sources."
            />
          </ul>
        </div>

        <div className="auth-foot">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
            <Icon name="fingerprint" size={14} />
            Every access attempt is recorded in Access History.
          </span>
        </div>
      </aside>

      <main className="auth-main">
        <div className="auth-card">
          <div className="auth-mobile-brand brand" style={{ padding: 0, marginBottom: '1.25rem' }}>
            <span className="brand-mark" aria-hidden="true">
              <Icon name="shield" />
            </span>
            <div>
              <div className="brand-name">
                Cipher <span>Vault</span>
              </div>
              <div className="brand-sub" style={{ paddingLeft: 0 }}>Encrypted document exchange</div>
            </div>
          </div>
          {children}
          {footer ? <div className="muted small" style={{ marginTop: '1.1rem' }}>{footer}</div> : null}
        </div>
      </main>
    </div>
  );
}