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
  isTeleport: boolean;
} {
  // If first update, fall back to reported speed
  if (!prevCoords || !prevTimestamp) {
    const fallbackSpeed = reportedSpeed && reportedSpeed > 0 ? reportedSpeed : 0;
    return {
      calculatedSpeed: fallbackSpeed,
      distanceMeters: 0,
      timeDeltaSeconds: 0,
      isOverspeed: fallbackSpeed > speedLimitMps,
      isTeleport: false,
    };
  }

  // Calculate distance
  const distanceMeters = calculateHaversineDistanceMeters(prevCoords, currentCoords);
  if (isNaN(distanceMeters)) {
    return {
      calculatedSpeed: 0,
      distanceMeters: 0,
      timeDeltaSeconds: 0,
      isOverspeed: true,
      isTeleport: true,
    };
  }

  const timeDeltaSeconds = (currentTimestamp - prevTimestamp) / 1000;

  // Anti-Cheat: Frozen or backwards timestamp exploit check
  if (timeDeltaSeconds <= 0) {
    if (distanceMeters > 5) {
      return {
        calculatedSpeed: 999.0,
        distanceMeters,
        timeDeltaSeconds: 0,
        isOverspeed: true,
        isTeleport: true,
      };
    }
    const fallbackSpeed = reportedSpeed && reportedSpeed > 0 ? reportedSpeed : 0;
    return {
      calculatedSpeed: fallbackSpeed,
      distanceMeters,
      timeDeltaSeconds: 0,
      isOverspeed: fallbackSpeed > speedLimitMps,
      isTeleport: false,
    };
  }

  // If low GPS accuracy (> 35m), don't trigger false overspeed from satellite drift
  if (accuracy && accuracy > 35.0 && distanceMeters < accuracy * 1.5) {
    const safeSpeed = reportedSpeed && reportedSpeed > 0 ? reportedSpeed : 0;
    return {
      calculatedSpeed: safeSpeed,
      distanceMeters,
      timeDeltaSeconds,
      isOverspeed: safeSpeed > speedLimitMps,
      isTeleport: false,
    };
  }

  // For small movements (< 2.5m) within 2 seconds, treat as GPS drift/stationary
  if (distanceMeters < 2.5 && timeDeltaSeconds <= 2.0 && (!reportedSpeed || reportedSpeed < 0.5)) {
    return {
      calculatedSpeed: 0,
      distanceMeters,
      timeDeltaSeconds,
      isOverspeed: false,
      isTeleport: false,
    };
  }

  // Never allow client reportedSpeed to mask actual geographic displacement speed
  const distSpeed = timeDeltaSeconds >= 0.5
    ? distanceMeters / timeDeltaSeconds
    : (distanceMeters >= 8.0 ? distanceMeters / Math.max(0.25, timeDeltaSeconds) : 0);
  const validReported = reportedSpeed && Number.isFinite(reportedSpeed) && reportedSpeed > 0 ? reportedSpeed : 0;
  const calculatedSpeed = Math.max(distSpeed, validReported);

  const isTeleport =
    distanceMeters >= 30.0 &&
    distSpeed > Math.max(12.0, speedLimitMps * 1.8);
  const isOverspeed = isTeleport || calculatedSpeed > speedLimitMps;

  return {
    calculatedSpeed,
    distanceMeters,
    timeDeltaSeconds,
    isOverspeed,
    isTeleport,
  };
}

/**
 * Evaluates full checkpoint-to-checkpoint leg integrity in Ranked mode against
 * straight-line foot pace limits and optional passive pedestrian step cadence.
 */
export function evaluateLegAntiCheat(params: {
  fromCoords?: LatLng | null;
  toCoords: LatLng;
  elapsedSec: number;
  speedLimitMps?: number;
  hasStepTelemetry?: boolean;
  legSteps?: number;
}): { ok: boolean; reason?: string; legDistanceMeters: number; avgSpeedMps: number } {
  const from = params.fromCoords;
  if (!from || !isValidLatLng(from) || !isValidLatLng(params.toCoords)) {
    return { ok: true, legDistanceMeters: 0, avgSpeedMps: 0 };
  }
  const legDistanceMeters = calculateHaversineDistanceMeters(from, params.toCoords);
  const safeDt = Math.max(1, params.elapsedSec);
  const avgSpeedMps = legDistanceMeters / safeDt;
  const limit = params.speedLimitMps ?? 6.7;

  if (legDistanceMeters >= 80 && avgSpeedMps > limit) {
    return {
      ok: false,
      reason: 'VEHICLE_PACE_DETECTED',
      legDistanceMeters,
      avgSpeedMps,
    };
  }

  if (params.hasStepTelemetry && legDistanceMeters >= 120) {
    const steps = Math.max(0, params.legSteps ?? 0);
    const minPlausibleSteps = Math.max(10, Math.floor(legDistanceMeters * 0.12));
    if (steps < minPlausibleSteps) {
      return {
        ok: false,
        reason: 'LOW_STEP_CADENCE_VEHICLE_SUSPECTED',
        legDistanceMeters,
        avgSpeedMps,
      };
    }
  }

  return { ok: true, legDistanceMeters, avgSpeedMps };
}

