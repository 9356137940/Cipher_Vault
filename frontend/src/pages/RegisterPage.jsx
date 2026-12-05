import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import AuthLayout from '../components/AuthLayout';
import PasswordField from '../components/PasswordField';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';

const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{10,128}$/;

export default function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '', confirmPassword: '' });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  function update(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function validateClient() {
    const name = form.name.trim();
    if (name.length < 2) return 'Name must be between 2 and 120 characters';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return 'Enter a valid email address';
    if (!PASSWORD_RULE.test(form.password)) {
      return 'Password must be 10-128 characters and include an uppercase letter, a lowercase letter, and a number';
    }
    if (form.password !== form.confirmPassword) return 'Passwords do not match';
    return '';
  }

  async function onSubmit(e) {
    e.preventDefault();
    setError('');
    const clientError = validateClient();
    if (clientError) {
      setError(clientError);
      return;
    }
    setLoading(true);
    try {
      await register(form.name.trim(), form.email.trim(), form.password, form.confirmPassword);
      navigate('/login');
    } catch (err) {
      setError(`${err.errorCode || 'VALIDATION_ERROR'}: ${err.message || 'Registration failed'}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthLayout
      footer={
        <>
          Already registered? <Link to="/login">Sign in</Link>
        </>
      }
    >
      <div className="hero-mark">
        <Icon name="users" size={13} />
        New account
      </div>
      <h1>Create your account</h1>
      <p className="auth-sub">
        Your unique User ID is generated automatically. Senders authorize it explicitly — display names never
        grant access.
      </p>

      {error ? <ErrorState raw={error} /> : null}

      <form onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor="register-name">Full name</label>
          <input
            id="register-name"
            type="text"
            name="name"
            autoComplete="name"
            value={form.name}
            onChange={(e) => update('name', e.target.value)}
            required
            disabled={loading}
          />
        </div>
        <div className="field">
          <label htmlFor="register-email">Email</label>
          <input
            id="register-email"
            type="email"
            name="email"
            autoComplete="email"
            value={form.email}
            onChange={(e) => update('email', e.target.value)}
            required
            disabled={loading}
          />
        </div>
        <PasswordField
          id="register-password"
          label="Password"
          value={form.password}
          onChange={(e) => update('password', e.target.value)}
          autoComplete="new-password"
          hint="10–128 characters with an uppercase letter, a lowercase letter and a number."
          required
          disabled={loading}
        />
        <PasswordField
          id="register-confirm"
          label="Confirm password"
          value={form.confirmPassword}
          onChange={(e) => update('confirmPassword', e.target.value)}
          autoComplete="new-password"
          invalid={Boolean(form.confirmPassword) && form.confirmPassword !== form.password}
          required
          disabled={loading}
        />
        <button type="submit" className={`block${loading ? ' btn-loading' : ''}`} disabled={loading}>
          {loading ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthLayout>
  );
}