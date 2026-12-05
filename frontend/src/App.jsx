import { useEffect, useMemo, useState } from 'react';
import { NavLink, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import MfaPage from './pages/MfaPage';
import DashboardPage from './pages/DashboardPage';
import MyDocumentsPage from './pages/MyDocumentsPage';
import ReceivedDocumentsPage from './pages/ReceivedDocumentsPage';
import UploadPage from './pages/UploadPage';
import ScannerPage from './pages/ScannerPage';
import WorkspacePage from './pages/WorkspacePage';
import AuditPage from './pages/AuditPage';
import SettingsPage from './pages/SettingsPage';
import NotificationBell from './components/NotificationBell';
import Icon from './components/Icon';
import { BrandLockup } from './components/Logo';
import { LoadingLine } from './components/Skeleton';

// Only pages that exist are linked. The old /app/sender and /app/receiver routes
// are kept as redirects so existing bookmarks and QR links still land correctly.
const NAV_SECTIONS = [
  {
    label: 'Workspace',
    items: [
      { to: '/app/dashboard', label: 'Overview', icon: 'grid', crumb: 'Overview' },
      { to: '/app/documents', label: 'My documents', icon: 'file', crumb: 'My documents' },
      { to: '/app/received', label: 'Received', icon: 'inbox', crumb: 'Received' },
    ],
  },
  {
    label: 'Exchange',
    items: [
      { to: '/app/scan', label: 'QR scanner', icon: 'qr', crumb: 'QR scanner' },
      { to: '/app/upload', label: 'Protect a document', icon: 'upload', crumb: 'Protect a document' },
    ],
  },
  {
    label: 'Intelligence',
    items: [{ to: '/app/workspace', label: 'AI workspace', icon: 'spark', crumb: 'AI workspace' }],
  },
  {
    label: 'Security',
    items: [
      { to: '/app/audit', label: 'Access history', icon: 'history', crumb: 'Access history' },
      { to: '/app/settings', label: 'Security & settings', icon: 'shield', crumb: 'Security & settings' },
    ],
  },
];

const CRUMB_BY_PATH = NAV_SECTIONS.flatMap((section) => section.items).reduce((map, item) => {
  map[item.to] = item.crumb;
  return map;
}, {});

function initials(name, email) {
  const source = (name || email || 'CV').trim();
  const parts = source.split(/[\s@.]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : source.slice(0, 2)).toUpperCase();
}

function Protected({ children }) {
  const { token, loading } = useAuth();
  if (loading) {
    return (
      <div className="auth-page" style={{ gridTemplateColumns: 'minmax(0,1fr)' }}>
        <div className="auth-main">
          <LoadingLine label="Restoring your secure session…" />
        </div>
      </div>
    );
  }
  if (!token) return <Navigate to="/login" replace />;
  return children;
}

function Shell() {
  const { user, logout } = useAuth();
  const location = useLocation();
  // The sidebar is a drawer on phones and tablets; it stays a static column on desktop.
  const [menuOpen, setMenuOpen] = useState(false);

  const currentCrumb = useMemo(
    () => CRUMB_BY_PATH[location.pathname] || 'Cipher Vault',
    [location.pathname]
  );

  // Close the drawer whenever the route changes so navigation never traps the view.
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  // Escape closes the drawer, and the page behind it must not scroll while open.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [menuOpen]);

  return (
    <div className="app-shell">
      <aside
        id="app-drawer"
        className={`sidebar${menuOpen ? ' drawer-open' : ''}`}
        aria-label="Main navigation"
      >
        <BrandLockup />
        <nav className="nav" aria-label="Main navigation">
          {NAV_SECTIONS.map((section) => (
            <div key={section.label} className="nav-section">
              <div className="nav-section-label">{section.label}</div>
              {section.items.map((item) => (
                <NavLink key={item.to} to={item.to} onClick={() => setMenuOpen(false)} className="nav-link">
                  <span className="nav-icon" aria-hidden="true">
                    <Icon name={item.icon} />
                  </span>
                  {item.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="user-chip">
            <span className="avatar" aria-hidden="true">
              {initials(user?.name, user?.email)}
            </span>
            <span className="user-chip-meta">
              <span className="user-chip-name">{user?.name || user?.email}</span>
              <span className="user-chip-id">{user?.userId}</span>
            </span>
          </div>
          <button type="button" className="secondary" onClick={logout}>
            <Icon name="logout" />
            Sign out
          </button>
        </div>
      </aside>
      {menuOpen && (
        <button
          type="button"
          className="drawer-scrim"
          aria-label="Close navigation menu"
          onClick={() => setMenuOpen(false)}
        />
      )}
      <div className="app-main">
        <header className="topbar">
          <button
            type="button"
            className="secondary icon-only menu-toggle"
            aria-label="Open navigation menu"
            aria-expanded={menuOpen}
            aria-controls="app-drawer"
            onClick={() => setMenuOpen(true)}
          >
            <Icon name="menu" />
          </button>
          <div className="topbar-left">
            <div className="crumbs">
              <span className="crumb-root">Cipher Vault</span>
              <span className="crumb-sep" aria-hidden="true">
                <Icon name="chevronRight" size={12} />
              </span>
              <span className="crumb-current">{currentCrumb}</span>
            </div>
          </div>
          <div className="topbar-right">
            <span
              className={`session-chip${user?.mfaEnabled ? '' : ' warn'}`}
              title={user?.mfaEnabled ? 'Multi-factor authentication is active' : 'Multi-factor authentication is not enabled yet'}
            >
              <span className="session-dot" aria-hidden="true" />
              {user?.mfaEnabled ? 'MFA secured' : 'MFA pending'}
            </span>
            <NotificationBell />
            <span className="avatar topbar-avatar" aria-hidden="true">
              {initials(user?.name, user?.email)}
            </span>
          </div>
        </header>
        <main className="content">
          {/* Keyed on the route so each screen replays its short entrance transition. */}
          <div className="page" key={location.pathname}>
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/mfa" element={<MfaPage />} />
      <Route
        path="/app"
        element={
          <Protected>
            <Shell />
          </Protected>
        }
      >
        <Route index element={<Navigate to="dashboard" replace />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="documents" element={<MyDocumentsPage />} />
        <Route path="upload" element={<UploadPage />} />
        <Route path="received" element={<ReceivedDocumentsPage />} />
        <Route path="scan" element={<ScannerPage />} />
        <Route path="workspace" element={<WorkspacePage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="sender" element={<Navigate to="/app/documents" replace />} />
        <Route path="receiver" element={<Navigate to="/app/received" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
  );
}