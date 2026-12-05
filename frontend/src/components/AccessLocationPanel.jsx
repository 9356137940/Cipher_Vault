import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './Icon';
import api from '../services/api';
import {
  buildMapProjection,
  formatCoordinate,
  formatDistance,
  formatRadius,
  isUsableCoordinate,
} from '../services/accessLocationMap';

const VIEW_W = 720;
const VIEW_H = 420;

const CODE_MESSAGES = {
  ACCESS_LOCATION_FORBIDDEN: 'You are not an authorized party for this document, so its access locations are not available to you.',
  ACCESS_LOCATION_UNAVAILABLE: 'No authorized access location has been recorded for this document yet.',
  NOT_FOUND: 'This document package no longer exists.',
  MFA_REQUIRED: 'Enable multi-factor authentication in Settings before viewing access locations.',
  AUTH_UNAUTHORIZED: 'Your session expired. Sign in again to view access locations.',
  RATE_LIMITED: 'Too many requests. Wait a moment and try again.',
};

/**
 * Secure Access Location Map.
 *
 * Visualization and audit only. The "Show Location" and "Show Geofence Radius"
 * switches are purely client-side visual settings: they change what is rendered and
 * issue no request. Changing Show/Hide Radius never alters, weakens, or affects
 * backend geofence enforcement. Every radius, distance and verdict on screen
 * was decided by the backend before this component rendered.
 *
 * Coordinates are projected locally using an equirectangular projection with no
 * third-party tile servers or external map CDNs, strictly adhering to Cipher Vault's
 * zero-cloud, privacy-preserving architecture.
 */
