import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';
import { SkeletonRows } from '../components/Skeleton';

const REASON_LABELS = {
  ACCESS_RECEIVER_UNAUTHORIZED: 'Unauthorized receiver',
  ACCESS_REVOKED: 'Access revoked',
  QR_EXPIRED: 'QR expired',
  QR_INVALID: 'Invalid QR',
  PACKAGE_REVOKED: 'Access revoked',
  PACKAGE_ALREADY_REDEEMED: 'QR already redeemed',
  ACCESS_LOCATION_DENIED: 'Outside geofence',
  MFA_FAILED: 'MFA verification failed',
  MFA_REQUIRED: 'MFA required',
  AUTH_INVALID_CREDENTIALS: 'Invalid credentials',
  INTEGRITY_VERIFICATION_FAILED: 'Integrity verification failed',
  DOCUMENT_DECRYPTION_FAILED: 'Decryption failed',
  ACCESS_DENIED: 'Unauthorized receiver',
};

const ACTION_LABELS = {
  QR_SCAN: 'QR validation',
  QR_EXPIRED: 'QR validation',
  ACCESS_GRANTED: 'Document access',
  ACCESS_DENIED: 'Document access',
  UNAUTHORIZED_RECEIVER_ATTEMPT: 'Document access',
  ACCESS_LOCATION_DENIED: 'Document access',
  PACKAGE_ALREADY_REDEEMED: 'Document access',
  PACKAGE_REVOKED: 'Document access',
  DOCUMENT_DECRYPTED: 'Decryption',
  DOCUMENT_DOWNLOAD: 'Document download',
  DOCUMENT_REACCESSED: 'Document download',
  PACKAGE_REDEEMED: 'Document access',
  DOCUMENT_CREATED: 'Document protection',
  AI_SESSION_STARTED: 'Local AI session',
  AI_ACCESS_DENIED: 'Local AI session',
  MFA_FAILED: 'Authentication',
  MFA_ENABLED: 'Authentication',
  LOGIN_SUCCESS: 'Authentication',
  LOGIN_FAILED: 'Authentication',
  LOGIN_MFA_REQUIRED: 'Authentication',
  USER_REGISTERED: 'Registration',
  QR_GENERATED: 'QR generation',
};

export default function AuditPage() {
  const { token } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [resultFilter, setResultFilter] = useState('all');

  const packageFilter = searchParams.get('package') || '';

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .audit(token)
      .then((res) => {
        if (active) setEvents(res.data.events || []);
      })
      .catch((err) => {
        if (active) setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  const rows = useMemo(
    () =>
      events
        .filter((e) => (resultFilter === 'all' ? true : resultFilter === 'allowed' ? e.success : !e.success))
        .filter((e) => (packageFilter ? String(e.packageId) === String(packageFilter) : true))
        .map((e) => ({
          id: e.id,
          time: new Date(e.timestamp).toISOString().replace('T', ' ').slice(0, 19),
          user: e.actorName || e.actorEmail || e.actorUserId || 'System',
          sub: e.actorUserId || e.actorEmail || '',
          action: ACTION_LABELS[e.eventType] || e.eventType,
          result: e.success ? 'ALLOWED' : 'DENIED',
          reason: e.success ? (e.reason || 'Authorized receiver') : REASON_LABELS[e.reason] || e.reason || e.eventType,
          packageId: e.packageId || '—',
        })),
    [events, resultFilter, packageFilter]
  );

  const allowed = rows.filter((r) => r.result === 'ALLOWED').length;

  return (
    <div>
      <PageHeader
        eyebrow="Audit trail"
        title="Access history"
        subtitle="Every access attempt on your documents. Plaintext documents, keys and QR secrets are never stored here."
        meta={
          <>
            <span className="badge badge-ok">
              <span className="badge-dot" aria-hidden="true" />
              {allowed} allowed
            </span>
            <span className="badge badge-danger">
              <span className="badge-dot" aria-hidden="true" />
              {rows.length - allowed} denied
            </span>
          </>
        }
        actions={
          packageFilter ? (
            <button type="button" className="secondary" onClick={() => setSearchParams({})}>
              <Icon name="close" />
              Clear package filter
            </button>
          ) : null
        }
      />

      {error ? <ErrorState raw={error} /> : null}
      {packageFilter && (
        <div className="inline-state warn" style={{ marginBottom: '0.85rem' }}>
          Filtered to package {packageFilter}
        </div>
      )}

      <div className="toolbar">
        <div className="field" style={{ maxWidth: 220, marginBottom: 0 }}>
          <label htmlFor="audit-result">Result</label>
          <select id="audit-result" value={resultFilter} onChange={(e) => setResultFilter(e.target.value)}>
            <option value="all">All events</option>
            <option value="allowed">Allowed only</option>
            <option value="denied">Denied only</option>
          </select>
        </div>
        <span className="muted small">{rows.length} event{rows.length === 1 ? '' : 's'}</span>
      </div>

      <div className="panel">
        {loading && events.length === 0 ? (
          <SkeletonRows rows={6} columns={5} />
        ) : rows.length === 0 ? (
          <EmptyState icon="history" title="No recent security events.">
            Access attempts, deliveries and blocked operations will be listed here with their outcome.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Time (UTC)</th>
                  <th>User</th>
                  <th>Action</th>
                  <th>Result</th>
                  <th>Reason</th>
                  <th>Package</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={r.result === 'ALLOWED' ? '' : 'row-muted'}>
                    <td className="muted small mono" data-label="Time">{r.time}</td>
                    <td data-label="User">
                      {r.user}
                      {r.sub ? <div className="muted small">{r.sub}</div> : null}
                    </td>
                    <td data-label="Action">{r.action}</td>
                    <td data-label="Result">
                      <span className={`badge badge-${r.result === 'ALLOWED' ? 'ok' : 'danger'}`}>
                        <span className="badge-dot" aria-hidden="true" />
                        {r.result}
                      </span>
                    </td>
                    <td className="muted small" data-label="Reason">{r.reason}</td>
                    <td className="muted small mono" data-label="Package">
                      {r.packageId}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}