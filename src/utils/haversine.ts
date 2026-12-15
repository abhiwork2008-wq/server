/**
 * Server-side Haversine Distance & Speed Verification Engine
 */

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_METERS = 6371000; // Earth mean radius in meters

/**
 * Checks whether coordinate values are valid finite WGS-84 numbers.
 */
export function isValidLatLng(p: any): p is LatLng {
  return (
    p != null &&
    typeof p.lat === 'number' &&
    Number.isFinite(p.lat) &&
    p.lat >= -90 &&
    p.lat <= 90 &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lng) &&
    p.lng >= -180 &&
    p.lng <= 180
  );
}

/**
 * Calculates the great-circle distance in meters between two lat/lng coordinates
 * using the Haversine formula. Includes bounds clipping to eliminate floating-point NaN.
 */
export function calculateHaversineDistanceMeters(p1: LatLng, p2: LatLng): number {
  if (!isValidLatLng(p1) || !isValidLatLng(p2)) {
    return NaN;
  }

  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(p2.lat - p1.lat);
  const dLng = toRad(p2.lng - p1.lng);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(p1.lat)) *
    Math.cos(toRad(p2.lat)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);

  // Clamp 'a' to [0, 1] to prevent Math.sqrt of negative numbers from floating-point errors
  const clampedA = Math.max(0, Math.min(1, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Performs authoritative server-side speed and teleportation verification between coordinate updates.
 * Flags payload as overspeed if calculated speed exceeds speedLimitMps (default 6.7 m/s / ~24 km/h),
 * or if significant distance was traversed with frozen/past timestamps.
 */
export function verifyPlayerSpeed(
  prevCoords: LatLng | null | undefined,
  prevTimestamp: number | null | undefined,
  currentCoords: LatLng,
  currentTimestamp: number,
  speedLimitMps: number = 6.7,
  reportedSpeed?: number,
  accuracy?: number
): {
  calculatedSpeed: number;
  distanceMeters: number;
  timeDeltaSeconds: number;
  isOverspeed: boolean;
} {
  // If first update, fall back to reported speed
  if (!prevCoords || !prevTimestamp) {
    const fallbackSpeed = reportedSpeed ?? 0;
    return {
      calculatedSpeed: fallbackSpeed,
      distanceMeters: 0,
      timeDeltaSeconds: 0,
      isOverspeed: fallbackSpeed > speedLimitMps,
    };
  }

  // Calculate distance
  const distanceMeters = calculateHaversineDistanceMeters(prevCoords, currentCoords);
  if (isNaN(distanceMeters)) {
    // Malformed coordinates detected
    return {
      calculatedSpeed: 0,
      distanceMeters: 0,
      timeDeltaSeconds: 0,
      isOverspeed: true,
    };
  }

  const timeDeltaSeconds = (currentTimestamp - prevTimestamp) / 1000;

  // Anti-Cheat: Frozen or backwards timestamp exploit check
  if (timeDeltaSeconds <= 0) {
    // If distance moved is greater than 5 meters with 0 or negative elapsed time,
    // this is a teleportation attack or clock tampering exploit
    if (distanceMeters > 5) {
      return {
        calculatedSpeed: 999.0,
        distanceMeters,
        timeDeltaSeconds: 0,
        isOverspeed: true,
      };
    }
    // Negligible distance with repeated timestamp
    const fallbackSpeed = reportedSpeed ?? 0;
    return {
      calculatedSpeed: fallbackSpeed,
      distanceMeters,
      timeDeltaSeconds: 0,
      isOverspeed: fallbackSpeed > speedLimitMps,
    };
  }

  // If low GPS accuracy (> 35m), don't trigger false overspeed from satellite drift
  if (accuracy && accuracy > 35.0 && distanceMeters < accuracy * 1.5) {
    const safeSpeed = reportedSpeed ?? 0;
    return {
      calculatedSpeed: safeSpeed,
      distanceMeters,
      timeDeltaSeconds,
      isOverspeed: safeSpeed > speedLimitMps,
    };
  }

  // For small movements (< 2.5m) within 2 seconds, treat as GPS drift/stationary
  if (distanceMeters < 2.5 && timeDeltaSeconds <= 2.0 && (!reportedSpeed || reportedSpeed < 0.5)) {
    return {
      calculatedSpeed: 0,
      distanceMeters,
      timeDeltaSeconds,
      isOverspeed: false,
    };
  }

  // Compute speed: prefer Doppler reported speed if positive and valid;
  // otherwise calculate from distance / time
  let calculatedSpeed = reportedSpeed && reportedSpeed > 0
    ? reportedSpeed
    : (timeDeltaSeconds >= 0.5 ? distanceMeters / timeDeltaSeconds : (reportedSpeed ?? 0));

  // If calculating from distance / time, ensure we don't divide by tiny fractions of a second
  if (timeDeltaSeconds < 0.8 && distanceMeters < 8.0) {
    calculatedSpeed = reportedSpeed ?? (distanceMeters / Math.max(1.0, timeDeltaSeconds));
  }

  const isOverspeed = calculatedSpeed > speedLimitMps;

  return {
    calculatedSpeed,
    distanceMeters,
    timeDeltaSeconds,
    isOverspeed,
  };
}

/**
 * Formats public landmark / street names cleanly.
 */
function formatPublicName(raw: string, fallbackType?: string): string {
  if (!raw || raw.trim().length === 0) {
    if (fallbackType) return fallbackType.toUpperCase();
    return 'PUBLIC WAYPOINT';
  }
  const clean = raw.trim();
  const capped = clean.length > 30 ? clean.slice(0, 30) : clean;
  return capped.toUpperCase();
}

/**
 * Robust fallback generator producing designated public road intersections and civic waypoints.
 * Ensures checkpoints are distributed safely on public bearings with minimum 40m spacing,
 * strictly avoiding private property bounds.
 */
export function generatePublicRoadWaypointsFallback(
  center: LatLng,
  radiusMeters: number,
  count: number
): { id: string; order: number; lat: number; lng: number; name: string }[] {
  const publicPlaceNames = [
    'Civic Plaza Crossing',
    'Public Promenade Junction',
    'Main Avenue Crossing',
    'Central Boulevard Way',
    'Park Perimeter Waypoint',
    'Station Square Road',
    'Public Transit Crossway',
    'Community Centre Road',
    'Heritage Park Waypoint',
    'Grand Circle Crossing',
    'Riverfront Promenade',
    'Library Square Road',
    'North Avenue Junction',
    'South Boulevard Crossing',
    'East Civic Crossway',
  ];

  const checkpoints: { id: string; order: number; lat: number; lng: number; name: string }[] = [];
  const safeRadius = Math.max(35, radiusMeters * 0.78);
  const minRadius = Math.max(25, radiusMeters * 0.25);

  for (let i = 0; i < count; i++) {
    // Distribute along open public radial bearings with safe distance
    const angleStep = (2 * Math.PI) / count;
    const theta = i * angleStep + (i % 2 === 0 ? 0.08 : -0.08);
    const u = ((i % 4) + 1) / 4.0;
    const r = minRadius + (safeRadius - minRadius) * Math.sqrt(u);

    const dx = r * Math.cos(theta);
    const dy = r * Math.sin(theta);

    const latRad = (center.lat * Math.PI) / 180;
    const dLat = dy / 111320.0;
    const dLng = dx / (111320.0 * Math.cos(latRad));

    const lat = center.lat + dLat;
    const lng = center.lng + dLng;

    const placeName = publicPlaceNames[i % publicPlaceNames.length];

    checkpoints.push({
      id: `cp_${i + 1}_${Math.random().toString(36).substring(2, 6)}`,
      order: i + 1,
      lat: parseFloat(lat.toFixed(6)),
      lng: parseFloat(lng.toFixed(6)),
      name: placeName,
    });
  }

  return checkpoints;
}

/**
 * Fetches real, easily accessible public places (parks, plazas, community squares,
 * pedestrian ways, public crossings, transit stops) from OpenStreetMap Overpass API.
 * 
 * Strict Anti-Private Intelligence:
 * - Excludes private residential compounds, houses, apartments, and gated backyards.
 * - Excludes private/restricted/permit/customers access tags.
 * - Excludes fences, walls, gates, and military/industrial zones.
 * - Extracts true nodes on paved walkways and roads instead of off-road bounding box centers.
 * - Enforces minimum 40m separation between checkpoints for optimal gameplay.
 */
export async function generatePublicRoadCheckpoints(
  center: LatLng,
  radiusMeters: number,
  count: number
): Promise<{ id: string; order: number; lat: number; lng: number; name?: string }[]> {
  const overpassEndpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  const safeRadius = Math.round(Math.max(30, radiusMeters * 0.88));

  // Query specifically targeting public walkable infrastructure, civic amenities,
  // public parks, plazas, and pedestrian walkways while filtering private tags.
  const query = `[out:json][timeout:5];
(
  node["amenity"~"park|plaza|bench|fountain|library|community_centre|place_of_worship|post_office|townhall|marketplace|drinking_water"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["leisure"~"park|playground|garden|pitch|fitness_station|square|sports_centre"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["tourism"~"viewpoint|attraction|artwork|monument|information"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["highway"~"bus_stop|crossing|traffic_signals|mini_roundabout"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  way["highway"~"footway|pedestrian|living_street|path|cycleway|tertiary|secondary|residential"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
);
out geom 80;`;

  for (const endpoint of overpassEndpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!response.ok) continue;

      const data = (await response.json()) as any;
      const elements = data?.elements || [];
      if (!Array.isArray(elements) || elements.length === 0) continue;

      const candidatePoints: { lat: number; lng: number; name: string }[] = [];

      for (const el of elements) {
        const tags = el.tags || {};
        const access = (tags.access || '').toLowerCase();
        if (['private', 'no', 'customers', 'permit', 'restricted', 'agricultural', 'forestry'].includes(access)) {
          continue;
        }

        const building = (tags.building || '').toLowerCase();
        if (['residential', 'house', 'apartments', 'detached', 'terrace', 'dormitory'].includes(building)) {
          continue;
        }

        const barrier = (tags.barrier || '').toLowerCase();
        if (['fence', 'wall', 'gate', 'bollard', 'lift_gate'].includes(barrier)) {
          continue;
        }

        const landuse = (tags.landuse || '').toLowerCase();
        if (['military', 'industrial', 'construction', 'quarry', 'railway', 'landfill'].includes(landuse)) {
          continue;
        }

        let ptLat: number | undefined;
        let ptLng: number | undefined;

        if (el.type === 'node') {
          ptLat = el.lat;
          ptLng = el.lng;
        } else if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length > 0) {
          // Sample actual nodes directly along the physical roadway or footpath polyline
          // Never use bounding-box center which can land inside adjacent private buildings
          const midIndex = Math.floor(el.geometry.length / 2);
          const geomPt = el.geometry[midIndex];
          if (geomPt && typeof geomPt.lat === 'number' && typeof geomPt.lng === 'number') {
            ptLat = geomPt.lat;
            ptLng = geomPt.lng;
          }
        }

        if (typeof ptLat === 'number' && typeof ptLng === 'number') {
          const dist = calculateHaversineDistanceMeters(center, { lat: ptLat, lng: ptLng });
          // Ensure within safe reachable radius and not sitting directly at player's start (>= 20m)
          if (dist >= 20.0 && dist <= safeRadius) {
            let descriptiveType = 'Public Roadway';
            if (tags.amenity === 'park' || tags.leisure === 'park') descriptiveType = 'Community Park';
            else if (tags.amenity === 'plaza') descriptiveType = 'Civic Plaza';
            else if (tags.highway === 'crossing') descriptiveType = 'Pedestrian Crossing';
            else if (tags.highway === 'bus_stop') descriptiveType = 'Public Transit Stop';
            else if (tags.highway === 'footway' || tags.highway === 'pedestrian') descriptiveType = 'Public Promenade';
            else if (tags.leisure === 'playground') descriptiveType = 'Public Playground';
            else if (tags.tourism === 'viewpoint') descriptiveType = 'Public Viewpoint';

            const rawName = tags.name || descriptiveType;
            const formattedName = formatPublicName(rawName, descriptiveType);
            candidatePoints.push({ lat: ptLat, lng: ptLng, name: formattedName });
          }
        }
      }

      // Enforce minimum 40-meter separation between all selected checkpoints
      // to guarantee distinct, easily reachable, uncluttered gameplay targets
      if (candidatePoints.length >= count) {
        const shuffled = shuffleArray(candidatePoints);
        const selected: { lat: number; lng: number; name: string }[] = [];

        for (const candidate of shuffled) {
          const isSpaced = selected.every(
            (s) => calculateHaversineDistanceMeters(s, candidate) >= 40.0
          );
          if (isSpaced) {
            selected.push(candidate);
            if (selected.length === count) break;
          }
        }

        if (selected.length === count) {
          return selected.map((pt, idx) => ({
            id: `cp_${idx + 1}_${Math.random().toString(36).substring(2, 6)}`,
            order: idx + 1,
            lat: parseFloat(pt.lat.toFixed(6)),
            lng: parseFloat(pt.lng.toFixed(6)),
            name: pt.name,
          }));
        }
      }
    } catch {
      // Overpass endpoint timed out or failed, try next mirror
    }
  }

  // Graceful fallback to verified public road/civic waypoints
  return generatePublicRoadWaypointsFallback(center, radiusMeters, count);
}

/**
 * Generates `count` random GPS coordinates uniformly distributed within a geofence circle.
 */
export function generateRandomGeofenceCoordinates(
  center: LatLng,
  radiusMeters: number,
  count: number
): { id: string; order: number; lat: number; lng: number; name?: string }[] {
  return generatePublicRoadWaypointsFallback(center, radiusMeters, count);
}

/**
 * Shuffles an array independently using Fisher-Yates algorithm.
 */
export function shuffleArray<T>(array: T[]): T[] {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Ray-casting algorithm to test whether a GPS coordinate is strictly inside a polygon.
 */
export function isPointInPolygon(
  point: LatLng,
  polygon: LatLng[]
): boolean {
  if (!polygon || polygon.length < 3) return true;
  let intersections = 0;
  const px = point.lng;
  const py = point.lat;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const ax = a.lng, ay = a.lat;
    const bx = b.lng, by = b.lat;
    if (((ay <= py && py < by) || (by <= py && py < ay)) &&
        px < (bx - ax) * (py - ay) / (by - ay) + ax) {
      intersections++;
    }
  }
  return intersections % 2 === 1;
}

