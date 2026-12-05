import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';

const PRESETS = [
  { value: '15m', label: '15 minutes' },
  { value: '1h', label: '1 hour' },
  { value: '6h', label: '6 hours' },
  { value: '24h', label: '24 hours' },
  { value: 'custom', label: 'Custom date/time' },
];

/** Allowed-radius presets, in meters. 'custom' switches to a typed value. */
const RADIUS_PRESETS = [
  { meters: '1000', label: '1 km' },
  { meters: '2000', label: '2 km' },
  { meters: '5000', label: '5 km' },
  { meters: '10000', label: '10 km' },
  { meters: 'custom', label: 'Custom' },
];

export default function UploadPage() {
  const { token, user } = useAuth();
  const [file, setFile] = useState(null);
  // Location Limit. ON means the receiver's position is a security restriction for
  // this package and is centred on the sender's own location. OFF means no
  // distance restriction — every other control still applies.
  const [locationLimitEnabled, setLocationLimitEnabled] = useState(true);
  // Deliberately empty: the package must never be created around a placeholder
  // centre. With the limit ON these must be detected or typed in before submit.
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [radiusPreset, setRadiusPreset] = useState('5000');
  const [customRadius, setCustomRadius] = useState('');
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState('');
  const [expiryPreset, setExpiryPreset] = useState('1h');
  const [customExpiresAt, setCustomExpiresAt] = useState('');
  const [oneTimeUse, setOneTimeUse] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [receiverQuery, setReceiverQuery] = useState('');
  const [receiverResults, setReceiverResults] = useState([]);
  const [selectedReceivers, setSelectedReceivers] = useState([]);
  const [receiverError, setReceiverError] = useState('');

  const radiusMeters = radiusPreset === 'custom' ? customRadius : radiusPreset;
  const hasSenderLocation =
    latitude.trim() !== '' && longitude.trim() !== ''
    && Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));

  function detectLocation() {
    setLocationError('');
    if (!navigator.geolocation) {
      setLocationError('This browser cannot detect your location. Enter coordinates manually.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLatitude(String(Number(pos.coords.latitude.toFixed(6))));
        setLongitude(String(Number(pos.coords.longitude.toFixed(6))));
        setLocating(false);
      },
      (err) => {
        setLocating(false);
        // Permission denied / unavailable / timeout are all recoverable: the sender
        // can retry or type the coordinates instead.
        if (err && err.code === 1) {
          setLocationError('Location permission denied. Allow location access and retry, or enter coordinates manually.');
        } else if (err && err.code === 3) {
          setLocationError('Location request timed out. Retry or enter coordinates manually.');
        } else {
          setLocationError('Location is unavailable. Retry or enter coordinates manually.');
        }
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  }

  useEffect(() => {
    const q = receiverQuery.trim();
    if (q.length < 2) {
      setReceiverResults([]);
      return undefined;
    }
    let active = true;
    const handle = setTimeout(() => {
      api
        .searchUsers(token, q)
        .then((res) => {
          if (active) setReceiverResults(res.data.users || []);
        })
        .catch((err) => {
          if (active) setReceiverError(err.message || 'User search failed');
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(handle);
    };
  }, [receiverQuery, token]);

  function toggleReceiver(user) {
    setSelectedReceivers((prev) =>
      prev.some((u) => u.userId === user.userId)
        ? prev.filter((u) => u.userId !== user.userId)
        : [...prev, { userId: user.userId, name: user.name, email: user.email }]
    );
  }

  async function onSubmit(e) {
    e.preventDefault();
    setError('');
    setResult(null);
    if (!file) {
      setError('UPLOAD_INVALID: Select a document to protect');
      return;
    }
    // Location Limit ON: never generate the QR without a real centre and radius.
    if (locationLimitEnabled) {
      if (!hasSenderLocation) {
        setError('VALIDATION_ERROR: Your location is required to create a location-limited QR.');
        setLocationError('Detect your location or enter coordinates before generating the QR.');
        return;
      }
      const radius = Number(radiusMeters);
      if (!Number.isFinite(radius) || radius <= 0 || radius > 100000) {
        setError('VALIDATION_ERROR: Allowed radius must be between 1 m and 100 km.');
        return;
      }
    }
    setLoading(true);
    try {
      const fd = new FormData();
      fd.append('document', file);
      fd.append('locationLimitEnabled', String(locationLimitEnabled));
      // Sent only when the limit is on; the backend stores nothing when it is off.
      if (locationLimitEnabled) {
        fd.append('latitude', latitude);
        fd.append('longitude', longitude);
        fd.append('radiusMeters', radiusMeters);
      }
      fd.append('oneTimeUse', String(oneTimeUse));
      fd.append(
        'allowedReceiverIds',
        JSON.stringify(selectedReceivers.map((u) => u.userId))
      );
      if (expiryPreset === 'custom') {
        fd.append('customExpiresAt', new Date(customExpiresAt).toISOString());
      } else {
        fd.append('expiryPreset', expiryPreset);
      }
      const res = await api.createPackage(token, fd);
      setResult(res.data);
    } catch (err) {
      setError(`${err.errorCode || 'UPLOAD_INVALID'}: ${err.message || 'Package creation failed'}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <PageHeader
        eyebrow="Sender flow"
        title="Protect a document"
        subtitle="Compress, encrypt with AES-256-GCM, attach the access policy, then generate a secure QR. The plaintext never leaves this form unencrypted."
      />

      {error ? <ErrorState raw={error} /> : null}

      <form className="panel form-narrow" onSubmit={onSubmit}>
        <div className="sources-title" style={{ marginBottom: '0.6rem' }}>1 · Document</div>
        <div className="field">
          <label htmlFor="upload-file">File to protect</label>
          <input id="upload-file" type="file" onChange={(e) => setFile(e.target.files?.[0] || null)} required />
          <p className="hint">Encrypted locally-side before upload with a per-package key.</p>
        </div>

        <div className="sources-title" style={{ margin: '1.4rem 0 0.6rem' }}>2 · Location access control</div>

        {/* Location Limit is a SECURITY setting. It is stored server-side with the
            access policy and cannot be changed by whoever holds the QR. */}
        <div className="loclimit-card">
          <div className="loclimit-head">
            <div>
              <div className="loclimit-title">Location Limit</div>
              <p className="loclimit-text">
                {locationLimitEnabled
                  ? 'Receiver location is a security restriction. The receiver must be inside the allowed radius to access this document.'
                  : 'Location-based access restriction is disabled. All other security controls remain active.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={locationLimitEnabled}
              aria-label="Location Limit"
              className={`switch${locationLimitEnabled ? ' is-on' : ''}`}
              onClick={() => {
                setLocationLimitEnabled((v) => !v);
                setLocationError('');
              }}
            >
              <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
              {locationLimitEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
        </div>

        {locationLimitEnabled && (
          <>
            <div className="field" style={{ marginTop: '0.9rem' }}>
              <span className="loclimit-label">Sender Location</span>
              <div className="loclimit-detect">
                <span className={`loclimit-status${hasSenderLocation ? ' is-ok' : ''}`}>
                  <Icon name={hasSenderLocation ? 'checkCircle' : 'info'} size={14} />
                  {hasSenderLocation
                    ? `Location detected · ${Number(latitude).toFixed(4)}, ${Number(longitude).toFixed(4)}`
                    : 'Location required — this becomes the centre of the access radius'}
                </span>
                <button type="button" className="secondary sm" onClick={detectLocation} disabled={locating}>
                  <Icon name="refresh" size={13} />
                  {locating ? 'Locating…' : hasSenderLocation ? 'Re-detect' : 'Detect my location'}
                </button>
              </div>
              {locationError && (
                <p className="loclimit-error" role="alert">
                  <Icon name="alert" size={13} /> {locationError}
                </p>
              )}
              <p className="hint">Stored server-side with the access policy. Never placed inside the QR code.</p>
            </div>

            <div className="field-row">
              <div className="field">
                <label htmlFor="upload-lat">Latitude</label>
                <input
                  id="upload-lat"
                  inputMode="decimal"
                  placeholder="e.g. 19.0760"
                  value={latitude}
                  onChange={(e) => setLatitude(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="upload-lon">Longitude</label>
                <input
                  id="upload-lon"
                  inputMode="decimal"
                  placeholder="e.g. 72.8777"
                  value={longitude}
                  onChange={(e) => setLongitude(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <span className="loclimit-label">Allowed Radius</span>
              <div className="locmap-controls" style={{ marginBottom: '0.5rem' }}>
                {RADIUS_PRESETS.map((preset) => (
                  <button
                    key={preset.meters}
                    type="button"
                    aria-pressed={radiusPreset === preset.meters}
                    className={`switch${radiusPreset === preset.meters ? ' is-on' : ''}`}
                    onClick={() => setRadiusPreset(preset.meters)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {radiusPreset === 'custom' && (
                <div className="field">
                  <label htmlFor="upload-radius">Custom radius (meters, 1 – 100000)</label>
                  <input
                    id="upload-radius"
                    type="number"
                    inputMode="numeric"
                    min="1"
                    max="100000"
                    placeholder="e.g. 7500"
                    value={customRadius}
                    onChange={(e) => setCustomRadius(e.target.value)}
                  />
                </div>
              )}
              <p className="hint">
                Receiver must be within {Number(radiusMeters) > 0 ? `${(Number(radiusMeters) / 1000).toFixed(Number(radiusMeters) % 1000 === 0 ? 0 : 2)} km` : 'this radius'} to access this document.
              </p>
            </div>
          </>
        )}

        <div className="field-row" style={{ marginTop: locationLimitEnabled ? '0.4rem' : '1rem' }}>
          <div className="field">
            <label htmlFor="upload-expiry">Expiry</label>
            <select id="upload-expiry" value={expiryPreset} onChange={(e) => setExpiryPreset(e.target.value)}>
              {PRESETS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>
          </div>
        </div>
        {expiryPreset === 'custom' && (
          <div className="field">
            <label htmlFor="upload-custom-expiry">Custom expiry (local time → stored as UTC)</label>
            <input
              id="upload-custom-expiry"
              type="datetime-local"
              value={customExpiresAt}
              onChange={(e) => setCustomExpiresAt(e.target.value)}
              required
            />
          </div>
        )}
        <div className="field">
          <div className="checkbox-row">
            <input
              id="upload-onetime"
              type="checkbox"
              checked={oneTimeUse}
              onChange={(e) => setOneTimeUse(e.target.checked)}
            />
            <label htmlFor="upload-onetime">One-time use — the QR stops working after a single redemption</label>
          </div>
        </div>

        <div className="sources-title" style={{ margin: '1.4rem 0 0.6rem' }}>3 · Authorized receivers</div>
        <div className="field">
          <label htmlFor="receiver-search">Search by name, email or User ID</label>
          <div className="input-shell">
            <input
              id="receiver-search"
              value={receiverQuery}
              onChange={(e) => setReceiverQuery(e.target.value)}
              placeholder="e.g. rahul.sharma or CV-1234"
            />
            <span className="input-affix" style={{ pointerEvents: 'none' }}>
              <Icon name="search" />
            </span>
          </div>
          <p className="hint">
            Only the selected accounts can redeem this QR. Authorization uses the unique User ID
            {user?.userId ? ` (yours is ${user.userId})` : ''}, never the display name. QR possession alone does not
            grant access.
          </p>
          {receiverError ? <ErrorState raw={receiverError} compact /> : null}
          {receiverQuery.trim().length >= 2 && receiverResults.length > 0 && (
            <div className="source-list" style={{ marginTop: '0.6rem' }}>
              {receiverResults.map((u) => {
                const chosen = selectedReceivers.some((s) => s.userId === u.userId);
                return (
                  <button
                    key={u.userId}
                    type="button"
                    className={`source-row${chosen ? ' is-chosen' : ''}`}
                    onClick={() => toggleReceiver(u)}
                    style={{ textAlign: 'left', width: '100%', background: chosen ? 'var(--accent-soft)' : 'var(--bg-2)' }}
                    aria-pressed={chosen}
                  >
                    <span className="source-file" aria-hidden="true">
                      <Icon name={chosen ? 'checkCircle' : 'user'} size={13} />
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span className="source-name">{u.name}</span>
                      <span className="muted small"> · {u.email} · {u.userId}</span>
                    </span>
                    <span className={`badge badge-${chosen ? 'ok' : 'muted'}`} style={{ marginLeft: 'auto' }}>
                      {chosen ? 'Selected' : 'Select'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {selectedReceivers.length > 0 && (
            <ul className="stack" style={{ listStyle: 'none', padding: 0, margin: '0.75rem 0 0' }}>
              {selectedReceivers.map((u) => (
                <li key={u.userId} className="row" style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', fontSize: '0.84rem' }}>
                  <span style={{ minWidth: 0 }}>
                    {u.name} <span className="muted small">· {u.userId}</span>
                  </span>
                  <button
                    type="button"
                    className="secondary sm"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => toggleReceiver(u)}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="row-actions" style={{ justifyContent: 'flex-start', marginTop: '1.25rem' }}>
          <button type="button" className="secondary" onClick={detectLocation} disabled={locating}>
            <Icon name="search" />
            {locating ? 'Locating…' : 'Use my location'}
          </button>
          <button type="submit" className={loading ? 'btn-loading' : ''} disabled={loading}>
            <Icon name="lock" />
            {loading ? 'Encrypting…' : 'Encrypt & generate QR'}
          </button>
        </div>
      </form>

      {result && (
        <div className="panel form-narrow" style={{ marginTop: '1.25rem' }}>
          <div className="panel-head">
            <h3>Package ready</h3>
            <span className={`badge badge-${result.package.status === 'ACTIVE' ? 'ok' : 'warn'}`}>
              <span className="badge-dot" aria-hidden="true" />
              {result.package.status}
            </span>
          </div>
          <p className="muted small">
            Expires (UTC): {new Date(result.package.expiresAt).toISOString()} ·{' '}
            {(result.package.allowedReceiverIds || []).length > 0
              ? `${result.package.allowedReceiverIds.length} authorized receiver(s)`
              : 'no receiver restriction (any authenticated holder of a valid QR)'}
          </p>
          <img
            src={result.qr.dataUrl}
            alt="Secure QR code"
            style={{ width: 'min(240px, 62vw)', height: 'auto', background: '#fff', padding: 12, borderRadius: 12, display: 'block' }}
          />
          <label className="eyebrow" htmlFor="upload-qr-payload">QR payload · token only, no plaintext</label>
          <textarea id="upload-qr-payload" readOnly rows={2} value={result.qr.payload} className="mono" />
          <div className="row-actions" style={{ justifyContent: 'flex-start', marginTop: '0.85rem' }}>
            <Link to="/app/documents" className="btn secondary">
              <Icon name="file" />
              View my documents
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}