const EXCLUDED_ACCESS = new Set(['private', 'no', 'customers', 'permit', 'restricted', 'agricultural', 'forestry']);
const EXCLUDED_BUILDINGS = new Set(['residential', 'house', 'apartments', 'detached', 'terrace', 'dormitory', 'industrial', 'warehouse', 'hospital', 'school']);
const EXCLUDED_BARRIERS = new Set(['fence', 'wall', 'gate', 'bollard', 'lift_gate']);
const EXCLUDED_LANDUSE = new Set(['military', 'industrial', 'construction', 'quarry', 'railway', 'landfill', 'cemetery', 'basin', 'reservoir']);
const EXCLUDED_NATURAL = new Set(['water', 'wetland', 'cliff', 'scree', 'sinkhole', 'mud']);
const EXCLUDED_AMENITY = new Set(['hospital', 'clinic', 'school', 'kindergarten', 'grave_yard', 'prison', 'police', 'fire_station']);
const EXCLUDED_HIGHWAY = new Set(['motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link']);

/**
 * Returns true if OpenStreetMap element tags represent hazardous traffic lanes,
 * water/cliff terrain, railway tracks, restricted private grounds, or sensitive sites.
 */
export function isHazardousOsmTags(tags: Record<string, any>): boolean {
  if (!tags || typeof tags !== 'object') return false;
  const access = String(tags.access || '').toLowerCase();
  const building = String(tags.building || '').toLowerCase();
  const barrier = String(tags.barrier || '').toLowerCase();
  const landuse = String(tags.landuse || '').toLowerCase();
  const naturalTag = String(tags.natural || '').toLowerCase();
  const highway = String(tags.highway || '').toLowerCase();
  const amenity = String(tags.amenity || '').toLowerCase();

  if (EXCLUDED_ACCESS.has(access)) return true;
  if (EXCLUDED_BUILDINGS.has(building)) return true;
  if (EXCLUDED_BARRIERS.has(barrier)) return true;
  if (EXCLUDED_LANDUSE.has(landuse)) return true;
  if (EXCLUDED_NATURAL.has(naturalTag)) return true;
  if (EXCLUDED_HIGHWAY.has(highway)) return true;
  if (EXCLUDED_AMENITY.has(amenity)) return true;
  if (tags.waterway || tags.railway) return true;
  if (String(tags.bridge || '').toLowerCase() === 'yes') return true;
  if (String(tags.tunnel || '').toLowerCase() === 'yes') return true;
  if (String(tags.fee || '').toLowerCase() === 'yes') return true;
  if (String(tags.indoor || '').toLowerCase() === 'yes') return true;
  return false;
}

export interface CheckpointCoord {
  id: string;
  order: number;
  lat: number;
  lng: number;
  name?: string;
}

export interface CheckpointGenerationOptions {
  polygonPoints?: LatLng[];
  excludeCoords?: LatLng[];
  startCoords?: LatLng;
  protocolCode?: 'BLITZ_SURGE' | 'STRIDE_PROTOCOL' | 'APEX_TRIAL';
  isRanked?: boolean;
}

interface WeightedCandidate {
  lat: number;
  lng: number;
  name: string;
  weight: number;
}

function offsetLatLng(origin: LatLng, dxMeters: number, dyMeters: number): LatLng {
  const latRad = (origin.lat * Math.PI) / 180;
  const cosLat = Math.max(0.05, Math.cos(latRad));
  const dLat = dyMeters / 111320.0;
  const dLng = dxMeters / (111320.0 * cosLat);
  return {
    lat: parseFloat((origin.lat + dLat).toFixed(6)),
    lng: parseFloat((origin.lng + dLng).toFixed(6)),
  };
}

