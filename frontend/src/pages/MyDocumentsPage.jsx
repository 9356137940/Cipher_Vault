import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import StatusBadge from '../components/StatusBadge';
import StatCard from '../components/StatCard';
import EmptyState from '../components/EmptyState';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';
import AccessLocationPanel from '../components/AccessLocationPanel';
import { StatSkeleton, SkeletonRows } from '../components/Skeleton';

function formatDate(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

export default function MyDocumentsPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [packages, setPackages] = useState([]);
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [qr, setQr] = useState(null);
  const [locationFor, setLocationFor] = useState(null);
  const [filter, setFilter] = useState('all');

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const [list, audit] = await Promise.all([api.listPackages(token), api.audit(token)]);
      setPackages(list.data.packages || []);
      const mine = new Set((list.data.packages || []).map((p) => String(p.id)));
      setEvents((audit.data.events || []).filter((e) => e.packageId && mine.has(String(e.packageId))));
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const activityByPackage = useMemo(() => {
    const map = new Map();
    events.forEach((e) => {
      const key = String(e.packageId);
      const current = map.get(key);
      if (!current || new Date(e.timestamp) > new Date(current.timestamp)) {
        map.set(key, e);
      }
    });
    return map;
  }, [events]);

  const counts = useMemo(() => {
    const base = { total: packages.length, active: 0, expired: 0, revoked: 0, redeemed: 0, accessEvents: 0, denied: 0 };
    packages.forEach((p) => {
      if (base[p.status.toLowerCase()] !== undefined) base[p.status.toLowerCase()] += 1;
    });
    events.forEach((e) => {
      if (e.success) base.accessEvents += 1;
      else base.denied += 1;
    });
    return base;
  }, [packages, events]);

  const rows = useMemo(() => {
    if (filter === 'all') return packages;
    return packages.filter((p) => p.status === filter);
  }, [packages, filter]);

  async function revoke(pkg) {
    const confirmed = window.confirm(
      'Emergency Revoke\n\n' +
        `Revoke access to "${pkg.originalName}"? Every future access attempt with this document and its QR — ` +
        'validation, download and Local AI — will be blocked immediately. This cannot be undone.'
    );
    if (!confirmed) return;
    setBusyId(pkg.id);
    setError('');
    setNotice('');
    try {
      await api.revokePackage(token, pkg.id);
      setNotice(`${pkg.originalName} is revoked. Existing QR codes no longer work.`);
      await load();
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  }

  async function showQr(pkg) {
    setBusyId(pkg.id);
    setError('');
    setNotice('');
    try {
      const res = await api.packageQr(token, pkg.id);
      setQr({ packageId: pkg.id, name: pkg.originalName, ...res.data.qr });
      setNotice('A fresh QR was generated. The previous QR code for this document is no longer valid.');
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  }

  const qrName = qr?.name || packages.find((p) => String(p.id) === String(qr?.packageId))?.originalName;
  const firstLoad = loading && packages.length === 0;

  return (
    <div>
      <PageHeader
        eyebrow="Protected assets"
        title="My documents"
        subtitle="Documents you have protected, with their real policy state. Generating a new QR invalidates the previous one."
        actions={
          <Link to="/app/upload" className="btn">
            <Icon name="upload" />
            New secure package
          </Link>
        }
      />

      {error ? <ErrorState raw={error} onRetry={load} /> : null}
      {notice ? <div className="success">{notice}</div> : null}

      {firstLoad ? (
        <StatSkeleton count={6} />
      ) : (
        <div className="stat-row">
          <StatCard label="Documents" icon="file" value={counts.total} foot="Protected by you" />
          <StatCard label="Active shares" icon="shield" tone="ok" value={counts.active} foot="QR currently valid" />
          <StatCard label="Successful access" icon="checkCircle" tone="sage" value={counts.accessEvents} foot="On your packages" />
          <StatCard label="Blocked attempts" icon="ban" tone="danger" value={counts.denied} foot="Stopped by policy" />
          <StatCard label="Revoked" icon="ban" tone="danger" value={counts.revoked} foot="Emergency revoke" />
          <StatCard label="Expired" icon="clock" tone="warn" value={counts.expired} foot="Past validity window" />
        </div>
      )}

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Filter documents">
          {[
            { key: 'all', label: 'All' },
            { key: 'ACTIVE', label: 'Active' },
            { key: 'EXPIRED', label: 'Expired' },
            { key: 'REDEEMED', label: 'Redeemed' },
            { key: 'REVOKED', label: 'Revoked' },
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
          Showing {rows.length} of {packages.length}
        </span>
      </div>

      {firstLoad ? (
        <div className="panel">
          <SkeletonRows rows={5} columns={5} />
        </div>
      ) : rows.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon="file"
            title="No protected documents yet."
            action={
              <Link to="/app/upload" className="btn">
                <Icon name="upload" />
                Protect a document
              </Link>
            }
          >
            Protect a file to create an encrypted package with a geofence, an expiry and a one-time QR code.
          </EmptyState>
        </div>
      ) : (
        <div className="panel">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Authorized receivers</th>
                  <th>Status</th>
                  <th>QR</th>
                  <th>Expires</th>
                  <th>Last activity</th>
                  <th className="right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => {
                  const last = activityByPackage.get(String(p.id));
                  const busy = busyId === p.id;
                  return (
                    <tr key={p.id} className={p.status === 'ACTIVE' ? '' : 'row-muted'}>
                      <td data-label="Document">
                        <div className="doc-name">{p.originalName}</div>
                        <div className="muted small">
                          {p.mimeType} · {p.size} bytes · {p.radiusMeters} m radius ·{' '}
                          {p.oneTimeUse ? 'one-time' : 'multi-use'}
                        </div>
                      </td>
                      <td data-label="Receivers">
                        {(p.allowedReceiverIds || []).length > 0 ? (
                          <div className="tag-list">
                            {p.allowedReceiverIds.map((id) => (
                              <span key={id} className="tag">{id}</span>
                            ))}
                          </div>
                        ) : (
                          <span className="muted small">Unrestricted (QR holders)</span>
                        )}
                      </td>
                      <td data-label="Status">
                        <StatusBadge status={p.status} />
                        {p.status === 'REVOKED' && <div className="muted small block-reason">Access permanently blocked</div>}
                      </td>
                      <td className="muted small" data-label="QR">
                        {p.status === 'ACTIVE' ? 'Valid' : 'Disabled'}
                        <div>{p.oneTimeUse ? 'Single use' : 'Reusable'}</div>
                      </td>
                      <td className="muted small" data-label="Expires">{formatDate(p.expiresAt)}</td>
                      <td className="muted small" data-label="Last activity">
                        {last ? (
                          <>
                            <div>{last.eventType.replace(/_/g, ' ')}</div>
                            <div>
                              {last.success ? 'ALLOWED' : 'DENIED'} · {formatDate(last.timestamp)}
                            </div>
                          </>
                        ) : (
                          'No access yet'
                        )}
                      </td>
                      <td className="right" data-label="Actions">
                        <div className="row-actions">
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={p.status !== 'ACTIVE' || busy}
                            onClick={() => showQr(p)}
                            title={p.status === 'ACTIVE' ? 'Generate a fresh QR code' : 'Only active packages can issue a QR'}
                          >
                            {busy ? 'Working…' : 'QR'}
                          </button>
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={busy}
                            onClick={() => setLocationFor(p)}
                            title="Show the sender location, the geofence radius and where an authorized receiver accessed this document"
                          >
                            <Icon name="grid" size={13} />
                            Access Location
                          </button>
                          <button
                            type="button"
                            className="secondary sm"
                            onClick={() => navigate(`/app/audit?package=${p.id}`)}
                          >
                            History
                          </button>
                          <button
                            type="button"
                            className="danger sm"
                            disabled={p.status === 'REVOKED' || busy}
                            onClick={() => revoke(p)}
                            title={
                              p.status === 'REVOKED'
                                ? 'This package is already revoked'
                                : 'Immediately blocks validation, download and Local AI'
                            }
                          >
                            {busy ? 'Working…' : 'Emergency Revoke'}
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
              perspective="SENDER"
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

      {qr && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Secure package QR code"
          onClick={(event) => {
            if (event.target === event.currentTarget) setQr(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setQr(null);
          }}
        >
          <div className="modal">
            <div className="panel-head">
              <h3 style={{ margin: 0 }}>Secure QR</h3>
              <button type="button" className="ghost icon-only" onClick={() => setQr(null)} aria-label="Close QR dialog">
                <Icon name="close" />
              </button>
            </div>
            <div className="muted small" style={{ marginBottom: '0.75rem' }}>{qrName}</div>
            <img
              src={qr.dataUrl}
              alt="Secure package QR code"
              width={220}
              height={220}
              style={{ width: 'min(220px, 60vw)', background: '#fff', padding: 10, borderRadius: 12, display: 'block', margin: '0 auto' }}
            />
            <p className="hint" style={{ marginTop: '0.75rem' }}>
              <Icon name="info" size={12} /> Share this code with an authorized receiver. Each QR generation
              invalidates the previous one.
            </p>
            <label className="eyebrow" htmlFor="qr-payload-modal" style={{ marginTop: '0.75rem' }}>
              QR payload · token only
            </label>
            <textarea id="qr-payload-modal" readOnly rows={3} value={qr.payload} />
            <div className="modal-actions">
              <button type="button" className="secondary" onClick={() => setQr(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}