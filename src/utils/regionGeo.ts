export function normalizeIsoCountryCode(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = String(raw).trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (clean.length !== 2) return null;
  if (clean === 'UN' || clean === 'XX' || clean === 'T1' || clean === 'ZZ') {
    return null;
  }
  return clean;
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').trim();
  if (!clean) return true;
  if (clean === '127.0.0.1' || clean === '::1' || clean === '0.0.0.0') return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.') || clean.startsWith('169.254.')) {
    return true;
  }
  const m172 = clean.match(/^172\.(\d+)\./);
  if (m172) {
    const oct = parseInt(m172[1], 10);
    if (oct >= 16 && oct <= 31) return true;
  }
  if (clean.toLowerCase().startsWith('fc') || clean.toLowerCase().startsWith('fd') || clean.toLowerCase().startsWith('fe80')) {
    return true;
  }
  return false;
}

export function extractPublicClientIp(
  headers?: Record<string, string | string[] | undefined>,
  remoteIp?: string | null
): string | null {
  const xff = headers?.['x-forwarded-for'];
  const xffFirst = Array.isArray(xff) ? xff[0] : xff?.split(',')[0];
  const xReal = headers?.['x-real-ip'];
  const candidates = [
    xffFirst,
    Array.isArray(xReal) ? xReal[0] : xReal,
    remoteIp,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const stripped = String(cand).replace(/^::ffff:/i, '').trim();
    if (stripped && !isPrivateOrLoopbackIp(stripped)) {
      return stripped;
    }
  }
  return null;
}

export function extractEdgeCountryHeader(
  headers?: Record<string, string | string[] | undefined>
): string | null {
  if (!headers) return null;
  const headerNames = [
    'cf-ipcountry',
    'x-vercel-ip-country',
    'cloudfront-viewer-country',
    'x-country-code',
  ];
  for (const name of headerNames) {
    const val = headers[name];
    const first = Array.isArray(val) ? val[0] : val;
    const norm = normalizeIsoCountryCode(first);
    if (norm) return norm;
  }
  return null;
}

export async function detectCountryFromCoords(
  lat?: number | null,
  lng?: number | null
): Promise<string | null> {
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
  ) {
    return null;
  }

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}&zoom=3&addressdetails=1`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'TOPA-Game-Server/1.0',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { address?: { country_code?: string } };
    return normalizeIsoCountryCode(data?.address?.country_code);
  } catch {
    return null;
  }
}

export async function detectCountryFromPublicIp(ip?: string | null): Promise<string | null> {
  if (!ip || isPrivateOrLoopbackIp(ip)) return null;
  try {
    const url = `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { success?: boolean; country_code?: string };
    if (data?.success === false) return null;
    return normalizeIsoCountryCode(data?.country_code);
  } catch {
    return null;
  }
}

export async function resolveRegionCountry(params: {
  lat?: number | null;
  lng?: number | null;
  headers?: Record<string, string | string[] | undefined>;
  remoteIp?: string | null;
  fallbackCountry?: string | null;
}): Promise<{
  countryCode: string;
  source: 'gps' | 'edge' | 'ip' | 'locale' | 'default';
}> {
  const fromCoords = await detectCountryFromCoords(params.lat, params.lng);
  if (fromCoords) {
    return { countryCode: fromCoords, source: 'gps' };
  }

  const fromEdge = extractEdgeCountryHeader(params.headers);
  if (fromEdge) {
    return { countryCode: fromEdge, source: 'edge' };
  }

  const publicIp = extractPublicClientIp(params.headers, params.remoteIp);
  const fromIp = await detectCountryFromPublicIp(publicIp);
  if (fromIp) {
    return { countryCode: fromIp, source: 'ip' };
  }

  const fromFallback = normalizeIsoCountryCode(params.fallbackCountry);
  if (fromFallback) {
    return { countryCode: fromFallback, source: 'locale' };
  }

  return { countryCode: 'IN', source: 'default' };
}

/**
 * Resolves the authoritative country for an account handle claim/login, preserving
 * any permanently locked region already bound to the handle or Ranked profile.
 */
export async function resolveEffectiveClaimCountry(params: {
  existingHandleCountry?: string | null;
  existingRankedCountry?: string | null;
  clientCountryCode?: string | null;
  lat?: number | null;
  lng?: number | null;
  headers?: Record<string, string | string[] | undefined>;
  remoteIp?: string | null;
}): Promise<string> {
  const locked =
    normalizeIsoCountryCode(params.existingHandleCountry) ??
    normalizeIsoCountryCode(params.existingRankedCountry);
  if (locked) return locked;

  const clientNorm = normalizeIsoCountryCode(params.clientCountryCode);
  const geo = await resolveRegionCountry({
    lat: typeof params.lat === 'number' ? params.lat : null,
    lng: typeof params.lng === 'number' ? params.lng : null,
    headers: params.headers,
    remoteIp: params.remoteIp,
    fallbackCountry: clientNorm,
  });
  return geo.source === 'gps' || geo.source === 'edge' || geo.source === 'ip'
    ? geo.countryCode
    : (clientNorm ?? geo.countryCode);
}
