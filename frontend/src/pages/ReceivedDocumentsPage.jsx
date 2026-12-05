import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { saveBlobToDevice, openBlobInNewTab } from '../services/delivery';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import StatusBadge, { AiBadge, WatermarkBadge } from '../components/StatusBadge';
import StatCard from '../components/StatCard';
import EmptyState from '../components/EmptyState';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';
import AccessLocationPanel from '../components/AccessLocationPanel';
import { StatSkeleton, SkeletonRows } from '../components/Skeleton';

const LOCATION_KEY = 'cv_receiver_location';

const BLOCKED_COPY = {
  PACKAGE_REVOKED: 'Access was revoked by the sender. Download and Local AI are blocked.',
  QR_EXPIRED: 'This QR has expired. Download and Local AI are blocked.',
  PACKAGE_ALREADY_REDEEMED: 'This one-time package was already consumed by another receiver.',
  PACKAGE_INVALID_STATUS: 'This package is no longer valid.',
  ACCESS_LOCATION_DENIED: 'You are outside the allowed area for this document.',
};

function readStoredLocation() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCATION_KEY) || 'null');
    if (raw && Number.isFinite(Number(raw.latitude)) && Number.isFinite(Number(raw.longitude))) return raw;
  } catch {
    /* ignore unreadable storage */
  }
  return { latitude: '', longitude: '' };
}