function computeLocalBearing(from: LatLng, to: LatLng): number {
  const meanLatRad = (((from.lat + to.lat) / 2) * Math.PI) / 180;
  const dx = (to.lng - from.lng) * Math.cos(meanLatRad);
  const dy = to.lat - from.lat;
  return Math.atan2(dx, dy);
}

function classifyOsmCandidate(tags: Record<string, any>): { weight: number; descriptiveType: string } {
  if (tags.amenity === 'park' || tags.leisure === 'park') {
    return { weight: 3.5, descriptiveType: 'Community Park' };
  }
  if (tags.amenity === 'plaza' || tags.leisure === 'square') {
    return { weight: 3.5, descriptiveType: 'Civic Plaza' };
  }
  if (tags.tourism === 'viewpoint' || tags.tourism === 'monument' || tags.tourism === 'artwork' || tags.tourism === 'attraction') {
    return { weight: 3.5, descriptiveType: 'Public Landmark' };
  }
  if (tags.amenity === 'fountain' || tags.amenity === 'library' || tags.amenity === 'community_centre' || tags.amenity === 'townhall' || tags.amenity === 'marketplace') {
    return { weight: 3.2, descriptiveType: 'Civic Hub' };
  }
  if (tags.leisure === 'playground' || tags.leisure === 'garden' || tags.leisure === 'sports_centre') {
    return { weight: 3.0, descriptiveType: 'Public Parkland' };
  }
  if (tags.highway === 'footway' || tags.highway === 'pedestrian' || tags.highway === 'path') {
    return { weight: 2.2, descriptiveType: 'Public Promenade' };
  }
  if (tags.highway === 'crossing') {
    return { weight: 2.0, descriptiveType: 'Pedestrian Crossing' };
  }
  if (tags.highway === 'bus_stop') {
    return { weight: 2.0, descriptiveType: 'Public Transit Stop' };
  }
  if (tags.highway === 'living_street' || tags.highway === 'cycleway') {
    return { weight: 1.8, descriptiveType: 'Public Walkway' };
  }
  return { weight: 1.0, descriptiveType: 'Public Roadway' };
}

function weightedShuffleCandidates<T extends { lat: number; lng: number; weight?: number }>(
  candidates: T[],
  excludeCoords?: LatLng[]
): T[] {
  const scored = candidates.map((cand) => {
    let w = cand.weight ?? 1.0;
    if (excludeCoords && excludeCoords.length > 0) {
      const wasRecentlyUsed = excludeCoords.some(
        (prev) => calculateHaversineDistanceMeters(prev, cand) < 65.0
      );
      if (wasRecentlyUsed) {
        w *= 0.15;
      }
    }
    const u = Math.max(1e-6, Math.random());
    // Efraimidis-Spirakis weighted random key
    const key = Math.pow(u, 1.0 / Math.max(0.05, w));
    return { cand, key };
  });
  scored.sort((a, b) => b.key - a.key);
  return scored.map((item) => item.cand);
}

/**
 * Orders checkpoints using an Opening Hook (#1) and momentum-aware leg chaining
 * so routes feel energetic and natural instead of forcing cross-map ping-pongs.
 */
