/**
 * Approximate ETA estimator using straight-line (Haversine) distance and configurable speed.
 * Explicitly labeled as approximate because no road-routing or traffic provider is integrated.
 * @module utils/eta
 */

const EARTH_RADIUS_KM = 6371;

/**
 * Returns the configured average rider speed in km/h (default: 25 km/h).
 * @returns {number}
 */
export function getAverageSpeedKmh() {
  const val = Number(process.env.ETA_AVERAGE_SPEED_KMH);
  return Number.isFinite(val) && val > 0 ? val : 25;
}

/**
 * Calculates great-circle (straight-line) distance between two coordinates in kilometers.
 * @param {number} lon1
 * @param {number} lat1
 * @param {number} lon2
 * @param {number} lat2
 * @returns {number}
 */
export function haversineDistanceKm(lon1, lat1, lon2, lat2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Validates that a GeoJSON Point has finite [longitude, latitude] coordinates.
 * @param {any} geoPoint
 * @returns {boolean}
 */
function hasValidPoint(geoPoint) {
  const coords = geoPoint?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) return false;
  const [lon, lat] = coords;
  return (
    typeof lon === "number" &&
    typeof lat === "number" &&
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    lon >= -180 &&
    lon <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

/**
 * Estimates an approximate ETA in minutes between rider and pickup/target coordinates.
 * Returns `null` when required location data is unavailable (never fabricates an ETA).
 * @param {object} params
 * @param {object | null | undefined} params.riderLocation - GeoJSON Point
 * @param {object | null | undefined} params.targetLocation - GeoJSON Point (e.g. pickupLocation)
 * @param {number} [params.averageSpeedKmh]
 * @returns {object | null}
 */
export function calculateApproximateEta({
  riderLocation,
  targetLocation,
  averageSpeedKmh = getAverageSpeedKmh(),
}) {
  if (!hasValidPoint(riderLocation) || !hasValidPoint(targetLocation)) {
    return null;
  }

  const [riderLon, riderLat] = riderLocation.coordinates;
  const [targetLon, targetLat] = targetLocation.coordinates;
  const distanceKm = haversineDistanceKm(riderLon, riderLat, targetLon, targetLat);
  const roundedDistanceKm = Math.round(distanceKm * 100) / 100;
  const estimatedMinutes = Math.max(1, Math.ceil((distanceKm / averageSpeedKmh) * 60));

  return {
    distanceKm: roundedDistanceKm,
    estimatedMinutes,
    basis: "straight-line-approximate",
    averageSpeedKmh,
    disclaimer:
      "Approximate estimate using straight-line (Haversine) distance and average speed; does not include road routing or live traffic.",
  };
}
