import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Chart as ChartJS,
  ArcElement,
  Tooltip,
  Legend,
  CategoryScale,
  LinearScale,
  BarElement,
} from 'chart.js';
import { Doughnut, Bar } from 'react-chartjs-2';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import PageHeader from '../components/PageHeader';
import StatusBadge, { AiBadge } from '../components/StatusBadge';
import StatCard from '../components/StatCard';
import EmptyState from '../components/EmptyState';
import ErrorState from '../components/ErrorState';
import Icon from '../components/Icon';
import { StatSkeleton, SkeletonRows } from '../components/Skeleton';

ChartJS.register(ArcElement, Tooltip, Legend, CategoryScale, LinearScale, BarElement);

const ACTION_LABELS = {
  DOCUMENT_DOWNLOAD: 'Document downloaded',
  DOCUMENT_DECRYPTED: 'Document opened',
  DOCUMENT_REACCESSED: 'Document reopened',
  ACCESS_GRANTED: 'Document accessed',
  PACKAGE_REDEEMED: 'Document accessed',
  PACKAGE_REVOKED: 'Access revoked by sender',
  PACKAGE_ALREADY_REDEEMED: 'One-time package already used',
  ACCESS_LOCATION_DENIED: 'Outside allowed area',
  UNAUTHORIZED_RECEIVER_ATTEMPT: 'Unauthorized access attempt',
  ACCESS_DENIED: 'Access denied',
  QR_EXPIRED: 'QR expired',
  QR_SCAN: 'QR validated',
  QR_GENERATED: 'QR generated',
  DOCUMENT_CREATED: 'Document protected',
  AI_SESSION_STARTED: 'Local AI session',
  AI_ACCESS_DENIED: 'Local AI blocked',
  MFA_ENABLED: 'MFA enabled',
  MFA_FAILED: 'MFA verification failed',
  LOGIN_SUCCESS: 'Signed in',
  LOGIN_FAILED: 'Sign-in failed',
  LOGIN_MFA_REQUIRED: 'MFA required at sign-in',
  USER_REGISTERED: 'Account registered',
};

function labelFor(event) {
  return ACTION_LABELS[event.eventType] || event.eventType.replace(/_/g, ' ');
}