export function chainCheckpointsWithMomentum<T extends { lat: number; lng: number; weight?: number }>(
  checkpoints: T[],
  options?: {
    startCoords?: LatLng;
    radiusMeters?: number;
    minPreferredLegMeters?: number;
    maxPreferredLegMeters?: number;
    isRanked?: boolean;
  }
): T[] {
  if (checkpoints.length <= 1) return [...checkpoints];

  const remaining = [...checkpoints];
  const ordered: T[] = [];
  const start = options?.startCoords ?? remaining[0];
  const radius = Math.max(100, options?.radiusMeters ?? 500);
  const minLeg = options?.minPreferredLegMeters ?? Math.max(60, Math.min(130, radius * 0.22));
  const maxLeg = options?.maxPreferredLegMeters ?? Math.max(220, Math.min(420, radius * 0.56));

  // 1. Opening Hook: choose CP #1 from an approachable warm-up range (75m - 260m or proportional)
  const hookMin = Math.min(75, radius * 0.18);
  const hookMax = Math.max(160, Math.min(260, radius * 0.48));
  const scoredHooks = remaining.map((cp, idx) => {
    const dist = calculateHaversineDistanceMeters(start, cp);
    const inBand = dist >= hookMin && dist <= hookMax;
    const distPenalty = inBand
      ? 0
      : dist < hookMin
        ? (hookMin - dist) * 1.8
        : (dist - hookMax) * 1.1;
    const landmarkBonus = (cp.weight ?? 1.0) * 18.0;
    const score = landmarkBonus - distPenalty + Math.random() * 45.0;
    return { cp, idx, score, dist };
  });
  scoredHooks.sort((a, b) => b.score - a.score);
  const hookPickPoolSize = Math.min(3, scoredHooks.length);
  const chosenHook = scoredHooks[Math.floor(Math.random() * hookPickPoolSize)];
  const firstIdx = remaining.indexOf(chosenHook.cp);
  ordered.push(remaining.splice(firstIdx, 1)[0]);

  // 2. Momentum chaining for CP #2..N
  let prevBearing: number | null = calculateHaversineDistanceMeters(start, ordered[0]) >= 15
    ? computeLocalBearing(start, ordered[0])
    : null;

  while (remaining.length > 0) {
    const current = ordered[ordered.length - 1];
    const scoredNext = remaining.map((cand) => {
      const dist = calculateHaversineDistanceMeters(current, cand);
      let legScore = 0;
      if (dist >= minLeg && dist <= maxLeg) {
        legScore = 100.0;
      } else if (dist < minLeg) {
        legScore = 100.0 - (minLeg - dist) * 0.8;
      } else {
        legScore = 100.0 - (dist - maxLeg) * 0.55;
      }

      let flowBonus = 0;
      if (prevBearing != null && dist >= 15) {
        const nextBearing = computeLocalBearing(current, cand);
        const cosDelta = Math.cos(nextBearing - prevBearing);
        // Penalize harsh 180° reversals; reward sweeping curves
        if (cosDelta < -0.65) {
          flowBonus = -55.0;
        } else if (cosDelta > -0.2) {
          flowBonus = 24.0;
        }
      }

      const landmarkBonus = (cand.weight ?? 1.0) * 8.0;
      const jitter = Math.random() * 38.0;
      return { cand, totalScore: legScore + flowBonus + landmarkBonus + jitter };
    });

    scoredNext.sort((a, b) => b.totalScore - a.totalScore);
    const pickPool = Math.min(2, scoredNext.length);
    const chosen = scoredNext[Math.floor(Math.random() * pickPool)].cand;
    const chosenIdx = remaining.indexOf(chosen);
    const nextPt = remaining.splice(chosenIdx, 1)[0];
    if (calculateHaversineDistanceMeters(current, nextPt) >= 15) {
      prevBearing = computeLocalBearing(current, nextPt);
    }
    ordered.push(nextPt);
  }

  return ordered;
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

const PUBLIC_PLACE_NAMES = [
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

function computePolygonMetrics(polygon: LatLng[]): {
  centroid: LatLng;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  boundingRadius: number;
} {
  let latSum = 0;
  let lngSum = 0;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;

  for (const p of polygon) {
    latSum += p.lat;
    lngSum += p.lng;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }

  const centroid = { lat: latSum / polygon.length, lng: lngSum / polygon.length };
  let boundingRadius = 0;
  for (const p of polygon) {
    const d = calculateHaversineDistanceMeters(centroid, p);
    if (d > boundingRadius) boundingRadius = d;
  }

  return { centroid, minLat, maxLat, minLng, maxLng, boundingRadius };
}

function generatePolygonFallbackCoords(
  polygon: LatLng[],
  count: number,
  existingPoints: LatLng[] = []
): LatLng[] {
  const { centroid, minLat, maxLat, minLng, maxLng, boundingRadius } = computePolygonMetrics(polygon);
  const minSpacing = Math.min(40.0, Math.max(15.0, boundingRadius * 0.16));
  const chosen: LatLng[] = [];

  const isValidCandidate = (pt: LatLng, spacing: number): boolean => {
    if (!isPointInPolygon(pt, polygon)) return false;
    const allPlaced = [...existingPoints, ...chosen];
    return allPlaced.every((other) => calculateHaversineDistanceMeters(pt, other) >= spacing);
  };

  // Phase 1: Rejection sampling inside polygon bounding box
  for (const spacing of [minSpacing, minSpacing * 0.6, 10.0]) {
    for (let attempt = 0; attempt < 240 && chosen.length < count; attempt++) {
      const candidate: LatLng = {
        lat: parseFloat((minLat + Math.random() * (maxLat - minLat)).toFixed(6)),
        lng: parseFloat((minLng + Math.random() * (maxLng - minLng)).toFixed(6)),
      };
      if (isValidCandidate(candidate, spacing)) {
        chosen.push(candidate);
      }
    }
    if (chosen.length >= count) break;
  }

  // Phase 2: Centroid-to-edge ray interpolation backup for narrow/concave shapes
  if (chosen.length < count && isPointInPolygon(centroid, polygon)) {
    for (let attempt = 0; attempt < 120 && chosen.length < count; attempt++) {
      const v = polygon[Math.floor(Math.random() * polygon.length)];
      const t = 0.2 + Math.random() * 0.65;
      const candidate: LatLng = {
        lat: parseFloat((centroid.lat + (v.lat - centroid.lat) * t).toFixed(6)),
        lng: parseFloat((centroid.lng + (v.lng - centroid.lng) * t).toFixed(6)),
      };
      if (isValidCandidate(candidate, 10.0)) {
        chosen.push(candidate);
      }
    }
  }

  // Phase 3: Final safety fill near centroid if polygon is tiny/degenerate
  while (chosen.length < count) {
    const angle = Math.random() * 2 * Math.PI;
    const r = Math.min(25, Math.max(5, boundingRadius * 0.25)) * Math.sqrt(Math.random());
    chosen.push(offsetLatLng(centroid, r * Math.cos(angle), r * Math.sin(angle)));
  }

  return chosen;
}

/**
 * Randomized area-uniform fallback generator producing designated public road intersections
 * and civic waypoints. Respects custom polygon boundaries when provided, rotates randomly on
 * every call, enforces >= 40m separation, and chains checkpoints with momentum flow.
 */
export function generatePublicRoadWaypointsFallback(
  center: LatLng,
  radiusMeters: number,
  count: number,
  options?: CheckpointGenerationOptions & {
    minRadiusOverride?: number;
    maxRadiusOverride?: number;
    existingPoints?: LatLng[];
  }
): CheckpointCoord[] {
  const targetCount = Math.max(1, count);
  const polygon = options?.polygonPoints && options.polygonPoints.length >= 3
    ? options.polygonPoints
    : undefined;
  const existingPoints = options?.existingPoints ?? [];

  let candidates: WeightedCandidate[] = [];

  if (polygon) {
    const pts = generatePolygonFallbackCoords(polygon, targetCount, existingPoints);
    candidates = pts.map((pt, idx) => ({
      lat: pt.lat,
      lng: pt.lng,
      name: PUBLIC_PLACE_NAMES[idx % PUBLIC_PLACE_NAMES.length],
      weight: 1.0,
    }));
  } else {
    const safeRadius = options?.maxRadiusOverride ?? Math.max(35, radiusMeters * 0.80);
    const minRadius = Math.min(safeRadius - 5, options?.minRadiusOverride ?? Math.max(25, radiusMeters * 0.20));
    const baseRotation = Math.random() * 2 * Math.PI;
    const sectorOrder = shuffleArray(Array.from({ length: targetCount }, (_, idx) => idx));
    const sectorWidth = (2 * Math.PI) / targetCount;
    const placed: LatLng[] = [];

    for (let i = 0; i < targetCount; i++) {
      const sectorIdx = sectorOrder[i];
      let chosenPoint: LatLng | null = null;

      for (const spacing of [40.0, 28.0, 15.0]) {
        for (let attempt = 0; attempt < 30; attempt++) {
          const jitter = (Math.random() - 0.5) * sectorWidth * 0.84;
          const theta = baseRotation + sectorIdx * sectorWidth + jitter;
          // Stratified radial band + area-uniform sqrt draw
          const bandMin = (i % 3) / 3.0;
          const bandMax = ((i % 3) + 1) / 3.0;
          const u = bandMin + Math.random() * (bandMax - bandMin);
          const r = minRadius + (safeRadius - minRadius) * Math.sqrt(u);

          const candidate = offsetLatLng(center, r * Math.cos(theta), r * Math.sin(theta));
          const allExisting = [...existingPoints, ...placed];
          const isSpaced = allExisting.every(
            (existing) => calculateHaversineDistanceMeters(candidate, existing) >= spacing
          );

          if (isSpaced) {
            chosenPoint = candidate;
            break;
          }
        }
        if (chosenPoint) break;
      }

      if (!chosenPoint) {
        const theta = baseRotation + sectorIdx * sectorWidth + (Math.random() - 0.5) * 0.4;
        const r = minRadius + (safeRadius - minRadius) * Math.sqrt(Math.random());
        chosenPoint = offsetLatLng(center, r * Math.cos(theta), r * Math.sin(theta));
      }

      placed.push(chosenPoint);
      candidates.push({
        lat: chosenPoint.lat,
        lng: chosenPoint.lng,
        name: PUBLIC_PLACE_NAMES[i % PUBLIC_PLACE_NAMES.length],
        weight: 1.0,
      });
    }
  }

  const ordered = chainCheckpointsWithMomentum(candidates, {
    startCoords: options?.startCoords ?? center,
    radiusMeters,
    isRanked: options?.isRanked,
  });

  const shuffledNames = shuffleArray(PUBLIC_PLACE_NAMES);
  return ordered.map((pt, idx) => ({
    id: `cp_${idx + 1}_${Math.random().toString(36).substring(2, 6)}`,
    order: idx + 1,
    lat: pt.lat,
    lng: pt.lng,
    name: shuffledNames[idx % shuffledNames.length],
  }));
}

/**
 * Fetches real, easily accessible public places (parks, plazas, community squares,
 * pedestrian ways, public crossings, transit stops) from OpenStreetMap Overpass API.
 *
 * Strict Anti-Private Intelligence:
 * - Excludes private residential compounds, houses, apartments, and gated backyards.
 * - Excludes private/restricted/permit/customers access tags.
 * - Excludes fences, walls, gates, and military/industrial zones.
 * - Samples multiple spaced vertices along walkable ways instead of a single static midpoint.
 * - Prioritizes parks/plazas/landmarks over plain roads and avoids recently visited spots.
 * - Enforces custom polygon boundaries when provided and falls back smoothly to randomized geometry.
 */
export async function generatePublicRoadCheckpoints(
  center: LatLng,
  radiusMeters: number,
  count: number,
  options?: CheckpointGenerationOptions
): Promise<CheckpointCoord[]> {
  const targetCount = Math.max(1, count);
  const polygon = options?.polygonPoints && options.polygonPoints.length >= 3
    ? options.polygonPoints
    : undefined;
  const effectiveRadius = polygon
    ? Math.max(radiusMeters, computePolygonMetrics(polygon).boundingRadius)
    : radiusMeters;

  const overpassEndpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  const safeRadius = Math.round(Math.max(30, effectiveRadius * 0.90));

  const query = `[out:json][timeout:5];
(
  node["amenity"~"park|plaza|bench|fountain|library|community_centre|place_of_worship|post_office|townhall|marketplace|drinking_water"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["leisure"~"park|playground|garden|pitch|fitness_station|square|sports_centre"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["tourism"~"viewpoint|attraction|artwork|monument|information"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  node["highway"~"bus_stop|crossing|traffic_signals|mini_roundabout"]["access"!~"private|no|customers|permit|restricted"](around:${safeRadius},${center.lat},${center.lng});
  way["highway"~"footway|pedestrian|living_street|path|cycleway|residential"]["access"!~"private|no|customers|permit|restricted"]["motorroad"!="yes"](around:${safeRadius},${center.lat},${center.lng});
);
out geom 250;`;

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

      const candidatePoints: WeightedCandidate[] = [];

      for (const el of elements) {
        const tags = el.tags || {};
        if (isHazardousOsmTags(tags)) {
          continue;
        }

        const { weight, descriptiveType } = classifyOsmCandidate(tags);
        const rawName = tags.name || descriptiveType;
        const formattedName = formatPublicName(rawName, descriptiveType);

        const pushIfValid = (ptLat: number, ptLng: number) => {
          const pt = { lat: ptLat, lng: ptLng };
          const distFromCenter = calculateHaversineDistanceMeters(center, pt);
          const startRef = options?.startCoords ?? center;
          const distFromStart = calculateHaversineDistanceMeters(startRef, pt);
          if (distFromStart < 20.0) return;
          if (polygon) {
            if (!isPointInPolygon(pt, polygon)) return;
          } else if (distFromCenter > safeRadius) {
            return;
          }
          candidatePoints.push({ lat: ptLat, lng: ptLng, name: formattedName, weight });
        };

        if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lng === 'number') {
          pushIfValid(el.lat, el.lng);
        } else if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length > 0) {
          // Sample up to 4 well-spaced vertices (>= 60m apart) along the walkable road/footpath
          // instead of always returning the exact same static midpoint.
          const geom = el.geometry;
          const startOffset = Math.floor(Math.random() * Math.min(3, geom.length));
          let lastSampled: LatLng | null = null;
          let sampledForWay = 0;

          for (let gi = startOffset; gi < geom.length && sampledForWay < 4; gi++) {
            const g = geom[gi];
            if (!g || typeof g.lat !== 'number' || typeof g.lng !== 'number') continue;
            const pt = { lat: g.lat, lng: g.lng };
            if (!lastSampled || calculateHaversineDistanceMeters(lastSampled, pt) >= 60.0) {
              pushIfValid(pt.lat, pt.lng);
              lastSampled = pt;
              sampledForWay++;
            }
          }
        }
      }

      if (candidatePoints.length > 0) {
        const shuffled = weightedShuffleCandidates(candidatePoints, options?.excludeCoords);
        const minSpacing = options?.isRanked && effectiveRadius >= 800 ? 65.0 : 40.0;
        const selected: WeightedCandidate[] = [];

        for (const spacing of [minSpacing, 40.0, 28.0]) {
          for (const candidate of shuffled) {
            if (selected.includes(candidate)) continue;
            const isSpaced = selected.every(
              (s) => calculateHaversineDistanceMeters(s, candidate) >= spacing
            );
            if (isSpaced) {
              selected.push(candidate);
              if (selected.length === targetCount) break;
            }
          }
          if (selected.length === targetCount) break;
        }

        // If polygon/sparse area yielded fewer than targetCount real OSM points, keep them
        // and top up the remainder using randomized polygon/circle fallback points.
        if (selected.length < targetCount) {
          const needed = targetCount - selected.length;
          const topUp = generatePublicRoadWaypointsFallback(center, effectiveRadius, needed, {
            ...options,
            existingPoints: selected,
          });
          for (const pt of topUp) {
            selected.push({
              lat: pt.lat,
              lng: pt.lng,
              name: pt.name || 'PUBLIC WAYPOINT',
              weight: 1.0,
            });
          }
        }

        const ordered = options?.isRanked
          ? selected
          : chainCheckpointsWithMomentum(selected, {
              startCoords: options?.startCoords ?? center,
              radiusMeters: effectiveRadius,
            });

        return ordered.slice(0, targetCount).map((pt, idx) => ({
          id: `cp_${idx + 1}_${Math.random().toString(36).substring(2, 6)}`,
          order: idx + 1,
          lat: parseFloat(pt.lat.toFixed(6)),
          lng: parseFloat(pt.lng.toFixed(6)),
          name: pt.name,
        }));
      }
    } catch {
      // Overpass endpoint timed out or failed, try next mirror
    }
  }

  return generatePublicRoadWaypointsFallback(center, effectiveRadius, targetCount, options);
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
 * Generates Ranked Waypoint Dash checkpoints arranged into 3 escalating sprint tiers
 * from the operative's start coordinate (Warmup -> Mid-Sector -> Overdrive Extraction),
 * tailored by the active Daily Protocol and chained with momentum flow.
 */
