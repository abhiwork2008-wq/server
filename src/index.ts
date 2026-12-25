import express, { Request, Response } from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import dotenv from 'dotenv';
import { registerSocketHandlers } from './socket/gameSocket';
import { roomStore } from './services/roomStore';
import { billingService } from './services/billingService';
import { rankedService } from './services/rankedService';
import { getRedisClient } from './services/redis';
import { REDIS_ROOM_TTL_SECONDS } from './types/game.types';
import { normalizeIsoCountryCode, resolveEffectiveClaimCountry, resolveRegionCountry } from './utils/regionGeo';

import path from 'path';
import os from 'os';

dotenv.config();

const app = express();
app.set('trust proxy', true);
const PORT = parseInt(process.env.PORT || '4000', 10);

app.use(express.json());
// Serve mobile test client and static files (allow dotfiles for /.well-known)
app.use(express.static(path.join(__dirname, '../public'), { dotfiles: 'allow' }));

// Dedicated endpoint for Android App Links verification (assetlinks.json)
app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json');
  res.sendFile(path.resolve(__dirname, '../public/.well-known/assetlinks.json'));
});

// Authorized Digital Sellers for Mobile Apps (Google AdMob app-ads.txt)
app.get('/app-ads.txt', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.sendFile(path.resolve(__dirname, '../public/app-ads.txt'));
});

// Authorized Digital Sellers for Mobile Apps (Google AdMob app-ads.txt)
app.get('/app-ads.txt', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.sendFile(path.resolve(__dirname, '../public/app-ads.txt'));
});

// Lightweight ping endpoint for keepalive and connection testing
app.get('/ping', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'pong' });
});

