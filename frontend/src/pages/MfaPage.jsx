import { useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import AuthLayout from '../components/AuthLayout';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';

export default function MfaPage() {
  const { mfaTempToken, completeMfaLogin, token } = useAuth();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  // Same guard as the login form: one click must be one verification request,
  // because MFA attempts have their own (deliberately small) rate-limit budget.
  const submitting = useRef(false);

  if (token) return <Navigate to="/app/sender" replace />;
  if (!mfaTempToken) return <Navigate to="/login" replace />;

  async function onSubmit(e) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setError('');
    try {
      await completeMfaLogin(code);
      navigate('/app/receiver');
    } catch (err) {
      setError(`${err.errorCode || 'MFA_FAILED'}: ${err.message || 'Verification failed'}`);
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <AuthLayout footer="Codes expire quickly. If they fail repeatedly, sign in again to get a fresh challenge.">
      <div className="hero-mark">
        <Icon name="lock" size={13} />
        Multi-factor authentication
      </div>
      <h1>Verify your identity</h1>
      <p className="auth-sub">Enter the 6-digit code from your authenticator app to finish signing in.</p>

      {error ? <ErrorState raw={error} /> : null}

      <form onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor="mfa-code">Authentication code</label>
          <input
            id="mfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={8}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            disabled={loading}
            style={{ letterSpacing: '0.2em', fontFamily: 'var(--mono)' }}
          />
        </div>
        <button type="submit" className={`block${loading ? ' btn-loading' : ''}`} disabled={loading}>
          {loading ? 'Verifying…' : 'Verify & continue'}
        </button>
      </form>
    </AuthLayout>
  );
}