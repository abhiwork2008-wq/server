import express, { Request, Response } from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import dotenv from 'dotenv';
import { registerSocketHandlers } from './socket/gameSocket';
import { roomStore } from './services/roomStore';
import { billingService } from './services/billingService';
import { getRedisClient } from './services/redis';
import { REDIS_ROOM_TTL_SECONDS } from './types/game.types';

import path from 'path';
import os from 'os';

dotenv.config();

const app = express();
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

// Claim a unique user ID handle permanently and bind it to deviceId
app.post('/api/users/claim-handle', async (req: Request, res: Response) => {
  try {
    const { handle, deviceId, callsign } = req.body;
    if (!handle || !deviceId) {
      res.status(400).json({ success: false, error: 'handle and deviceId are required' });
      return;
    }
    const clean = String(handle).trim().toLowerCase().replace(/^@/, '');
    const normalized = `@${clean}`;
    const result = await roomStore.claimHandle(normalized, String(deviceId), String(callsign || clean));
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Billing & Entitlements API (Layers 1, 2, 3)
app.get('/api/billing/entitlements', async (req: Request, res: Response) => {
  try {
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      res.status(400).json({ success: false, error: 'userId query parameter is required' });
      return;
    }
    const entitlements = await billingService.getEntitlements(userId);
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
    const normalizedReward = rewardType === 'pro_share_card' ? 'pro_share_card' : 'host_credit';
    const result = await billingService.claimRewardedAdReward(String(userId), normalizedReward);
    res.status(result.success ? 200 : 429).json(result);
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
