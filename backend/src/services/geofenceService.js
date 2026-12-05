const EARTH_RADIUS_M = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine distance in meters between two WGS84 coordinates.
 */
function haversineDistanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

function isWithinGeofence({ latitude, longitude, centerLat, centerLon, radiusMeters }) {
  const distance = haversineDistanceMeters(latitude, longitude, centerLat, centerLon);
  return { allowed: distance <= radiusMeters, distanceMeters: distance };
}

module.exports = { haversineDistanceMeters, isWithinGeofence };
