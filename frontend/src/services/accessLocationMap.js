/**
 * Projection helpers for the Secure Access Location Map.
 *
 * Deliberately contains NO distance math. Haversine lives in exactly one place —
 * backend/src/services/geofenceService.js — and the backend returns the measured
 * `distanceMeters` alongside the `radiusMeters` it enforces. This module only turns
 * those two authoritative numbers plus the two coordinate pairs into SVG geometry,
 * so the drawn circle is the enforced circle by construction.
 *
 * The projection is local equirectangular with a single pixels-per-metre scale on
 * both axes. Keeping one scale is what makes the geofence circle render as a true
 * circle and makes on-screen separation proportional to real distance.
 */

/** Metres per degree of latitude (WGS84 mean). */
export const METERS_PER_DEGREE_LAT = 111320;

export function metersPerDegreeLon(latitude) {
  const clamped = Math.max(-89.9, Math.min(89.9, latitude));
  return METERS_PER_DEGREE_LAT * Math.cos((clamped * Math.PI) / 180);
}

export function isUsableCoordinate(location) {
  if (!location) return false;
  const lat = Number(location.latitude);
  const lon = Number(location.longitude);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

const STEP_LADDER = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20];

function pickNiceStep(raw) {
  for (const step of STEP_LADDER) {
    if (raw <= step) return step;
  }
  return STEP_LADDER[STEP_LADDER.length - 1];
}

/** A round distance for the scale bar, at most as long as the requested span. */
function pickScaleBarMeters(spanMeters, pxPerMeter) {
  const targetPx = spanMeters * pxPerMeter;
  const raw = targetPx / pxPerMeter;
  const candidates = [];
  for (let mag = 1; mag <= 1e7; mag *= 10) {
    for (const m of [1, 2, 5]) candidates.push(m * mag);
  }
  let best = candidates[0];
  for (const c of candidates) {
    if (c <= raw) best = c;
  }
  return { meters: best, px: best * pxPerMeter };
}

/**
 * Builds the SVG geometry for one map.
 *
 * @param {object}  opts
 * @param {object}  opts.senderLocation    {latitude, longitude} | null (geofence centre)
 * @param {object}  opts.receiverLocation  {latitude, longitude} | null
 * @param {number}  opts.radiusMeters      enforced geofence radius, from the backend
 * @param {number}  opts.distanceMeters    backend-measured sender→receiver distance
 * @param {number}  opts.width             viewBox width
 * @param {number}  opts.height            viewBox height
 * @param {number}  opts.padding           inner margin in viewBox units
 * @returns {object|null} null when no usable coordinate exists (never fakes a marker)
 */
export function buildMapProjection({
  senderLocation,
  receiverLocation,
  radiusMeters = null,
  distanceMeters = null,
  width = 720,
  height = 420,
  padding = 44,
}) {
  const norm = (loc) => (isUsableCoordinate(loc) ? { latitude: Number(loc.latitude), longitude: Number(loc.longitude) } : null);
  const sLoc = norm(senderLocation);
  const rLoc = norm(receiverLocation);
  const anchor = sLoc || rLoc;
  if (!anchor) return null;

  const radius = Number.isFinite(Number(radiusMeters)) && Number(radiusMeters) > 0 ? Number(radiusMeters) : null;
  const distance = Number.isFinite(Number(distanceMeters)) && Number(distanceMeters) > 0 ? Number(distanceMeters) : null;

  // Half-extent needed to keep the radius circle and both markers comfortably in
  // frame. Everything is derived from backend numbers plus a small margin.
  const needed = [500];
  if (radius) needed.push(radius * 1.22);
  if (distance) needed.push(distance * 1.18);
  const halfExtentMeters = Math.max(...needed);

  const innerW = Math.max(1, width - padding * 2);
  const innerH = Math.max(1, height - padding * 2);
  const pxPerMeter = Math.min(innerW, innerH) / (2 * halfExtentMeters);

  const centerLat = anchor.latitude;
  const centerLon = anchor.longitude;
  const mPerDegLon = metersPerDegreeLon(centerLat);

  const project = (location) => ({
    x: width / 2 + (location.longitude - centerLon) * mPerDegLon * pxPerMeter,
    y: height / 2 - (location.latitude - centerLat) * METERS_PER_DEGREE_LAT * pxPerMeter,
  });

  const spanMeters = 2 * halfExtentMeters;
  const degStep = pickNiceStep((spanMeters / mPerDegLon) / 6);

  // Grid lines are emitted as ready-to-use pixel positions so no projection math
  // leaks back into the component.
  const verticalLines = [];
  const firstLon = Math.ceil((centerLon - spanMeters / mPerDegLon / 2) / degStep) * degStep;
  for (let lon = firstLon; verticalLines.length < 24; lon += degStep) {
    const { x } = project({ latitude: centerLat, longitude: lon });
    if (x < 0) continue;
    if (x > width) break;
    verticalLines.push(Number(x.toFixed(2)));
  }

  const horizontalLines = [];
  const firstLat = Math.ceil((centerLat - spanMeters / METERS_PER_DEGREE_LAT / 2) / degStep) * degStep;
  for (let lat = firstLat; horizontalLines.length < 24; lat += degStep) {
    const { y } = project({ latitude: lat, longitude: centerLon });
    if (y < 0) continue;
    if (y > height) break;
    horizontalLines.push(Number(y.toFixed(2)));
  }

  const senderPoint = sLoc ? project(sLoc) : null;
  const receiverPoint = rLoc ? project(rLoc) : null;

  return {
    width,
    height,
    pxPerMeter,
    halfExtentMeters,
    center: { latitude: centerLat, longitude: centerLon },
    // Radius in SVG units. Derived from the same value the server enforces.
    radiusPx: radius ? radius * pxPerMeter : null,
    radiusMeters: radius,
    distanceMeters: distance,
    senderPoint,
    receiverPoint,
    verticalLines,
    horizontalLines,
    scaleBar: pickScaleBarMeters(spanMeters * 0.28, pxPerMeter),
  };
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters)) return '—';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10000 ? 2 : 1)} km`;
}

export function formatRadius(meters) {
  if (!Number.isFinite(meters)) return '—';
  return formatDistance(meters);
}

export function formatCoordinate(location) {
  if (!isUsableCoordinate(location)) return 'Location unavailable';
  const lat = location.latitude.toFixed(5);
  const lon = location.longitude.toFixed(5);
  return `${lat}, ${lon}`;
}