export default function AccessLocationPanel({
  token,
  packageId,
  perspective = 'SENDER',
  documentName = '',
  onReceiverChange,
  onClose,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorCode, setErrorCode] = useState(null);
  const [selectedEventId, setSelectedEventId] = useState(null);

  // Visualization-only switches. Purely UI state; never sent to server.
  const [showLocation, setShowLocation] = useState(true);
  const [showRadius, setShowRadius] = useState(true);

  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const load = useCallback(async (isManualRefresh = false) => {
    if (!token || !packageId) {
      setLoading(false);
      return;
    }
    if (isManualRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorCode(null);

    try {
      const singleViewRes = await api.accessLocation(token, packageId);
      if (!mounted.current) return;
      const baseData = singleViewRes?.data || {};

      // Fetch full authorized history (optional/enhanced endpoint)
      let historyEvents = [];
      try {
        const historyRes = await api.accessLocationHistory(token, packageId);
        if (mounted.current && historyRes?.data?.events) {
          historyEvents = historyRes.data.events;
        }
      } catch (histErr) {
        // Fall back to single view record if history endpoint fails
        if (baseData.receiver?.location) {
          historyEvents = [
            {
              eventId: 'single-latest',
              receiverUserId: baseData.receiver.userId,
              receiverName: baseData.receiver.userId,
              receiverLocation: baseData.receiver.location,
              accessedAt: baseData.receiver.accessedAt,
              distanceMeters: baseData.distanceMeters,
              authorizationResult: 'AUTHORIZED',
            },
          ];
        }
      }

      if (!mounted.current) return;
      setData({
        ...baseData,
        events: historyEvents,
      });
    } catch (err) {
      if (!mounted.current) return;
      setData(null);
      setErrorCode(err?.errorCode || (err?.status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR'));
    } finally {
      if (mounted.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [token, packageId]);

  useEffect(() => {
    load();
  }, [load]);

  const events = useMemo(() => (Array.isArray(data?.events) ? data.events : []), [data?.events]);

  const selectedEvent = useMemo(() => {
    if (!events.length) return null;
    if (selectedEventId) {
      return events.find((e) => String(e.eventId) === String(selectedEventId)) || events[0] || null;
    }
    return events[0] || null;
  }, [events, selectedEventId]);

  const senderLocation = data?.sender?.location || null;
  const receiverLocation = selectedEvent
    ? selectedEvent.receiverLocation
    : data?.receiver?.location || null;
  const accessedAt = selectedEvent
    ? selectedEvent.accessedAt
    : data?.receiver?.accessedAt || null;

  const hasSender = isUsableCoordinate(senderLocation);
  const hasReceiver = isUsableCoordinate(receiverLocation);
  const hasAnyMarker = hasSender || hasReceiver;

  const locationLimitEnabled = data?.locationLimitEnabled !== false;
  const hasRadius = Number.isFinite(Number(data?.radiusMeters)) && Number(data.radiusMeters) > 0;

  const distanceMeters = hasSender && hasReceiver
    ? (selectedEvent?.distanceMeters ?? data?.distanceMeters ?? null)
    : null;

  const receiverLabel = selectedEvent
    ? (selectedEvent.receiverName || selectedEvent.receiverUserId || 'Authorized receiver')
    : (data?.receiver?.userId || 'Not recorded');

  const senderLabel = data?.sender?.name || data?.sender?.userId || 'Sender';

  const projection = useMemo(() => {
    if (!hasAnyMarker) return null;
    return buildMapProjection({
      senderLocation: hasSender ? senderLocation : null,
      receiverLocation: hasReceiver ? receiverLocation : null,
      radiusMeters: (hasRadius && showRadius) ? Number(data.radiusMeters) : null,
      distanceMeters,
      width: VIEW_W,
      height: VIEW_H,
    });
  }, [hasAnyMarker, hasSender, hasReceiver, senderLocation, receiverLocation, hasRadius, showRadius, data?.radiusMeters, distanceMeters]);

  if (loading) {
    return (
      <section className="panel locmap-panel" aria-busy="true">
        <div className="panel-head">
          <div className="row" style={{ gap: '0.6rem' }}>
            <h3 style={{ margin: 0 }}>Document access location</h3>
          </div>
        </div>
        <div className="locmap-skeleton" aria-hidden="true">
          <span /><span /><span />
        </div>
        <p className="muted small" style={{ margin: '0.6rem 0 0' }}>
          Loading authorized access location…
        </p>
      </section>
    );
  }

  if (errorCode) {
    return (
      <section className="panel locmap-panel">
        <div className="panel-head">
          <div className="row" style={{ gap: '0.6rem' }}>
            <h3 style={{ margin: 0 }}>Document access location</h3>
          </div>
          <button type="button" className="secondary sm" onClick={() => load(true)}>
            <Icon name="refresh" size={13} />
            Retry
          </button>
        </div>
        <div className="locmap-notice is-denied">
          <Icon name="lock" size={15} />
          <div>
            <strong>Location not available</strong>
            <p className="muted small" style={{ margin: '0.25rem 0 0' }}>
              {CODE_MESSAGES[errorCode] || 'This access location could not be loaded.'}
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <div className="locmap-panel panel">
        <div className="locmap-header">
          <h3>Access Location Map</h3>
        </div>
        <p className="locmap-empty">Location data is not available for this package.</p>
      </div>
    );
  }

  const accessAwaiting = !hasReceiver && data.state === 'AWAITING_ACCESS';

  const summaryRows = [
    {
      label: 'Distance',
      value: hasSender && hasReceiver && distanceMeters !== null ? formatDistance(distanceMeters) : '—',
    },
    {
      label: 'Accessed',
      value: accessedAt ? new Date(accessedAt).toLocaleString() : 'No authorized access yet',
    },
    {
      label: 'Geofence',
      value: hasRadius
        ? `${formatRadius(data.radiusMeters)}${locationLimitEnabled ? '' : ' (Visual only, not enforced)'}`
        : 'Not restricted',
    },
    {
      label: 'Status',
      value: hasReceiver ? 'ACCESS RECORDED' : (hasSender ? 'AWAITING ACCESS' : 'NO LOCATION'),
    },
  ];

  return (
    <section className="panel locmap-panel">
      <div className="panel-head">
        <div className="row" style={{ gap: '0.6rem', flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0 }}>Document access location</h3>
          <span className={`badge ${data.viewerRole === 'SENDER' ? 'badge-muted' : 'badge-ok'}`}>
            {data.viewerRole === 'SENDER' ? 'Sender view' : 'Receiver view'}
          </span>
          {documentName && <span className="muted small">· {documentName}</span>}
        </div>
        <div className="row" style={{ gap: '0.5rem' }}>
          <button
            type="button"
            className="secondary sm"
            onClick={() => load(true)}
            disabled={refreshing}
            title="Refresh access locations"
          >
            <Icon name="refresh" size={13} className={refreshing ? 'spin' : ''} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
          {onClose && (
            <button
              type="button"
              className="ghost icon-only"
              onClick={onClose}
              aria-label="Close access location dialog"
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </div>

      <p className="panel-sub" style={{ margin: '-0.3rem 0 0.75rem' }}>
        Live spatial audit for this document. Policy enforcement is decided exclusively by the backend;
        this map visualizes the verified event coordinates.
      </p>

      {/* History and receiver selection */}
      {perspective === 'SENDER' && events.length > 0 && (
        <div className="locmap-receiver">
          <label htmlFor="locmap-history-select">
            Access event history ({events.length} event{events.length === 1 ? '' : 's'})
          </label>
          <select
            id="locmap-history-select"
            value={selectedEventId || ''}
            onChange={(e) => {
              const val = e.target.value || null;
              setSelectedEventId(val);
              if (onReceiverChange) {
                const ev = events.find((item) => String(item.eventId) === String(val));
                onReceiverChange(ev ? ev.receiverUserId : null);
              }
            }}
          >
            <option value="">Latest access event ({events[0]?.receiverName || events[0]?.receiverUserId || 'Receiver'})</option>
            {events.map((ev, idx) => (
              <option key={ev.eventId || `${ev.receiverUserId}-${ev.accessedAt}-${idx}`} value={ev.eventId || ''}>
                {ev.receiverName || ev.receiverUserId} · {ev.accessedAt ? new Date(ev.accessedAt).toLocaleString() : 'Recent'}
                {ev.distanceMeters !== null ? ` — ${formatDistance(ev.distanceMeters)}` : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Policy banner */}
      <div className="loclimit-banner">
        <span className="loclimit-banner-label">Location Limit</span>
        <span className={`badge ${locationLimitEnabled ? 'badge-ok' : 'badge-muted'}`}>
          {locationLimitEnabled ? 'ON' : 'OFF'}
        </span>
        <span className="loclimit-banner-value">
          {locationLimitEnabled
            ? (hasRadius ? `Enforced radius ${formatRadius(data.radiusMeters)}` : 'Enforced (No radius set)')
            : 'Access unrestricted by location · Distance is not enforced'}
        </span>
      </div>

      {/* Visual map controls */}
      <div className="locmap-controls">
        <button
          type="button"
          role="switch"
          aria-checked={showLocation}
          className={`switch${showLocation ? ' is-on' : ''}`}
          onClick={() => setShowLocation((v) => !v)}
          title="Toggle visibility of the location markers"
        >
          <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
          Show Location
        </button>

        <button
          type="button"
          role="switch"
          aria-checked={showRadius}
          disabled={!hasRadius}
          title={
            hasRadius
              ? (locationLimitEnabled
                  ? 'Hide or show the geofence circle. This is a visual-only toggle and does not alter backend enforcement.'
                  : 'Display geofence radius circle (visual only, not enforced).')
              : 'No radius configured for this document'
          }
          className={`switch${showRadius && hasRadius ? ' is-on' : ''}`}
          onClick={() => setShowRadius((v) => !v)}
        >
          <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
          Show Geofence Radius {!locationLimitEnabled && hasRadius ? '(Visual only)' : ''}
        </button>
      </div>

      {/* Figure summaries */}
      <div className="locmap-figures" role="list">
        <div className="locmap-figure is-sender" role="listitem">
          <span className="locmap-dot" aria-hidden="true" />
          <div>
            <div className="locmap-figure-label">Sender</div>
            <div className="locmap-figure-value">
              {senderLabel}
              {hasSender && (
                <span className="muted small" style={{ display: 'block', fontSize: '0.72rem' }}>
                  {formatCoordinate(senderLocation)}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="locmap-figure is-receiver" role="listitem">
          <span className="locmap-dot" aria-hidden="true" />
          <div>
            <div className="locmap-figure-label">Authorized receiver</div>
            <div className="locmap-figure-value">
              {hasReceiver ? receiverLabel : 'Not recorded'}
              {hasReceiver && (
                <span className="muted small" style={{ display: 'block', fontSize: '0.72rem' }}>
                  {formatCoordinate(receiverLocation)}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Summary stats */}
      <dl className="locmap-stats">
        {summaryRows.map((row) => (
          <div key={row.label} className="locmap-stat">
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>

      {/* Waiting notice */}
      {accessAwaiting && (
        <div className="locmap-notice">
          <Icon name="info" size={15} />
          <div>
            <strong>Waiting for authorized receiver access</strong>
            <p className="muted small" style={{ margin: '0.25rem 0 0' }}>
              The sender location and geofence are plotted. The receiver marker will appear automatically
              once an authorized receiver accesses or redeems the document.
            </p>
          </div>
        </div>
      )}

      {/* Limit OFF notice */}
      {!locationLimitEnabled && (
        <div className="locmap-notice">
          <Icon name="shield" size={15} />
          <div>
            <strong>Location Limit: OFF</strong>
            <p className="muted small" style={{ margin: '0.25rem 0 0' }}>
              This package does not enforce distance restrictions. Recorded access coordinates are displayed
              for auditing without restricting redemption by geofence.
            </p>
          </div>
        </div>
      )}

      {/* No location notice */}
      {!hasAnyMarker && (
        <div className="locmap-notice is-denied">
          <Icon name="alert" size={15} />
          <div>
            <strong>No stored location</strong>
            <p className="muted small" style={{ margin: '0.25rem 0 0' }}>
              This package has no usable coordinates on record from sender or receiver yet.
            </p>
          </div>
        </div>
      )}

      {/* The Map Rendering */}
      {hasAnyMarker && projection && (
        <figure className="locmap-figure-wrap">
          <svg
            className="locmap-svg"
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ aspectRatio: `${VIEW_W} / ${VIEW_H}` }}
            role="img"
            aria-label={
              `Access location map. Sender at ${formatCoordinate(senderLocation)}. ` +
              (hasReceiver
                ? `Authorized receiver ${formatDistance(distanceMeters)} away. `
                : 'No receiver access recorded yet. ') +
              (hasRadius ? `Geofence radius ${formatRadius(data.radiusMeters)}.` : 'No geofence radius.')
            }
          >
            <defs>
              <radialGradient id="locmap-bg-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#121813" />
                <stop offset="100%" stopColor="#080a08" />
              </radialGradient>
              <filter id="locmap-shadow" x="-20%" y="-20%" width="140%" height="140%">
                <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#000" floodOpacity="0.6" />
              </filter>
            </defs>

            {/* Background */}
            <rect className="locmap-bg" x="0" y="0" width={VIEW_W} height={VIEW_H} rx="12" fill="url(#locmap-bg-glow)" />

            {/* Grid Lines */}
            <g className="locmap-grid" aria-hidden="true">
              {projection.verticalLines.map((x) => (
                <line key={`v${x}`} x1={x} y1="0" x2={x} y2={VIEW_H} />
              ))}
              {projection.horizontalLines.map((y) => (
                <line key={`h${y}`} x1="0" y1={y} x2={VIEW_W} y2={y} />
              ))}
            </g>

            {/* Geofence circle */}
            {showRadius && projection.radiusPx && projection.senderPoint ? (
              <g className="locmap-radius">
                <circle
                  cx={projection.senderPoint.x}
                  cy={projection.senderPoint.y}
                  r={projection.radiusPx}
                />
              </g>
            ) : null}

            {/* Connector line between sender and receiver */}
            {showLocation && projection.senderPoint && projection.receiverPoint ? (
              <g className="locmap-connection">
                <line
                  className="locmap-link"
                  x1={projection.senderPoint.x}
                  y1={projection.senderPoint.y}
                  x2={projection.receiverPoint.x}
                  y2={projection.receiverPoint.y}
                />
                {distanceMeters !== null && (
                  <g
                    transform={`translate(${(projection.senderPoint.x + projection.receiverPoint.x) / 2}, ${(projection.senderPoint.y + projection.receiverPoint.y) / 2})`}
                  >
                    <rect
                      x="-38"
                      y="-12"
                      width="76"
                      height="24"
                      rx="6"
                      fill="#141814"
                      stroke="rgba(200, 169, 107, 0.45)"
                      strokeWidth="1"
                      filter="url(#locmap-shadow)"
                    />
                    <text
                      textAnchor="middle"
                      y="4"
                      fill="var(--gold, #c8a96b)"
                      fontSize="10"
                      fontFamily="var(--mono, monospace)"
                      fontWeight="600"
                    >
                      {formatDistance(distanceMeters)}
                    </text>
                  </g>
                )}
              </g>
            ) : null}

            {/* Sender marker */}
            {showLocation && projection.senderPoint ? (
              <g className="locmap-marker is-sender" filter="url(#locmap-shadow)">
                <circle cx={projection.senderPoint.x} cy={projection.senderPoint.y} r="14" className="locmap-halo" />
                <circle cx={projection.senderPoint.x} cy={projection.senderPoint.y} r="6" className="locmap-core" />
                <text x={projection.senderPoint.x} y={projection.senderPoint.y - 20} textAnchor="middle">
                  Sender
                </text>
              </g>
            ) : null}

            {/* Receiver marker */}
            {showLocation && projection.receiverPoint ? (
              <g className="locmap-marker is-receiver" filter="url(#locmap-shadow)">
                <circle cx={projection.receiverPoint.x} cy={projection.receiverPoint.y} r="14" className="locmap-halo" />
                <circle cx={projection.receiverPoint.x} cy={projection.receiverPoint.y} r="6" className="locmap-core" />
                <text x={projection.receiverPoint.x} y={projection.receiverPoint.y - 20} textAnchor="middle">
                  Receiver
                </text>
              </g>
            ) : null}

            {/* Scale bar */}
            <g className="locmap-scalebar" aria-hidden="true">
              <line x1="24" y1={VIEW_H - 26} x2={24 + projection.scaleBar.px} y2={VIEW_H - 26} />
              <text x="24" y={VIEW_H - 33}>{formatDistance(projection.scaleBar.meters)}</text>
            </g>
          </svg>
          <figcaption className="locmap-caption">
            Local equirectangular projection · no third-party map tiles requested · coordinates never leave this system.
          </figcaption>
        </figure>
      )}

      {/* Legend */}
      <ul className="locmap-legend">
        <li><span className="locmap-key is-sender" aria-hidden="true" />Sender</li>
        <li><span className="locmap-key is-receiver" aria-hidden="true" />Authorized receiver</li>
        <li>
          <span className="locmap-key is-radius" aria-hidden="true" />
          {locationLimitEnabled ? 'Geofence radius' : 'Geofence radius (Visual only)'}
        </li>
      </ul>
    </section>
  );
}