function formatDate(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

export default function ReceivedDocumentsPage() {
  const { token, user } = useAuth();
  const navigate = useNavigate();

  const [documents, setDocuments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [preview, setPreview] = useState(null);
  const [locationFor, setLocationFor] = useState(null);
  const [filter, setFilter] = useState('all');
  const [location, setLocation] = useState(readStoredLocation);
  const [locating, setLocating] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.receivedDocuments(token);
      setDocuments(res.data.documents || []);
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const hasLocation = Number.isFinite(Number(location.latitude)) && Number.isFinite(Number(location.longitude));

  const counts = useMemo(() => {
    const base = { total: documents.length, available: 0, blocked: 0, aiReady: 0 };
    documents.forEach((d) => {
      if (d.canDownload) base.available += 1;
      else base.blocked += 1;
      if (d.aiStatus === 'ready') base.aiReady += 1;
    });
    return base;
  }, [documents]);

  const rows = useMemo(() => {
    if (filter === 'all') return documents;
    if (filter === 'available') return documents.filter((d) => d.canDownload);
    if (filter === 'blocked') return documents.filter((d) => !d.canDownload);
    if (filter === 'ai') return documents.filter((d) => d.aiStatus === 'ready');
    return documents;
  }, [documents, filter]);

  function saveLocation(next) {
    setLocation(next);
    try {
      localStorage.setItem(LOCATION_KEY, JSON.stringify(next));
    } catch {
      /* storage is optional */
    }
  }

  function useMyLocation() {
    if (!navigator.geolocation) {
      setError('This browser does not expose a geolocation API. Enter coordinates manually.');
      return;
    }
    setLocating(true);
    setError('');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        saveLocation({
          latitude: pos.coords.latitude.toFixed(6),
          longitude: pos.coords.longitude.toFixed(6),
        });
        setLocating(false);
      },
      () => {
        setError('Location permission denied. Enter your coordinates manually to satisfy the geofence.');
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  /**
   * Single authorized delivery path for view, download and AI. The backend
   * re-validates authorization, expiry, geofence, revocation, one-time use and
   * integrity on every call; nothing here is a security decision.
   */
  async function deliver(doc, mode) {
    setError('');
    setNotice('');

    if (!user?.mfaEnabled) {
      setError('MFA_REQUIRED: Enable MFA in Settings before opening or downloading a document.');
      return;
    }
    if (!hasLocation) {
      setError('Set your location first — every delivery is checked against the document geofence.');
      return;
    }

    setBusyId(`${doc.id}:${mode}`);
    try {
      const res = await api.downloadDocumentById(
        token,
        doc.id,
        {
          latitude: Number(location.latitude),
          longitude: Number(location.longitude),
        },
        mode === 'view' ? 'inline' : 'attachment'
      );

      if (mode === 'view') {
        const url = openBlobInNewTab(res.blob);
        setPreview({
          doc,
          url,
          filename: res.filename,
          mimeType: res.mimeType,
          size: res.blob.size,
          watermark: res.watermark,
        });
        setNotice(
          res.watermark?.state === 'applied'
            ? `Opened ${res.filename} — dynamic watermark applied for ${res.watermark.receiverUserId}.`
            : `Opened ${res.filename} — this format could not be watermarked safely.`
        );
      } else {
        saveBlobToDevice(res.blob, res.filename);
        setNotice(
          res.watermark?.state === 'applied'
            ? `Saved ${res.filename} (${res.blob.size} bytes) with a dynamic watermark for ${res.watermark.receiverUserId}.`
            : `Saved ${res.filename} (${res.blob.size} bytes). This format could not be watermarked safely.`
        );
      }
      await load();
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  }

  async function askAi(doc) {
    setBusyId(`${doc.id}:ai`);
    setError('');
    try {
      // Local AI indexes the verified document text, not the watermarked copy.
      const res = await api.aiSourceById(token, doc.id, {
        latitude: Number(location.latitude),
        longitude: Number(location.longitude),
      });
      sessionStorage.setItem(
        'cv_redeemed',
        JSON.stringify({
          packageId: doc.id,
          originalName: res.data.originalName,
          mimeType: res.data.mimeType,
          contentBase64: res.data.contentBase64,
        })
      );
      navigate(`/app/workspace?package=${doc.id}`);
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  }

  const firstLoad = loading && documents.length === 0;

  return (
    <div>
      <PageHeader
        eyebrow="Incoming packages"
        title="Received documents"
        subtitle="Documents shared with your User ID. Every action below is re-authorized by the server on each request."
        actions={
          <button type="button" className="secondary" onClick={load} disabled={loading}>
            <Icon name="refresh" />
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />

      {!user?.mfaEnabled && (
        <div className="warn" role="status">
          <strong>MFA is not enabled.</strong> Viewing, downloading and Local AI stay blocked until it is enabled
          in <Link to="/app/settings">Security &amp; settings</Link>.
        </div>
      )}

      <section className="panel location-panel">
        <div className="location-head">
          <div>
            <h3>
              <Icon name="search" size={14} /> Delivery location
            </h3>
            <p>
              The geofence is enforced server-side. Use your current position or enter coordinates within{' '}
              {documents[0]?.radiusMeters ? `${documents[0].radiusMeters} m` : 'the allowed radius'} of the sender.
            </p>
          </div>
          <button type="button" className="secondary" onClick={useMyLocation} disabled={locating}>
            <Icon name="search" />
            {locating ? 'Locating…' : 'Use my location'}
          </button>
        </div>
        <div className="field-row" style={{ marginTop: '0.9rem' }}>
          <div className="field">
            <label htmlFor="recv-lat">Latitude</label>
            <input
              id="recv-lat"
              inputMode="decimal"
              value={location.latitude}
              onChange={(e) => saveLocation({ ...location, latitude: e.target.value })}
              placeholder="19.0760"
            />
          </div>
          <div className="field">
            <label htmlFor="recv-lon">Longitude</label>
            <input
              id="recv-lon"
              inputMode="decimal"
              value={location.longitude}
              onChange={(e) => saveLocation({ ...location, longitude: e.target.value })}
              placeholder="72.8777"
            />
          </div>
        </div>
        <div className={`inline-state ${hasLocation ? 'ok' : 'warn'}`}>
          {hasLocation
            ? `Location set: ${Number(location.latitude).toFixed(4)}, ${Number(location.longitude).toFixed(4)}`
            : 'No location set — set one before opening or downloading.'}
        </div>
      </section>

      {error ? <ErrorState raw={error} /> : null}
      {notice ? <div className="success">{notice}</div> : null}

      {firstLoad ? (
        <StatSkeleton count={4} />
      ) : (
        <div className="stat-row">
          <StatCard label="Shared with you" icon="inbox" value={counts.total} foot="Authorized by senders" />
          <StatCard label="Available now" icon="checkCircle" tone="ok" value={counts.available} foot="Policy allows delivery" />
          <StatCard label="Blocked" icon="ban" tone="danger" value={counts.blocked} foot="Expiry, revoke or geofence" />
          <StatCard label="AI ready" icon="spark" tone="sage" value={counts.aiReady} foot="Indexed locally" />
        </div>
      )}

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Filter documents">
          {[
            { key: 'all', label: 'All' },
            { key: 'available', label: 'Available' },
            { key: 'blocked', label: 'Blocked' },
            { key: 'ai', label: 'AI ready' },
          ].map((f) => (
            <button
              key={f.key}
              type="button"
              className={filter === f.key ? 'segment active' : 'segment'}
              onClick={() => setFilter(f.key)}
              aria-pressed={filter === f.key}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span className="muted small">
          Showing {rows.length} of {documents.length}
        </span>
      </div>

      {firstLoad ? (
        <div className="panel">
          <SkeletonRows rows={4} columns={5} />
        </div>
      ) : rows.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon="inbox"
            title="No AI-ready documents."
            action={
              <button type="button" className="secondary" onClick={() => setFilter('all')}>
                Show all documents
              </button>
            }
          >
            {documents.length === 0
              ? `No documents are shared with your User ID (${user?.userId}) yet. A sender must authorize it explicitly.`
              : 'Open an available document to index it locally, then ask questions with page-level sources.'}
          </EmptyState>
        </div>
      ) : (
        <div className="panel">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Sender</th>
                  <th>Status</th>
                  <th>Local AI</th>
                  <th>Expires</th>
                  <th>Last accessed</th>
                  <th className="right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((doc) => {
                  const busy = (mode) => busyId === `${doc.id}:${mode}`;
                  const disabled = !doc.canDownload || busyId !== null;
                  return (
                    <tr key={doc.id} className={doc.canDownload ? '' : 'row-muted'}>
                      <td data-label="Document">
                        <div className="doc-name">{doc.originalName}</div>
                        <div className="muted small">
                          {doc.mimeType} · {doc.size} bytes
                          {doc.oneTimeUse ? ' · one-time' : ' · multi-use'}
                          {doc.redeemedByYou ? ' · consumed on this access' : ''}
                        </div>
                      </td>
                      <td data-label="Sender">
                        <div>{doc.senderName}</div>
                        <div className="muted small">{doc.senderUserId || doc.senderEmail}</div>
                      </td>
                      <td data-label="Status">
                        <StatusBadge status={doc.status} />
                        {doc.blockedReason && (
                          <div className="muted small block-reason">
                            {BLOCKED_COPY[doc.blockedReason] || 'Access blocked by policy.'}
                          </div>
                        )}
                      </td>
                      <td data-label="Local AI"><AiBadge status={doc.aiStatus} /></td>
                      <td className="muted small" data-label="Expires">{formatDate(doc.expiresAt)}</td>
                      <td className="muted small" data-label="Last accessed">
                        {doc.lastAccessedAt ? formatDate(doc.lastAccessedAt) : 'Never'}
                        <div>{doc.accessCount} successful access{doc.accessCount === 1 ? '' : 'es'}</div>
                      </td>
                      <td className="right" data-label="Actions">
                        <div className="row-actions">
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={disabled}
                            onClick={() => deliver(doc, 'view')}
                            title={doc.canDownload ? 'Preview after a fresh server-side check' : 'Blocked by policy'}
                          >
                            {busy('view') ? 'Working…' : 'View'}
                          </button>
                          <button
                            type="button"
                            className="sm"
                            disabled={disabled}
                            onClick={() => deliver(doc, 'download')}
                            title={doc.canDownload ? 'Save to this device' : 'Blocked by policy'}
                          >
                            {busy('download') ? 'Saving…' : 'Download'}
                          </button>
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={disabled}
                            onClick={() => askAi(doc)}
                            title={
                              doc.aiStatus === 'ready'
                                ? 'Open the Local AI workspace'
                                : 'Opens the document locally, then indexes it for Local AI'
                            }
                          >
                            {busy('ai') ? 'Preparing…' : 'Ask AI'}
                          </button>
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={busyId !== null}
                            onClick={() => setLocationFor(doc)}
                            title="Show where this document was sent from and where you accessed it"
                          >
                            <Icon name="grid" size={13} />
                            Access Location
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {locationFor && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Document access location"
          onClick={(event) => {
            if (event.target === event.currentTarget) setLocationFor(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setLocationFor(null);
          }}
        >
          <div className="modal modal-wide">
            <AccessLocationPanel
              token={token}
              packageId={locationFor.id}
              perspective="RECEIVER"
              documentName={locationFor.originalName}
              onClose={() => setLocationFor(null)}
            />
            <div className="modal-actions" style={{ marginTop: '0.5rem' }}>
              <button type="button" className="secondary" onClick={() => setLocationFor(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="panel preview-panel">
          <div className="preview-head">
            <div>
              <div className="row-actions" style={{ justifyContent: 'flex-start' }}>
                <strong>{preview.filename}</strong>
                <WatermarkBadge watermark={preview.watermark} filename={preview.filename} />
              </div>
              <div className="muted small">
                {preview.mimeType} · {preview.size} bytes · previewed from an authorized in-memory copy
              </div>
            </div>
            <div className="row-actions">
              <button type="button" className="secondary sm" onClick={() => setPreview(null)}>
                Dismiss
              </button>
            </div>
          </div>
          <p className="muted small">
            The document is open in a new tab. Use the Download action in the table to save the file to this device.
          </p>
        </div>
      )}

      <div className="panel info-panel">
        <h3>How access is enforced</h3>
        <p className="muted small">
          Authentication → MFA → authorized receiver User ID → QR/expiry → geofence → revocation → one-time use →
          integrity verification → decryption → delivery. Plaintext is never written to the server, encryption keys and
          storage paths are never returned, and every attempt is recorded in Access History.
        </p>
        <p className="muted small" style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', marginBottom: 0 }}>
          <Icon name="lock" size={14} />
          <span>
            Every delivered copy carries a dynamic watermark with your name, User ID and the delivery time. The stored
            encrypted original is never modified, and the watermark is applied only after all checks pass.
          </span>
        </p>
      </div>
    </div>
  );
}