export async function generateRankedProgressiveCheckpoints(
  center: LatLng,
  radiusMeters = 1000,
  count = 15,
  options?: CheckpointGenerationOptions
): Promise<CheckpointCoord[]> {
  const targetCount = Math.max(1, count);
  const protocolCode = options?.protocolCode ?? 'APEX_TRIAL';
  const startRef = options?.startCoords ?? center;

  // Protocol-specific zone radii & pacing bands
  const effectiveRadius = protocolCode === 'BLITZ_SURGE'
    ? Math.round(radiusMeters * 0.78)
    : radiusMeters;

  const t1Max = protocolCode === 'BLITZ_SURGE' ? effectiveRadius * 0.36 : radiusMeters * 0.34;
  const t2Max = protocolCode === 'STRIDE_PROTOCOL'
    ? radiusMeters * 0.74
    : (protocolCode === 'BLITZ_SURGE' ? effectiveRadius * 0.68 : radiusMeters * 0.68);

  // Request a larger pool of real OSM candidates so each ring has real choices
  const poolSize = Math.max(targetCount * 2, 30);
  const rawPool = await generatePublicRoadCheckpoints(center, effectiveRadius, poolSize, {
    ...options,
    isRanked: true,
    startCoords: startRef,
  });

  const poolWithDist = rawPool.map((cp) => ({
    ...cp,
    dist: calculateHaversineDistanceMeters(startRef, cp),
  }));

  const tier1Quota = Math.min(4, targetCount);
  const tier2Quota = Math.min(6, Math.max(0, targetCount - tier1Quota));
  const tier3Quota = Math.max(0, targetCount - tier1Quota - tier2Quota);

  const used = new Set<string>();
  const takeFromPool = (minD: number, maxD: number, quota: number): CheckpointCoord[] => {
    if (quota <= 0) return [];
    const matching = shuffleArray(
      poolWithDist.filter((p) => !used.has(p.id) && p.dist >= minD && p.dist <= maxD)
    );
    const taken: CheckpointCoord[] = [];
    for (const item of matching) {
      if (taken.length >= quota) break;
      used.add(item.id);
      taken.push({ id: item.id, order: item.order, lat: item.lat, lng: item.lng, name: item.name });
    }
    return taken;
  };

  let tier1 = takeFromPool(35, t1Max, tier1Quota);
  let tier2 = takeFromPool(t1Max * 0.9, t2Max, tier2Quota);
  let tier3 = takeFromPool(t2Max * 0.9, effectiveRadius * 0.95, tier3Quota);

  // Fill any sparse tier from unused pool items closest to that band, or fallback ring
  const fillTier = (
    current: CheckpointCoord[],
    quota: number,
    minBand: number,
    maxBand: number
  ): CheckpointCoord[] => {
    if (current.length >= quota) return current;
    const remainingPool = poolWithDist.filter((p) => !used.has(p.id));
    const midBand = (minBand + maxBand) / 2;
    remainingPool.sort((a, b) => Math.abs(a.dist - midBand) - Math.abs(b.dist - midBand));
    for (const item of remainingPool) {
      if (current.length >= quota) break;
      used.add(item.id);
      current.push({ id: item.id, order: item.order, lat: item.lat, lng: item.lng, name: item.name });
    }
    if (current.length < quota) {
      const existingCoords = [...tier1, ...tier2, ...tier3];
      const fallbackPts = generatePublicRoadWaypointsFallback(center, effectiveRadius, quota - current.length, {
        minRadiusOverride: minBand,
        maxRadiusOverride: maxBand,
        existingPoints: existingCoords,
        startCoords: startRef,
        isRanked: true,
      });
      current.push(...fallbackPts);
    }
    return current;
  };

  tier1 = fillTier(tier1, tier1Quota, 75, t1Max);
  tier2 = fillTier(tier2, tier2Quota, t1Max, t2Max);
  tier3 = fillTier(tier3, tier3Quota, t2Max, effectiveRadius * 0.90);

  // Chain each tier sequentially with momentum flow so Tier 1 -> Tier 2 -> Tier 3 sweeps smoothly
  const maxLeg = protocolCode === 'BLITZ_SURGE' ? 280 : 380;
  const chainedTier1 = chainCheckpointsWithMomentum(tier1, {
    startCoords: startRef,
    radiusMeters: effectiveRadius,
    maxPreferredLegMeters: maxLeg,
    isRanked: true,
  });
  const t2Anchor = chainedTier1.length > 0 ? chainedTier1[chainedTier1.length - 1] : startRef;
  const chainedTier2 = chainCheckpointsWithMomentum(tier2, {
    startCoords: t2Anchor,
    radiusMeters: effectiveRadius,
    maxPreferredLegMeters: maxLeg,
    isRanked: true,
  });
  const t3Anchor = chainedTier2.length > 0 ? chainedTier2[chainedTier2.length - 1] : t2Anchor;
  const chainedTier3 = chainCheckpointsWithMomentum(tier3, {
    startCoords: t3Anchor,
    radiusMeters: effectiveRadius,
    maxPreferredLegMeters: protocolCode === 'STRIDE_PROTOCOL' ? 450 : maxLeg,
    isRanked: true,
  });

  return [...chainedTier1, ...chainedTier2, ...chainedTier3]
    .slice(0, targetCount)
    .map((cp, idx) => ({
      id: cp.id,
      order: idx + 1,
      lat: cp.lat,
      lng: cp.lng,
      name: cp.name,
    }));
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

