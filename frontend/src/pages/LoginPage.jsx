import { useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import AuthLayout from '../components/AuthLayout';
import PasswordField from '../components/PasswordField';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';

export default function LoginPage() {
  const { login, token, mfaTempToken } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('sender@ciphervault.local');
  const [password, setPassword] = useState('CipherVault!Sender1');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // `loading` only reaches the button after React re-renders, so two clicks in
  // the same tick could both submit. This ref flips synchronously and keeps one
  // click to exactly one POST /auth/login, which matters because every request
  // spends the sign-in rate-limit budget.
  const submitting = useRef(false);

  if (token) return <Navigate to="/app/sender" replace />;
  if (mfaTempToken) return <Navigate to="/mfa" replace />;

  async function onSubmit(e) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setError('');
    setLoading(true);
    try {
      const result = await login(email, password);
      if (result.mfaRequired) navigate('/mfa');
      else navigate('/app/sender');
    } catch (err) {
      setError(`${err.errorCode || 'AUTH_INVALID_CREDENTIALS'}: ${err.message || 'Sign in failed'}`);
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <AuthLayout
      footer={
        <>
          No account yet? <Link to="/register">Create one</Link>
        </>
      }
    >
      <div className="hero-mark">
        <Icon name="key" size={13} />
        Authorized access
      </div>
      <h1>Sign in</h1>
      <p className="auth-sub">Continue to your protected documents, QR packages and local AI workspace.</p>

      {error ? <ErrorState raw={error} /> : null}

      <form onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor="login-email">Email</label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            disabled={loading}
          />
        </div>
        <PasswordField
          id="login-password"
          label="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
          required
          disabled={loading}
        />
        <button type="submit" className={`block${loading ? ' btn-loading' : ''}`} disabled={loading}>
          {loading ? 'Verifying credentials…' : 'Sign in'}
        </button>
      </form>

      <p className="hint" style={{ marginTop: '1rem' }}>
        <Icon name="shield" size={12} /> Sessions are token based. MFA is required before any document can be
        opened or downloaded.
      </p>
    </AuthLayout>
  );
}