// Check if a unique user ID handle is available
app.get('/api/users/check-handle', async (req: Request, res: Response) => {
  try {
    const rawHandle = req.query.handle as string;
    const deviceId = req.query.deviceId as string | undefined;
    if (!rawHandle) {
      res.status(400).json({ success: false, error: 'handle parameter is required' });
      return;
    }
    const clean = rawHandle.trim().toLowerCase().replace(/^@/, '');
    const normalized = `@${clean}`;
    const available = await roomStore.checkHandleAvailable(normalized, deviceId);
    res.json({
      success: true,
      handle: normalized,
      available,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Detect region using location coordinates / IP geo / edge headers & return existing lock if set
app.get('/api/region/detect', async (req: Request, res: Response) => {
  try {
    const userId = req.query.userId ? String(req.query.userId).trim() : '';
    const displayName = req.query.displayName ? String(req.query.displayName).trim() : undefined;
    const lockRequested = String(req.query.lock || '').toLowerCase() === 'true';

    if (userId) {
      const existingHandleRegion = await roomStore.getAccountRegion(userId);
      if (existingHandleRegion) {
        await rankedService.lockRegionOnce(userId, existingHandleRegion.countryCode, displayName);
        res.json({
          success: true,
          countryCode: existingHandleRegion.countryCode,
          regionLocked: true,
          source: 'account',
        });
        return;
      }
      const existingRankedRegion = await rankedService.getLockedCountryCode(userId);
      if (existingRankedRegion) {
        res.json({
          success: true,
          countryCode: existingRankedRegion,
          regionLocked: true,
          source: 'account',
        });
        return;
      }
    }

    const lat = req.query.lat !== undefined ? Number(req.query.lat) : null;
    const lng = req.query.lng !== undefined ? Number(req.query.lng) : null;
    const fallbackCountry = req.query.fallbackCountry ? String(req.query.fallbackCountry) : null;

    const resolved = await resolveRegionCountry({
      lat,
      lng,
      headers: req.headers,
      remoteIp: req.ip,
      fallbackCountry,
    });

    let regionLocked = false;
    if (userId && lockRequested) {
      const locked = await rankedService.lockRegionOnce(userId, resolved.countryCode, displayName);
      regionLocked = locked.regionLocked;
    }

    res.json({
      success: true,
      countryCode: resolved.countryCode,
      regionLocked,
      source: resolved.source,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Claim a unique user ID handle permanently, bind it to deviceId, and lock region once
app.post('/api/users/claim-handle', async (req: Request, res: Response) => {
  try {
    const { handle, deviceId, callsign, countryCode, lat, lng, googleUid } = req.body || {};
    if (!handle || !deviceId) {
      res.status(400).json({ success: false, error: 'handle and deviceId are required' });
      return;
    }
    const clean = String(handle).trim().toLowerCase().replace(/^@/, '');
    const normalized = `@${clean}`;

    const existing = await roomStore.getAccountRegion(normalized);
    const rankedLocked = await rankedService.getLockedCountryCode(normalized);
    const effectiveCountry = await resolveEffectiveClaimCountry({
      existingHandleCountry: existing?.countryCode,
      existingRankedCountry: rankedLocked,
      clientCountryCode: normalizeIsoCountryCode(countryCode),
      lat: typeof lat === 'number' ? lat : null,
      lng: typeof lng === 'number' ? lng : null,
      headers: req.headers,
      remoteIp: req.ip,
    });

    const result = await roomStore.claimHandle(
      normalized,
      String(deviceId),
      String(callsign || clean),
      effectiveCountry,
      googleUid ? String(googleUid) : undefined
    );
    if (result.success && result.countryCode) {
      await rankedService.lockRegionOnce(normalized, result.countryCode, String(callsign || clean));
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function readCallerIdentity(req: Request): { deviceKey?: string; googleUid?: string } {
  const headerDev = req.headers['x-device-id'];
  const devRaw =
    (req.body && (req.body.deviceKey || req.body.deviceId)) ||
    req.query.deviceKey ||
    req.query.deviceId ||
    (Array.isArray(headerDev) ? headerDev[0] : headerDev);
  const headerGid = req.headers['x-google-uid'];
  const gidRaw =
    (req.body && req.body.googleUid) ||
    req.query.googleUid ||
    (Array.isArray(headerGid) ? headerGid[0] : headerGid);
  return {
    deviceKey: devRaw ? String(devRaw).trim() : undefined,
    googleUid: gidRaw ? String(gidRaw).trim() : undefined,
  };
}

// Billing & Entitlements API (Layers 1, 2, 3)
app.get('/api/billing/entitlements', async (req: Request, res: Response) => {
  try {
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      res.status(400).json({ success: false, error: 'userId query parameter is required' });
      return;
    }
    const { deviceKey, googleUid } = readCallerIdentity(req);
    const ownership = await roomStore.verifyHandleOwnership(userId, deviceKey, googleUid);
    if (!ownership.authorized) {
      res.status(403).json({ success: false, error: ownership.reason });
      return;
    }
    const entitlements = await billingService.getEntitlements(userId, deviceKey);
    res.json({ success: true, entitlements });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/billing/verify-purchase', async (req: Request, res: Response) => {
  try {
    const { userId, productId, purchaseToken, packageName } = req.body || {};
    if (!userId || !productId || !purchaseToken) {
      res.status(400).json({
        success: false,
        error: 'userId, productId, and purchaseToken are required',
      });
      return;
    }
    const { deviceKey, googleUid } = readCallerIdentity(req);
    const ownership = await roomStore.verifyHandleOwnership(String(userId), deviceKey, googleUid);
    if (!ownership.authorized) {
      res.status(403).json({ success: false, error: ownership.reason });
      return;
    }
    const result = await billingService.verifyAndApplyPurchase({
      userId: String(userId),
      productId: String(productId),
      purchaseToken: String(purchaseToken),
      packageName: packageName ? String(packageName) : undefined,
    });
    res.status(result.success ? 200 : 400).json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/billing/rewarded-ad', async (req: Request, res: Response) => {
  try {
    const { userId, rewardType } = req.body || {};
    if (!userId) {
      res.status(400).json({ success: false, error: 'userId is required' });
      return;
    }
    const { deviceKey, googleUid } = readCallerIdentity(req);
    const ownership = await roomStore.verifyHandleOwnership(String(userId), deviceKey, googleUid);
    if (!ownership.authorized) {
      res.status(403).json({ success: false, error: ownership.reason });
      return;
    }
    const normalizedReward = rewardType === 'pro_share_card' ? 'pro_share_card' : 'host_credit';
    const result = await billingService.claimRewardedAdReward(String(userId), normalizedReward, deviceKey);
    res.status(result.success ? 200 : 429).json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Daily Ranked Waypoint Dash API (National & International Leaderboards, Free 1/Day)
app.get('/api/ranked/status', async (req: Request, res: Response) => {
  try {
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      res.status(400).json({ success: false, error: 'userId query parameter is required' });
      return;
    }
    await rankedService.reconcileOrphanedRun(userId, roomStore);
    const displayName = req.query.displayName ? String(req.query.displayName) : undefined;
    const countryCode = req.query.country ? String(req.query.country) : (req.query.countryCode ? String(req.query.countryCode) : undefined);
    const status = await rankedService.getStatus(userId, { displayName, countryCode });
    res.json({ success: true, ...status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/ranked/leaderboard', async (req: Request, res: Response) => {
  try {
    const scope = String(req.query.scope || 'global').toLowerCase() === 'national' ? 'national' : 'global';
    const period = String(req.query.period || 'daily').toLowerCase() === 'season' ? 'season' : 'daily';
    const countryCode = req.query.country ? String(req.query.country) : (req.query.countryCode ? String(req.query.countryCode) : undefined);
    const userId = req.query.userId ? String(req.query.userId) : undefined;
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;

    const board = await rankedService.getLeaderboard({
      scope,
      period,
      countryCode,
      userId,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    res.json({ success: true, ...board });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Match invite deep link landing page
app.get('/join/:roomId', (req: Request, res: Response) => {
  const rawRoomId = req.params.roomId;
  const roomId = (Array.isArray(rawRoomId) ? rawRoomId[0] : String(rawRoomId))
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 12);
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Join TOPA Match — Sector ${roomId}</title>
  <link rel="icon" type="image/png" href="/assets/topa_icon.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=JetBrains+Mono:wght@600;800&family=Space+Grotesk:wght@400;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles/topa-cyber.css">
  <script>
    setTimeout(function() {
      window.location.href = "tapapo://join/" + encodeURIComponent("${roomId}");
    }, 180);
  </script>
</head>
<body style="display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px;">
  <div class="brutalist-card accent-orange" style="max-width:440px; width:100%; text-align:center; padding:30px 24px;">
    <img src="/assets/topa_logo_white.png" alt="TOPA" style="height:34px; margin:0 auto 14px; display:block;" />
    <span class="badge" style="margin-bottom:14px;">ACTIVE SECTOR INVITE</span>
    <h1 class="display-font" style="font-size:36px; color:#FFF; margin-bottom:8px;">INFILTRATE ARENA</h1>
    <p style="font-size:13.5px; color:var(--text-muted); margin-bottom:20px;">
      You've been invited to join an outdoor GPS chase on TOPA. Joining a match is 100% free.
    </p>
    <div style="background:#090D16; border:2px solid var(--orange); padding:16px 20px; font-family:'JetBrains Mono',monospace; font-size:38px; font-weight:800; letter-spacing:6px; color:#FFF; margin-bottom:22px;">
      ${roomId}
    </div>
    <div style="display:flex; flex-direction:column; gap:10px;">
      <a class="btn" href="tapapo://join/${roomId}">LAUNCH TOPA APP</a>
      <a class="btn btn-secondary btn-sm" href="https://play.google.com/store/apps/details?id=com.tapapo.game" target="_blank" rel="noopener">
        INSTALL TOPA ON GOOGLE PLAY
      </a>
    </div>
    <p style="margin-top:18px; font-family:'JetBrains Mono',monospace; font-size:11px; color:var(--text-dim);">
      Open TOPA and tap Join a Game -&gt; enter code <strong style="color:#FFF;">${roomId}</strong>.
    </p>
  </div>
</body>
</html>`);
});

// Public Privacy Policy for Google Play Store compliance
app.get('/privacy', (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, '../public/privacy.html'));
});

// Terms of Service for Google Play Store compliance
app.get('/terms', (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, '../public/terms.html'));
});

// Account & Data Deletion Portal (Google Play Policy Compliance)
app.get('/data-deletion', (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, '../public/data-deletion.html'));
});

// Health check endpoint (minimal status only, no internal config metadata)
app.get('/health', async (_req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

// Room inspection endpoint disabled publicly to prevent unauthorized player roster/GPS exposure
app.get('/api/rooms/:roomId', async (req: Request, res: Response) => {
  const adminKey = process.env.ADMIN_DIAGNOSTICS_KEY;
  if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
    res.status(403).json({ error: 'Restricted endpoint' });
    return;
  }
  try {
    const rawRoomId = req.params.roomId;
    const roomId = (Array.isArray(rawRoomId) ? rawRoomId[0] : String(rawRoomId)).toUpperCase();
    const room = await roomStore.getRoom(roomId);
    if (!room) {
      res.status(404).json({ error: 'Room not found or expired' });
      return;
    }

    const ttl = await roomStore.getRoomTTL(roomId);
    res.json({
      roomId: room.roomId,
      status: room.status,
      playerCount: room.players.size,
      ttlSecondsRemaining: ttl,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

const server = http.createServer(app);

// Socket.IO authoritative server
const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// Register game handlers
registerSocketHandlers(io, roomStore);

// Helper to get local network IP
function getLocalNetworkIP(): string {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

const networkIP = getLocalNetworkIP();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n======================================================`);
  console.log(` 🎮 Authoritative LAPCHUP Game Server Running!`);
  console.log(` 💻 Local Machine:    http://localhost:${PORT}`);
  console.log(` 📱 Mobile Phone URL: http://${networkIP}:${PORT}`);
  console.log(` ⏱️  Redis TTL Policy: 10-day TTL (${REDIS_ROOM_TTL_SECONDS}s)`);
  console.log(` 🔍 Health Endpoint:  http://localhost:${PORT}/health`);
  console.log(` 📡 Ping Endpoint:    http://localhost:${PORT}/ping`);
  console.log(`======================================================\n`);

  // Render free tier keep-alive: ping self every 10 minutes to stay awake during activity
  const externalUrl = process.env.RENDER_EXTERNAL_URL || process.env.SERVER_URL || 'https://tapapo-server.onrender.com';
  if (process.env.NODE_ENV === 'production' && externalUrl) {
    const PING_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
    setInterval(async () => {
      try {
        const pingUrl = `${externalUrl.replace(/\/$/, '')}/ping`;
        const res = await fetch(pingUrl);
        console.log(`[KeepAlive] Self-ping status: ${res.status} at ${new Date().toISOString()}`);
      } catch (err: any) {
        console.warn('[KeepAlive] Self-ping warning:', err?.message || err);
      }
    }, PING_INTERVAL_MS);
    console.log(`[KeepAlive] Scheduled self-ping for ${externalUrl} every 10m`);
  }
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('Shutting down server gracefully...');
  server.close();
  const redis = getRedisClient();
  await redis.quit();
  process.exit(0);
});

export { app, server, io };
