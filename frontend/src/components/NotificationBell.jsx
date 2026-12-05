import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import Icon from './Icon';

const SEVERITY_TONE = {
  info: 'muted',
  warning: 'warn',
  critical: 'danger',
};

const TYPE_LABELS = {
  ACCESS_GRANTED: 'Document access granted',
  ACCESS_DENIED: 'Access denied',
  DOWNLOAD: 'Document downloaded',
  QR_EXPIRED: 'QR expired',
  ACCESS_REVOKED: 'Document revoked',
  INTEGRITY_FAILURE: 'Integrity verification failed',
  GEOFENCE_FAILURE: 'Outside allowed area',
  UNAUTHORIZED_RECEIVER: 'Unauthorized receiver',
  SUSPICIOUS_ACCESS: 'Suspicious access',
};

const SEVERITY_ICON = {
  info: 'checkCircle',
  warning: 'alert',
  critical: 'ban',
};

export default function NotificationBell() {
  const { token } = useAuth();
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const wrapperRef = useRef(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const res = await api.notifications(token);
      setItems(res.data.notifications || []);
      setUnreadCount(res.data.unreadCount || 0);
    } catch (err) {
      setError(err.message);
    }
  }, [token]);

  useEffect(() => {
    load();
    const handle = setInterval(load, 20000);
    return () => clearInterval(handle);
  }, [load]);

  // Clicking outside the panel closes it, so the header never traps the view.
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  async function markRead(id) {
    try {
      await api.markNotificationRead(token, id);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function markAllRead() {
    try {
      await api.markAllNotificationsRead(token);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="bell" ref={wrapperRef}>
      <button
        type="button"
        className="secondary icon-only"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Security notifications, ${unreadCount} unread`}
        title="Security notifications"
      >
        <Icon name="bell" />
        {unreadCount > 0 ? <span className="bell-count">{unreadCount}</span> : null}
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Security notifications">
          <div className="panel-head">
            <h3>Security notifications</h3>
            {unreadCount > 0 && (
              <button type="button" className="secondary sm" onClick={markAllRead}>
                Mark all read
              </button>
            )}
          </div>
          {error ? <div className="error small">{error}</div> : null}
          {items.length === 0 ? (
            <div className="empty" style={{ padding: '1.25rem 0.5rem' }}>
              <span className="empty-icon" aria-hidden="true">
                <Icon name="bell" />
              </span>
              <span className="empty-title">No notifications</span>
              <p>Access grants, denials and revocations will appear here.</p>
            </div>
          ) : (
            <div>
              {items.map((n) => (
                <article key={n.id} className={`notice ${n.severity}`} style={n.read ? { opacity: 0.62 } : undefined}>
                  <span
                    className={`stat-icon ${n.severity === 'critical' ? 'danger' : n.severity === 'warning' ? 'warn' : ''}`}
                    aria-hidden="true"
                  >
                    <Icon name={SEVERITY_ICON[n.severity] || 'info'} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="notice-title">
                      {TYPE_LABELS[n.type] || n.title}
                      {n.documentName ? ` — ${n.documentName}` : ''}
                    </div>
                    <div className="notice-meta">
                      <span className={`badge badge-${SEVERITY_TONE[n.severity] || 'muted'}`}>{n.severity}</span>
                      <span>
                        {n.actorName || n.actorUserId || 'System'} · {new Date(n.timestamp).toLocaleString()}
                      </span>
                    </div>
                    {!n.read && (
                      <button type="button" className="ghost sm" style={{ marginTop: '0.4rem' }} onClick={() => markRead(n.id)}>
                        Mark read
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
          <div className="row-actions" style={{ marginTop: '0.5rem', justifyContent: 'flex-start' }}>
            <Link to="/app/audit" className="small" onClick={() => setOpen(false)}>
              Open access history
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}