import Icon from './Icon';

/**
 * User-facing copy for every access/security outcome the backend can return.
 * Only the displayed label is normalised here: the backend stays authoritative
 * and no token, key, path or stack detail is ever surfaced.
 */
export const ERROR_COPY = {
  ACCESS_DENIED: {
    title: 'Access denied',
    text: 'This document is not authorized for your account. No content was released.',
  },
  ACCESS_RECEIVER_UNAUTHORIZED: {
    title: 'Access denied',
    text: 'This QR is bound to a different User ID. No content was released and the attempt is recorded.',
  },
  ACCESS_REVOKED: {
    title: 'Access revoked',
    text: 'The sender revoked this document. Every access surface is blocked.',
  },
  PACKAGE_REVOKED: {
    title: 'Access revoked',
    text: 'The sender revoked this document. Every access surface is blocked.',
  },
  QR_EXPIRED: {
    title: 'Access expired',
    text: 'This QR code has passed its expiry. Ask the sender for a fresh code.',
  },
  QR_INVALID: {
    title: 'Invalid QR',
    text: 'That QR code is not a valid Cipher Vault package.',
  },
  QR_REDEEMED: {
    title: 'QR already redeemed',
    text: 'This single-use QR has already been used.',
  },
  PACKAGE_ALREADY_REDEEMED: {
    title: 'QR already redeemed',
    text: 'This one-time package was already consumed. Ask the sender to generate a new QR.',
  },
  ACCESS_LOCATION_DENIED: {
    title: 'Outside the allowed area',
    text: 'Your current location is outside the delivery area set by the sender.',
  },
  ACCESS_LOCATION_FORBIDDEN: {
    title: 'Location not available',
    text: 'You are not an authorized party for this document, so its access locations are not shown to you.',
  },
  ACCESS_LOCATION_UNAVAILABLE: {
    title: 'No access recorded yet',
    text: 'No authorized receiver has accessed this document, so there is no access location to show.',
  },
  GEOFENCE_DENIED: {
    title: 'Outside the allowed area',
    text: 'Your current location is outside the delivery area set by the sender.',
  },
  PACKAGE_INVALID_STATUS: {
    title: 'Document unavailable',
    text: 'This package is no longer in a state that allows access.',
  },
  MFA_REQUIRED: {
    title: 'MFA required',
    text: 'Enable MFA in Settings before opening, downloading or using Local AI.',
  },
  MFA_FAILED: {
    title: 'Verification failed',
    text: 'That authentication code was not accepted. Check your authenticator app and try again.',
  },
  MFA_ALREADY_ENABLED: {
    title: 'MFA already enabled',
    text: 'Multi-factor authentication is already active on this account.',
  },
  INTEGRITY_VERIFICATION_FAILED: {
    title: 'Integrity check failed',
    text: 'The protected file did not match its stored fingerprint, so nothing was delivered.',
  },
  INTEGRITY_FAILED: {
    title: 'Integrity check failed',
    text: 'The protected file did not match its stored fingerprint, so nothing was delivered.',
  },
  DOCUMENT_DECRYPTION_FAILED: {
    title: 'Decryption blocked',
    text: 'The document could not be decrypted for this session, so no copy was released.',
  },
  DECRYPTION_FAILED: {
    title: 'Decryption blocked',
    text: 'The document could not be decrypted for this session, so no copy was released.',
  },
  AI_SERVICE_UNAVAILABLE: {
    title: 'Local AI unavailable',
    text: 'The local AI service is not reachable. Document access still works; only AI features are paused.',
  },
  AI_INDEXING_FAILED: {
    title: 'Indexing failed',
    text: 'This document could not be indexed locally. You can retry without affecting access.',
  },
  OLLAMA_UNAVAILABLE: {
    title: 'Local model unavailable',
    text: 'The local model runtime is not responding. Indexing and downloads still work.',
  },
  OCR_SERVICE_UNAVAILABLE: {
    title: 'OCR unavailable',
    text: 'Local OCR could not be started, so scanned pages were not read.',
  },
  OCR_MODEL_UNAVAILABLE: {
    title: 'OCR model missing',
    text: 'The local OCR models are not installed yet. Text-based documents still index normally.',
  },
  OCR_PROCESSING_FAILED: {
    title: 'OCR failed',
    text: 'This document could not be read by local OCR. Try a text-based file.',
  },
  PDF_EXTRACTION_FAILED: {
    title: 'Document unreadable',
    text: 'This PDF could not be parsed locally, so it was not indexed.',
  },
  DOCUMENT_READ_FAILED: {
    title: 'Document unreadable',
    text: 'The local reader could not extract text from this file type.',
  },
  RATE_LIMITED: {
    title: 'Too many attempts',
    text: 'This action was rate limited. Wait a moment before trying again.',
  },
  AUTH_UNAUTHORIZED: {
    title: 'Session expired',
    text: 'Your session is no longer valid. Sign in again to continue.',
  },
  AUTH_REQUIRED: {
    title: 'Sign in required',
    text: 'This action needs an authenticated session.',
  },
  AUTH_FORBIDDEN: {
    title: 'Not permitted',
    text: 'Your account is not allowed to perform this action.',
  },
  AUTH_INVALID_CREDENTIALS: {
    title: 'Sign in failed',
    text: 'That email and password combination was not recognized.',
  },
  UPLOAD_INVALID: {
    title: 'File not accepted',
    text: 'Choose a different file and try again.',
  },
  DOCUMENT_INVALID: {
    title: 'File not accepted',
    text: 'This document type cannot be protected.',
  },
  NOT_FOUND: {
    title: 'Not found',
    text: 'That record is no longer available.',
  },
  VALIDATION_ERROR: {
    title: 'Check the form',
    text: 'Some of the details provided were not accepted.',
  },
  INTERNAL_ERROR: {
    title: 'Something went wrong',
    text: 'The request could not be completed. Try again in a moment.',
  },
};

