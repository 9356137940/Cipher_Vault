import { useEffect, useState } from 'react';
import Icon from './Icon';

/**
 * The access chain the backend actually enforces, in order. The labels describe
 * checks that happen server-side; nothing here decides or reveals an outcome.
 */
export const VERIFY_STEPS = [
  { key: 'auth', label: 'Authentication', state: 'Verified', icon: 'key' },
  { key: 'receiver', label: 'Receiver authorization', state: 'Authorized', icon: 'users' },
  { key: 'qr', label: 'QR token validation', state: 'Valid', icon: 'qr' },
  { key: 'policy', label: 'Access policy · expiry · revocation', state: 'Allowed', icon: 'shield' },
  { key: 'integrity', label: 'Integrity verification', state: 'Verified', icon: 'fingerprint' },
  { key: 'delivery', label: 'Document access', state: 'Released', icon: 'file' },
];

const STEP_BY_CODE = {
  AUTH_INVALID_CREDENTIALS: 'auth',
  AUTH_UNAUTHORIZED: 'auth',
  AUTH_REQUIRED: 'auth',
  MFA_REQUIRED: 'auth',
  MFA_FAILED: 'auth',
  ACCESS_DENIED: 'receiver',
  ACCESS_RECEIVER_UNAUTHORIZED: 'receiver',
  QR_INVALID: 'qr',
  QR_EXPIRED: 'qr',
  QR_REDEEMED: 'qr',
  PACKAGE_ALREADY_REDEEMED: 'qr',
  PACKAGE_INVALID_STATUS: 'policy',
  PACKAGE_REVOKED: 'policy',
  ACCESS_REVOKED: 'policy',
  ACCESS_LOCATION_DENIED: 'policy',
  GEOFENCE_DENIED: 'policy',
  INTEGRITY_VERIFICATION_FAILED: 'integrity',
  INTEGRITY_FAILED: 'integrity',
  DOCUMENT_DECRYPTION_FAILED: 'integrity',
  DECRYPTION_FAILED: 'integrity',
};

export function failedStepIndex(code) {
  const key = STEP_BY_CODE[code];
  if (!key) return VERIFY_STEPS.length - 1;
  return VERIFY_STEPS.findIndex((step) => step.key === key);
}

/**
 * Progress panel for the secure access chain.
 *
 * Steps animate through a "checking" state while the request is in flight and
 * only flip to a verified tick once the server has confirmed the chain, so the
 * sequence never claims a check passed before it actually did.
 */
export default function SecurityVerification({ running, completed, failedIndex, idle = true }) {
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    if (!running) {
      setCursor(0);
      return undefined;
    }
    const handle = setInterval(() => {
      setCursor((c) => (c + 1) % VERIFY_STEPS.length);
    }, 340);
    return () => clearInterval(handle);
  }, [running]);

  const done = Math.max(0, Math.min(VERIFY_STEPS.length, completed || 0));
  const progress = failedIndex != null
    ? (failedIndex / VERIFY_STEPS.length) * 100
    : (done / VERIFY_STEPS.length) * 100;

  const stateOf = (index) => {
    if (failedIndex != null && index === failedIndex) return 'failed';
    if (index < done) return 'done';
    if (failedIndex != null) return 'blocked';
    if (running && index === Math.min(cursor, VERIFY_STEPS.length - 1)) return 'active';
    return 'pending';
  };

  const headline = failedIndex != null
    ? 'Verification stopped'
    : done >= VERIFY_STEPS.length
      ? 'Access chain verified'
      : running
        ? 'Verifying access…'
        : 'Secure access verification';

  return (
    <section className="verify-panel" aria-live="polite">
      <header className="verify-head">
        <Icon name="shield" />
        <h3>{headline}</h3>
        <span style={{ marginLeft: 'auto' }}>
          {failedIndex != null ? (
            <span className="badge badge-danger">
              <span className="badge-dot" aria-hidden="true" />Blocked
            </span>
          ) : done >= VERIFY_STEPS.length ? (
            <span className="badge badge-ok">
              <span className="badge-dot" aria-hidden="true" />All checks passed
            </span>
          ) : running ? (
            <span className="badge badge-accent">
              <span className="step-dots" aria-hidden="true"><i /><i /><i /></span>
              In progress
            </span>
          ) : (
            <span className="badge badge-muted">{idle ? 'Awaiting QR' : `${done}/${VERIFY_STEPS.length}`}</span>
          )}
        </span>
      </header>
      <div className="verify-progress" aria-hidden="true">
        <i style={{ width: `${progress}%` }} />
      </div>
      <ol className="verify-list">
        {VERIFY_STEPS.map((step, index) => {
          const state = stateOf(index);
          return (
            <li key={step.key} className={`verify-step is-${state}`}>
              <span className="verify-mark">
                {state === 'done' ? (
                  <Icon name="check" strokeWidth={2.4} />
                ) : state === 'failed' ? (
                  <Icon name="close" strokeWidth={2.2} />
                ) : state === 'active' ? (
                  <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} />
                ) : (
                  <span style={{ width: 4, height: 4, borderRadius: '50%', background: 'currentColor', opacity: 0.5 }} />
                )}
              </span>
              <span>{step.label}</span>
              <span className="verify-state">
                {state === 'done' ? step.state : state === 'failed' ? 'Failed' : state === 'active' ? 'Checking…' : state === 'blocked' ? 'Not reached' : 'Pending'}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}