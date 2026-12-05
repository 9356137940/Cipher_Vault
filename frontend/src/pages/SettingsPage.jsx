import { useState } from 'react';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import PasswordField from '../components/PasswordField';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';

export default function SettingsPage() {
  const { token, user, setSession } = useAuth();
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(false);

  async function startMfa() {
    setError('');
    setSuccess('');
    setLoading(true);
    try {
      const res = await api.mfaSetup(token);
      setSetup(res.data);
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }

  async function confirmMfa(e) {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const res = await api.mfaVerify(token, code);
      setSession(res.data.accessToken, res.data.user);
      setSuccess('MFA enabled successfully. Document access and Local AI are now permitted on this account.');
      setSetup(null);
      setCode('');
    } catch (err) {
      setError(`${err.errorCode || 'MFA_FAILED'}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="Account security"
        title="Security & settings"
        subtitle="Account identity, multi-factor authentication and local privacy controls."
      />

      {error ? <ErrorState raw={error} /> : null}
      {success ? <div className="success">{success}</div> : null}

      <div className="grid-2">
        <section className="panel">
          <div className="panel-head">
            <h3>Profile</h3>
            <span className={`badge badge-${user?.mfaEnabled ? 'ok' : 'warn'}`}>
              <span className="badge-dot" aria-hidden="true" />
              MFA {user?.mfaEnabled ? 'enabled' : 'not enabled'}
            </span>
          </div>
          <div className="ai-file" style={{ marginBottom: '1rem' }}>
            <span className="ai-file-icon" aria-hidden="true">
              <Icon name="user" />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="ai-file-name">{user?.name}</div>
              <div className="muted small">{user?.email}</div>
              <div className="muted small mono">{user?.userId}</div>
            </div>
          </div>
          <p className="hint" style={{ marginTop: 0 }}>
            Your User ID is the authorization anchor. Senders must add this exact ID before a QR can be redeemed on
            your account.
          </p>
          {!user?.mfaEnabled && !setup && (
            <button type="button" className={loading ? 'btn-loading' : ''} disabled={loading} onClick={startMfa}>
              <Icon name="key" />
              {loading ? 'Preparing…' : 'Set up MFA'}
            </button>
          )}

          {setup && (
            <form onSubmit={confirmMfa} style={{ marginTop: '1rem' }}>
              <p className="muted small">Scan this QR with an authenticator app, then enter the 6-digit code.</p>
              <img
                src={setup.qrDataUrl}
                alt="MFA setup QR"
                className="mfa-qr"
                style={{ background: '#fff', padding: 8, borderRadius: 12 }}
              />
              <p className="hint mono" style={{ overflowWrap: 'anywhere' }}>Manual key: {setup.secret}</p>
              <PasswordField
                id="mfa-setup-code"
                label="Verification code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="one-time-code"
                required
                disabled={loading}
              />
              <button type="submit" className={loading ? 'btn-loading' : ''} disabled={loading}>
                {loading ? 'Verifying…' : 'Confirm MFA'}
              </button>
            </form>
          )}
        </section>

        <section className="panel info-panel">
          <h3>Privacy & local processing</h3>
          <p className="muted small">
            Cipher Vault processes redeemed documents only through the local AI service and Ollama. Document plaintext
            is not stored in the database and is not sent to third-party cloud AI providers.
          </p>
          <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: '1rem 0 0', gap: '0.55rem' }}>
            {[
              { icon: 'lock', label: 'AES-256-GCM encryption with a per-package key' },
              { icon: 'users', label: 'Receiver authorization by unique User ID' },
              { icon: 'cpu', label: 'Embeddings and answers generated on this machine' },
              { icon: 'history', label: 'Every access attempt recorded in Access History' },
            ].map((item) => (
              <li key={item.label} style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', fontSize: '0.84rem', color: 'var(--text-2)' }}>
                <Icon name={item.icon} size={15} />
                {item.label}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}