export const ERROR_TONE = {
  ACCESS_DENIED: 'danger',
  ACCESS_RECEIVER_UNAUTHORIZED: 'danger',
  ACCESS_REVOKED: 'danger',
  PACKAGE_REVOKED: 'danger',
  QR_EXPIRED: 'warn',
  QR_INVALID: 'danger',
  QR_REDEEMED: 'warn',
  PACKAGE_ALREADY_REDEEMED: 'warn',
  ACCESS_LOCATION_DENIED: 'warn',
  ACCESS_LOCATION_FORBIDDEN: 'warn',
  ACCESS_LOCATION_UNAVAILABLE: 'info',
  GEOFENCE_DENIED: 'warn',
  PACKAGE_INVALID_STATUS: 'warn',
  MFA_REQUIRED: 'warn',
  RATE_LIMITED: 'warn',
  AI_SERVICE_UNAVAILABLE: 'warn',
  OLLAMA_UNAVAILABLE: 'warn',
  OCR_SERVICE_UNAVAILABLE: 'warn',
  OCR_MODEL_UNAVAILABLE: 'warn',
  INTEGRITY_VERIFICATION_FAILED: 'danger',
  INTEGRITY_FAILED: 'danger',
  DOCUMENT_DECRYPTION_FAILED: 'danger',
  DECRYPTION_FAILED: 'danger',
};

const ICON_BY_TONE = {
  danger: 'ban',
  warn: 'alert',
  info: 'info',
  ok: 'checkCircle',
};

/**
 * Parses the `CODE: message` strings the pages already build, then renders a
 * calm, plain-language panel. The raw backend message is used only as a last
 * resort and only when it is not an internal-looking string.
 */
export function normalizeFailure(raw) {
  if (!raw) return null;
  const text = String(raw);
  const match = text.match(/^([A-Z][A-Z_]+):\s*([\s\S]*)$/);
  const code = match ? match[1] : null;
  const known = code ? ERROR_COPY[code] : null;
  const detail = match ? match[2].trim() : text.trim();
  const internal =
    /stack|at\s+\w+\s*\(|mongodb|mongoose|\/[a-z\\]+\\|\.js:|\{\"|select |insert |update |find\(/i.test(detail);
  return {
    code: known ? code : code || 'REQUEST_FAILED',
    known: Boolean(known),
    tone: (code && ERROR_TONE[code]) || 'danger',
    title: known ? known.title : 'Request failed',
    text: known ? known.text : internal || !detail ? 'The request could not be completed. Try again in a moment.' : detail,
  };
}

export default function ErrorState({ code, message, raw, onRetry, compact }) {
  const failure = code || message
    ? normalizeFailure(code ? `${code}${message ? `: ${message}` : ''}` : message)
    : normalizeFailure(raw);
  if (!failure) return null;
  if (compact) {
    return (
      <div className={`error`} role="alert">
        <strong>{failure.title}.</strong> {failure.text}
      </div>
    );
  }
  return (
    <div className={`alert ${failure.tone === 'warn' ? 'warn' : 'error'}`} role="alert">
      <Icon name={ICON_BY_TONE[failure.tone] || 'alert'} />
      <div className="alert-body">
        <span className="alert-code">{failure.code}</span>
        <div className="alert-title">{failure.title}</div>
        <div>{failure.text}</div>
        {onRetry ? (
          <button type="button" className="secondary sm" style={{ marginTop: '0.6rem' }} onClick={onRetry}>
            Try again
          </button>
        ) : null}
      </div>
    </div>
  );
}