function timeOf(value) {
  if (!value) return '';
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const CHART_COLORS = {
  grid: 'rgba(133, 137, 128, 0.10)',
  tick: '#858980',
};

// Restrained status ramp: forest/sage greens, champagne amber, danger, neutral.
// No blue, no neon — five steps stay readable against the obsidian card.
const STATUS_CHART_COLORS = {
  ACTIVE: '#70a77a',
  REDEEMED: '#a8c7a0',
  EXPIRED: '#c49a55',
  REVOKED: '#c65d5d',
  INVALID: '#858980',
};

/**
 * Access Outcomes are read from real TransferEvent rows. An event only counts as an
 * access outcome if it is a document access attempt or its outcome, so sign-ins,
 * registrations, QR generation, AI indexing and MFA changes stay out of the chart.
 *
 * Every bucket is derived from the event's own `eventType`/`reason`, never assumed:
 * a bucket with no rows is simply absent. `PACKAGE_REVOKED` is a sender action that
 * succeeds, so it is classified by intent, not by the `success` flag.
 */
const ACCESS_OUTCOMES = [
  { key: 'granted', label: 'Granted', color: 'rgba(112, 167, 122, 0.75)' },
  { key: 'expired', label: 'Expired', color: 'rgba(196, 154, 85, 0.75)' },
  { key: 'revoked', label: 'Revoked', color: 'rgba(198, 93, 93, 0.75)' },
  { key: 'location', label: 'Location denied', color: 'rgba(196, 154, 85, 0.7)' },
  { key: 'unauthorized', label: 'Unauthorized receiver', color: 'rgba(198, 93, 93, 0.7)' },
  { key: 'redeemed', label: 'Already redeemed', color: 'rgba(133, 137, 128, 0.7)' },
  { key: 'integrity', label: 'Integrity failed', color: 'rgba(198, 93, 93, 0.85)' },
  { key: 'denied', label: 'Denied', color: 'rgba(198, 93, 93, 0.6)' },
];

// Access attempts that reached the receiver (a scan or a delivery attempt).
const ACCESS_ATTEMPT_TYPES = new Set([
  'QR_SCAN',
  'DOCUMENT_DECRYPTED',
  'DOCUMENT_REACCESSED',
  'DOCUMENT_DOWNLOAD',
  'DOCUMENT_DOWNLOAD_WATERMARKED',
  'DOCUMENT_AI_SOURCE',
  'AI_CHAT',
]);

// Sender-side outcomes that describe how a document ended up unavailable.
const ACCESS_OUTCOME_TYPES = new Set([
  'PACKAGE_REVOKED',
  'QR_EXPIRED',
  'ACCESS_LOCATION_DENIED',
  'ACCESS_DENIED',
  'ACCESS_GRANTED',
  'PACKAGE_REDEEMED',
  'PACKAGE_ALREADY_REDEEMED',
  'UNAUTHORIZED_RECEIVER_ATTEMPT',
  'INTEGRITY_VERIFICATION_FAILED',
]);

// The reason is more specific than the event type when both exist.
const REASON_OUTCOME = {
  ACCESS_LOCATION_DENIED: 'location',
  GEOFENCE_DENIED: 'location',
  ACCESS_RECEIVER_UNAUTHORIZED: 'unauthorized',
  UNAUTHORIZED_RECEIVER: 'unauthorized',
  ACCESS_REVOKED: 'revoked',
  PACKAGE_REVOKED: 'revoked',
  QR_EXPIRED: 'expired',
  PACKAGE_EXPIRED: 'expired',
  PACKAGE_ALREADY_REDEEMED: 'redeemed',
  QR_ALREADY_REDEEMED: 'redeemed',
  PACKAGE_REDEEMED: 'redeemed',
  INTEGRITY_VERIFICATION_FAILED: 'integrity',
  INTEGRITY_FAILED: 'integrity',
  ACCESS_DENIED: 'denied',
  QR_INVALID: 'denied',
};

const TYPE_OUTCOME = {
  PACKAGE_REVOKED: 'revoked',
  QR_EXPIRED: 'expired',
  ACCESS_LOCATION_DENIED: 'location',
  UNAUTHORIZED_RECEIVER_ATTEMPT: 'unauthorized',
  PACKAGE_ALREADY_REDEEMED: 'redeemed',
  INTEGRITY_VERIFICATION_FAILED: 'integrity',
};

export default function DashboardPage() {
  const { token, user } = useAuth();
  const [sent, setSent] = useState([]);
  const [received, setReceived] = useState([]);
  const [events, setEvents] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const [mine, theirs, audit, notes] = await Promise.all([
        api.listPackages(token).catch(() => ({ data: { packages: [] } })),
        api.receivedDocuments(token).catch(() => ({ data: { documents: [] } })),
        api.audit(token).catch(() => ({ data: { events: [] } })),
        api.notifications(token).catch(() => ({ data: { notifications: [], unreadCount: 0 } })),
      ]);
      setSent(mine.data.packages || []);
      setReceived(theirs.data.documents || []);
      setEvents(audit.data.events || []);
      setNotifications(notes.data.notifications || []);
      setUnread(notes.data.unreadCount || 0);
    } catch (err) {
      setError(`${err.errorCode || 'ERROR'}: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * Counts real access outcomes from the audit events. Nothing is invented: a
   * successful attempt lands in "Granted" only when the event itself is a grant
   * (or carries no blocking reason), and every blocked attempt is filed under the
   * specific reason the backend recorded.
   */
  const outcomes = useMemo(() => {
    const counts = new Map();
    let total = 0;
    let denied = 0;

    events.forEach((e) => {
      const type = e.eventType;
      const isAttempt = ACCESS_ATTEMPT_TYPES.has(type);
      const isOutcome = ACCESS_OUTCOME_TYPES.has(type);
      if (!isAttempt && !isOutcome) return;

      const reason = e.reason || null;
      const reasonOutcome = reason ? REASON_OUTCOME[reason] : null;
      const typeOutcome = TYPE_OUTCOME[type] || null;

      let key;
      if (reasonOutcome) {
        key = reasonOutcome;
      } else if (typeOutcome) {
        key = typeOutcome;
      } else if (e.success) {
        // Cleared the access chain. AI_CHAT is excluded because a blocked chat is
        // recorded as AI_ACCESS_DENIED, which is not an access outcome.
        key = type === 'AI_CHAT' ? null : 'granted';
      } else {
        key = 'denied';
      }
      if (!key) return;

      counts.set(key, (counts.get(key) || 0) + 1);
      total += 1;
      if (key !== 'granted') denied += 1;
    });

    const present = ACCESS_OUTCOMES.filter((o) => (counts.get(o.key) || 0) > 0);
    return {
      counts,
      total,
      denied,
      allowed: counts.get('granted') || 0,
      labels: present.map((o) => o.label),
      values: present.map((o) => counts.get(o.key)),
      colors: present.map((o) => o.color),
    };
  }, [events]);

  

  const stats = useMemo(() => {
    const all = [...sent, ...received];
    const unique = new Map();
    all.forEach((p) => {
      unique.set(String(p.id), p);
    });
    const docs = [...unique.values()];
    // Access counts come from the outcome classification above, not from a raw
    // success flag, so sign-ins and registrations are never reported as document
    // access.
    return {
      totalDocuments: docs.length,
      activeShares: docs.filter((d) => d.canDownload === undefined ? d.status === 'ACTIVE' : d.canDownload).length,
      successful: outcomes.allowed,
      denied: outcomes.denied,
      revoked: docs.filter((d) => d.status === 'REVOKED').length,
      expired: docs.filter((d) => d.status === 'EXPIRED').length,
      receivedAvailable: received.filter((d) => d.canDownload).length,
      aiReady: received.filter((d) => d.aiStatus === 'ready').length,
    };
  }, [sent, received, outcomes]);

  const statusChart = useMemo(() => {
    const map = { ACTIVE: 0, EXPIRED: 0, REDEEMED: 0, REVOKED: 0, INVALID: 0 };
    sent.forEach((p) => {
      map[p.status] = (map[p.status] || 0) + 1;
    });
    return map;
  }, [sent]);

  const recentDocuments = useMemo(() => {
    const docs = [...received, ...sent].map((d) => ({ ...d, direction: sent.some((s) => String(s.id) === String(d.id)) ? 'sent' : 'received' }));
    return docs
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, 6);
  }, [sent, received]);

  const recentActivity = useMemo(() => events.slice(0, 8), [events]);
  const firstLoad = loading && sent.length === 0 && received.length === 0 && events.length === 0;
  const outcomesLoading = loading && events.length === 0;

  return (
    <div>
      <PageHeader
        eyebrow="Security overview"
        title={`Welcome back, ${user?.name || user?.email || ''}`}
        subtitle="Live posture of your encrypted document exchange. Every figure is read from the API, never hardcoded."
        meta={
          <>
            <span className={`badge badge-${user?.mfaEnabled ? 'ok' : 'warn'}`}>
              <span className="badge-dot" aria-hidden="true" />
              {user?.mfaEnabled ? 'MFA enforced' : 'MFA not enabled'}
            </span>
            <span className="badge badge-muted">
              <Icon name="user" size={11} /> {user?.userId}
            </span>
          </>
        }
        actions={
          <>
            <button type="button" className="secondary" onClick={load} disabled={loading}>
              <Icon name="refresh" />
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
            <Link to="/app/upload" className="btn">
              <Icon name="upload" />
              Protect a document
            </Link>
          </>
        }
      />

      {error ? <ErrorState raw={error} onRetry={load} /> : null}

      {firstLoad ? (
        <StatSkeleton count={6} />
      ) : (
        <div className="stat-row">
          <StatCard
            label="Documents protected"
            icon="file"
            value={stats.totalDocuments}
            foot={`${sent.length} sent · ${received.length} received`}
          />
          <StatCard
            label="Active shares"
            icon="shield"
            tone="ok"
            value={stats.activeShares}
            foot={`${stats.receivedAvailable} ready to open`}
          />
          <StatCard
            label="Successful access"
            icon="checkCircle"
            tone="sage"
            value={stats.successful}
            foot="Cleared the full access chain"
          />
          <StatCard
            label="Blocked attempts"
            icon="ban"
            tone="danger"
            value={stats.denied}
            foot="Blocked by policy"
          />
          <StatCard
            label="AI ready documents"
            icon="spark"
            value={stats.aiReady}
            foot="Indexed for local Q&A"
          />
          <StatCard
            label="Revoked · expired"
            icon="alert"
            tone="warn"
            value={`${stats.revoked} · ${stats.expired}`}
            foot="Emergency revoke and lapsed QR"
          />
        </div>
      )}

      <div className="grid-2" style={{ marginBottom: '1.1rem' }}>
        <section className="panel">
          <div className="panel-head">
            <h3>Sent document status</h3>
            <span className="muted small">{sent.length} protected</span>
          </div>
          {loading && sent.length === 0 ? (
            <div className="skeleton" style={{ height: 180 }} />
          ) : sent.length === 0 ? (
            <EmptyState icon="file" title="No protected documents yet">
              Encrypt a file to generate your first package and QR code.
            </EmptyState>
          ) : (
            <div style={{ maxWidth: 320, margin: '0 auto' }}>
              <Doughnut
                data={{
                  labels: Object.keys(statusChart),
                  datasets: [{
                    data: Object.values(statusChart),
                    backgroundColor: Object.keys(statusChart).map((k) => STATUS_CHART_COLORS[k] || '#858980'),
                    borderColor: '#151815',
                    borderWidth: 2,
                    hoverOffset: 4,
                  }],
                }}
                options={{
                  maintainAspectRatio: false,
                  cutout: '66%',
                  plugins: {
                    legend: {
                      position: 'bottom',
                      labels: { color: '#858980', boxWidth: 8, boxHeight: 8, usePointStyle: true, pointStyle: 'circle', font: { size: 11 } },
                    },
                    tooltip: { callbacks: { label: (ctx) => `${ctx.label}: ${ctx.parsed}` } },
                  },
                }}
              />
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3>Access outcomes</h3>
            <span className="muted small">
              {outcomes.total > 0
                ? `${outcomes.total} access attempt${outcomes.total === 1 ? '' : 's'}`
                : 'No activity yet'}
            </span>
          </div>
          {outcomesLoading ? (
            <div className="skeleton" style={{ height: 180 }} />
          ) : outcomes.total === 0 ? (
            <EmptyState icon="activity" title="No access activity yet">
              Access attempts appear here as soon as a QR is scanned or a document is
              opened, denied or expired.
            </EmptyState>
          ) : (
            <Bar
              data={{
                labels: outcomes.labels,
                datasets: [{
                  label: 'Access attempts',
                  data: outcomes.values,
                  backgroundColor: outcomes.colors,
                  borderRadius: 6,
                  maxBarThickness: 64,
                }],
              }}
              options={{
                maintainAspectRatio: false,
                plugins: {
                  legend: { display: false },
                  tooltip: {
                    callbacks: {
                      label: (ctx) => {
                        const total = outcomes.total || 1;
                        const pct = Math.round((ctx.parsed.y / total) * 100);
                        return `${ctx.label}: ${ctx.parsed.y} (${pct}%)`;
                      },
                    },
                  },
                },
                scales: {
                  x: {
                    grid: { display: false },
                    ticks: { color: CHART_COLORS.tick, font: { size: 10 }, maxRotation: 30, minRotation: 0 },
                    border: { display: false },
                  },
                  y: {
                    beginAtZero: true,
                    grid: { color: CHART_COLORS.grid },
                    ticks: { color: CHART_COLORS.tick, precision: 0, font: { size: 11 } },
                    border: { display: false },
                  },
                },
              }}
            />
          )}
          {outcomes.total > 0 && (
            <p className="hint" style={{ marginTop: '0.75rem' }}>
              {outcomes.total} access attempt{outcomes.total === 1 ? '' : 's'} recorded ·{' '}
              {outcomes.allowed} granted · {outcomes.denied} blocked. Counted from the access
              history API; sign-ins and AI indexing are excluded.
            </p>
          )}
        </section>
      </div>

      <div className="grid-2">
        <section className="panel">
          <div className="panel-head">
            <h3>Recent documents</h3>
            <Link to="/app/received" className="small">View all received</Link>
          </div>
          {recentDocuments.length === 0 ? (
            <EmptyState icon="inbox" title="No documents yet">
              Protected and received documents will be listed here.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Direction</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recentDocuments.map((d) => (
                    <tr key={`${d.direction}-${d.id}`}>
                      <td data-label="Document">
                        <div className="doc-name">{d.originalName}</div>
                        <div className="muted small">
                          {d.senderName || 'You'} · {d.mimeType}
                        </div>
                      </td>
                      <td data-label="Direction">
                        <span className={`badge badge-${d.direction === 'sent' ? 'accent' : 'info'}`}>
                          {d.direction === 'sent' ? 'Sent' : 'Received'}
                        </span>
                      </td>
                      <td data-label="Status"><StatusBadge status={d.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h3>Recent security events</h3>
            <Link to="/app/audit" className="small">Full history</Link>
          </div>
          {recentActivity.length === 0 ? (
            <EmptyState icon="history" title="No recent security events">
              Every scan, delivery and blocked attempt is recorded for review.
            </EmptyState>
          ) : (
            <ul className="activity">
              {recentActivity.map((e) => (
                <li key={e.id} className={e.success ? 'ok' : 'denied'}>
                  <span className="activity-icon" aria-hidden="true">
                    <Icon name={e.success ? 'check' : 'close'} strokeWidth={2.2} />
                  </span>
                  <div>
                    <div className="activity-title">{labelFor(e)}</div>
                    <div className="activity-meta">
                      {e.actorName || e.actorEmail || e.actorUserId || 'System'}
                      {e.reason && !e.success ? ` · ${e.reason.replace(/_/g, ' ')}` : ''}
                    </div>
                  </div>
                  <div className="muted small right">{timeOf(e.timestamp)}</div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="panel" style={{ marginTop: '1.1rem' }}>
        <div className="panel-head">
          <h3>Security notifications</h3>
          <span className="muted small">
            {unread > 0 ? `${unread} unread` : 'All read'} · {notifications.length} total
          </span>
        </div>
        {notifications.length === 0 ? (
          <EmptyState icon="bell" title="No notifications">
            Access grants, denials and revocations will be surfaced here.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table compact">
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>State</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {notifications.slice(0, 6).map((n) => (
                  <tr key={n.id} className={n.read ? 'row-muted' : ''}>
                    <td data-label="Severity">
                      <span className={`badge badge-${n.severity === 'critical' ? 'danger' : n.severity === 'warning' ? 'warn' : 'muted'}`}>
                        <span className="badge-dot" aria-hidden="true" />
                        {n.severity}
                      </span>
                    </td>
                    <td data-label="Event">
                      <div className="doc-name">{n.title}</div>
                      <div className="muted small">{n.documentName || n.message}</div>
                    </td>
                    <td className="muted small" data-label="Actor">{n.actorName || n.actorUserId || 'System'}</td>
                    <td data-label="State">
                      <span className={`badge badge-${n.read ? 'muted' : 'ok'}`}>{n.read ? 'Read' : 'Unread'}</span>
                    </td>
                    <td className="muted small" data-label="Time">{new Date(n.timestamp).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {received.length > 0 && (
        <section className="panel" style={{ marginTop: '1.1rem' }}>
          <div className="panel-head">
            <h3>Local AI readiness</h3>
            <Link to="/app/workspace" className="small">Open workspace</Link>
          </div>
          <div className="table-wrap">
            <table className="table compact">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Local AI</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {received.map((d) => (
                  <tr key={d.id}>
                    <td className="doc-name" data-label="Document">{d.originalName}</td>
                    <td data-label="Local AI"><AiBadge status={d.aiStatus} /></td>
                    <td data-label="Action">
                      <Link to={`/app/workspace?package=${d.id}`} className="small">
                        {d.aiStatus === 'ready' ? 'Ask a question' : 'Open and index'}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {firstLoad ? (
        <div className="panel" style={{ marginTop: '1.1rem' }}>
          <SkeletonRows rows={4} columns={3} />
        </div>
      ) : null}
    </div>
  );
}