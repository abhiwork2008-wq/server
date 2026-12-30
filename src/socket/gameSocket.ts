import { Server as SocketIOServer, Socket } from 'socket.io';
import { 
  RoomState, 
  RoomStatus, 
  PlayerRole, 
  PlayerState, 
  Player, 
  DEFAULT_ROOM_CONFIG, 
  MAX_PLAYERS_PER_ROOM,
  RoomConfig,
  RunnerSnapshot,
  RunnerPingSnapshotPayload,
  GameMode,
  WaypointWinCondition,
  CheckpointCoord,
} from '../types/game.types';
import { generateRoomCode, isValidRoomCode } from '../utils/codeGen';
import { RedisRoomStore, roomStore } from '../services/roomStore';
import { billingService, COMMANDER_MAX_CHECKPOINTS, COMMANDER_MAX_DURATION_MIN, STANDARD_MAX_CHECKPOINTS, STANDARD_MAX_DURATION_MIN } from '../services/billingService';
import {
  rankedService,
  getDailyProtocol,
  computeRankedRunPoints,
  DailyProtocolSpec,
  RANKED_DURATION_SEC,
  RANKED_RADIUS_METERS,
  RANKED_TOTAL_CHECKPOINTS,
} from '../services/rankedService';
import { resolveEffectiveClaimCountry, resolveRegionCountry } from '../utils/regionGeo';
import { getRedisClient } from '../services/redis';
import { 
  verifyPlayerSpeed, 
  evaluateLegAntiCheat,
  calculateHaversineDistanceMeters, 
  isValidLatLng,
  generateRandomGeofenceCoordinates,
  generatePublicRoadCheckpoints,
  generateRankedProgressiveCheckpoints,
  chainCheckpointsWithMomentum,
  shuffleArray,
  isPointInPolygon,
  LatLng,
} from '../utils/haversine';

const RECENT_WAYPOINT_TTL_SEC = 60 * 60 * 48; // 48h anti-repeat window

async function getRecentWaypointCoords(userId: string): Promise<LatLng[]> {
  try {
    const key = `waypoint:recent:${userId.trim().toLowerCase()}`;
    const raw = await getRedisClient().get(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((pt) => isValidLatLng(pt));
  } catch {
    return [];
  }
}

async function saveRecentWaypointCoords(userId: string, checkpoints: CheckpointCoord[]): Promise<void> {
  try {
    const key = `waypoint:recent:${userId.trim().toLowerCase()}`;
    const prev = await getRecentWaypointCoords(userId);
    const fresh = checkpoints.map((c) => ({ lat: c.lat, lng: c.lng }));
    const merged = [...fresh, ...prev].slice(0, 30);
    await getRedisClient().set(key, JSON.stringify(merged), 'EX', RECENT_WAYPOINT_TTL_SEC);
  } catch {
    // Non-critical anti-repeat cache
  }
}

async function generateSingleRankedNextCheckpoint(params: {
  center: LatLng;
  radiusMeters: number;
  startCoords: LatLng;
  excludeCoords: LatLng[];
  nextOrder: number;
  protocolCode?: DailyProtocolSpec['code'];
}): Promise<CheckpointCoord> {
  const effectiveRadius = params.protocolCode === 'BLITZ_SURGE'
    ? Math.round(params.radiusMeters * 0.78)
    : params.radiusMeters;
  const maxPreferredLeg = params.protocolCode === 'BLITZ_SURGE'
    ? 280
    : (params.protocolCode === 'STRIDE_PROTOCOL' && params.nextOrder > 5 ? 450 : 380);
  const minBand = params.nextOrder <= 4 ? 50 : 75;
  const maxBand = Math.min(effectiveRadius * 0.9, maxPreferredLeg);

  const candidates = await generatePublicRoadCheckpoints(
    params.center,
    effectiveRadius,
    8,
    {
      excludeCoords: params.excludeCoords,
      startCoords: params.startCoords,
      isRanked: true,
    }
  );

  let chosen = candidates.find((cp) => {
    const d = calculateHaversineDistanceMeters(params.startCoords, cp);
    return d >= minBand && d <= maxBand;
  });

  if (!chosen && candidates.length > 0) {
    const targetDist = (minBand + maxBand) / 2;
    chosen = [...candidates].sort(
      (a, b) =>
        Math.abs(calculateHaversineDistanceMeters(params.startCoords, a) - targetDist) -
        Math.abs(calculateHaversineDistanceMeters(params.startCoords, b) - targetDist)
    )[0];
  }

  if (!chosen) {
    const fallback = await generateRankedProgressiveCheckpoints(params.center, params.radiusMeters, 1, {
      excludeCoords: params.excludeCoords,
      startCoords: params.startCoords,
      protocolCode: params.protocolCode,
      isRanked: true,
    });
    chosen = fallback[0];
  }

  return {
    id: chosen.id,
    order: params.nextOrder,
    lat: chosen.lat,
    lng: chosen.lng,
    name: chosen.name,
  };
}

/**
 * Payload definitions for Socket.IO events
 */
export interface CreateRoomDto {
  userId: string;
  displayName?: string;
  deviceId?: string;
  googleUid?: string;
  config?: Partial<RoomConfig>;
}

export interface JoinRoomDto {
  roomId: string;
  userId: string;
  displayName?: string;
  deviceId?: string;
  googleUid?: string;
  role?: PlayerRole;
}

export interface SetRoleDto {
  roomId: string;
  role: PlayerRole;
}

export interface StartGameDto {
  roomId: string;
}

export interface UpdateConfigDto {
  roomId: string;
  config: Partial<RoomConfig>;
}

export interface LocationUpdateDto {
  roomId: string;
  coords: {
    lat: number;
    lng: number;
  };
  speed?: number;
  accuracy?: number;
  timestamp?: number;
  isMocked?: boolean;
}

// ── Background Snapshot Interval Manager (180s by default) ──────────────────
const snapshotTimers = new Map<string, NodeJS.Timeout>();

/**
 * Emits timed runner snapshot pings to all active hunters in the specified room.
 */
export async function emitRunnerPingSnapshot(
  roomId: string, 
  io: SocketIOServer, 
  store: RedisRoomStore
): Promise<void> {
  const normalizedId = roomId.trim().toUpperCase();
  const payload = await store.withRoomLock(normalizedId, async (): Promise<RunnerPingSnapshotPayload | null> => {
    const room = await store.getRoom(normalizedId);
    if (!room || room.status === RoomStatus.ENDED) {
      stopSnapshotTimer(normalizedId);
      return null;
    }

    const now = Date.now();
    // Buffer active runners plus recently disconnected runners (prevents toggle-airplane cloaking)
    const snapshots: RunnerSnapshot[] = [];
    for (const player of room.players.values()) {
      const recentlyDisconnected =
        player.state === PlayerState.DISCONNECTED &&
        player.disconnectedAt != null &&
        now - player.disconnectedAt <= 180_000;
      if (
        player.role === PlayerRole.RUNNER &&
        (player.state === PlayerState.ACTIVE || recentlyDisconnected) &&
        player.lastKnownCoords
      ) {
        snapshots.push({
          playerId: player.userId,
          socketId: player.socketId,
          displayName: player.displayName || `Runner-${player.userId.slice(0, 4)}`,
          coords: player.lastKnownCoords,
          speed: player.speed,
          capturedAt: player.lastUpdatedAt ?? now,
          isDisconnected: player.state === PlayerState.DISCONNECTED,
        });
      }
    }

    room.lastPingSnapshotAt = now;
    await store.saveRoom(room);

    let hunterCount = 0;
    for (const [socketId, player] of room.players.entries()) {
      if (player.role === PlayerRole.HUNTER) {
        io.to(socketId).emit('runner_ping_snapshot', {
          roomId: normalizedId,
          timestamp: now,
          snapshots,
        });
        hunterCount++;
      }
    }

    console.log(`[Snapshot] Room ${normalizedId}: broadcasted ${snapshots.length} runner snapshot(s) to ${hunterCount} hunter(s).`);
    return {
      roomId: normalizedId,
      timestamp: now,
      snapshots,
    };
  });
  void payload;
}

/**
 * Ensures a recurring snapshot timer is active for the room (every 180s).
 */
export function ensureSnapshotTimer(
  roomId: string, 
  io: SocketIOServer, 
  store: RedisRoomStore, 
  intervalSec: number = 180
): void {
  const normalizedId = roomId.trim().toUpperCase();
  if (snapshotTimers.has(normalizedId)) return;

  const intervalMs = Math.max(1000, intervalSec * 1000);
  console.log(`[Snapshot Timer] Starting ${intervalSec}s runner ping snapshot interval for room ${normalizedId}`);

  const timer = setInterval(() => {
    emitRunnerPingSnapshot(normalizedId, io, store).catch((err) => {
      console.error(`[Snapshot Timer] Error emitting ping in room ${normalizedId}:`, err);
    });
  }, intervalMs);
  timer.unref();

  snapshotTimers.set(normalizedId, timer);
}

/**
 * Clears and removes a room's snapshot, headstart, match, and disconnect timers.
 */
export function stopSnapshotTimer(roomId: string): void {
  const normalizedId = roomId.trim().toUpperCase();
  const timer = snapshotTimers.get(normalizedId);
  if (timer) {
    clearInterval(timer);
    snapshotTimers.delete(normalizedId);
    console.log(`[Snapshot Timer] Stopped snapshot timer for room ${normalizedId}`);
  }
  const matchTimer = snapshotTimers.get(`match_${normalizedId}`);
  if (matchTimer) {
    clearTimeout(matchTimer);
    snapshotTimers.delete(`match_${normalizedId}`);
    console.log(`[Snapshot Timer] Stopped match timer for room ${normalizedId}`);
  }
  const headStartTimer = snapshotTimers.get(`headstart_${normalizedId}`);
  if (headStartTimer) {
    clearTimeout(headStartTimer);
    snapshotTimers.delete(`headstart_${normalizedId}`);
  }
  const dcPrefix = `disconnect_${normalizedId}_`;
  for (const [k, t] of Array.from(snapshotTimers.entries())) {
    if (k.startsWith(dcPrefix)) {
      clearTimeout(t);
      snapshotTimers.delete(k);
    }
  }
}

/**
 * Registers Socket.IO game events and authoritative lobby logic
 */
export function registerSocketHandlers(io: SocketIOServer, store: RedisRoomStore = roomStore) {
  // Fast in-memory socket to roomId mapping for O(1) disconnect resolution
  const socketToRoom = new Map<string, string>();

  const scheduleWaypointTimeLimitCheck = (roomId: string) => {
    const normalizedId = roomId.trim().toUpperCase();
    const timerKey = `match_${normalizedId}`;
    const existing = snapshotTimers.get(timerKey);
    if (existing) {
      clearTimeout(existing);
      snapshotTimers.delete(timerKey);
    }

    const evaluateOrSchedule = async () => {
      const currentRoom = await store.getRoom(normalizedId);
      if (!currentRoom || currentRoom.status === RoomStatus.ENDED) return;

      const isRankedRoom = Boolean(currentRoom.config.isRanked || currentRoom.config.is_ranked);
      const baseDurationSec = isRankedRoom
        ? RANKED_DURATION_SEC
        : (currentRoom.config.roundDurationSec || 900);
      const startedAt = currentRoom.startedAt || Date.now();
      const now = Date.now();
      let nextDeadlineMs: number | null = null;
      let changed = false;

      for (const [sId, p] of currentRoom.players.entries()) {
        if (p.timeExpired) continue;
        const playerDeadlineMs = startedAt + Math.max(10, baseDurationSec + (p.bonusTimeSec || 0)) * 1000;
        if (playerDeadlineMs <= now + 50) {
          p.timeExpired = true;
          changed = true;
          io.to(sId).emit('waypoint_alert', {
            roomId: normalizedId,
            alertMessage: "Time's up. Head back.",
          });
        } else if (nextDeadlineMs == null || playerDeadlineMs < nextDeadlineMs) {
          nextDeadlineMs = playerDeadlineMs;
        }
      }

      if (nextDeadlineMs == null) {
        let bestPlayer: Player | null = null;
        let maxCompleted = -1;
        for (const p of currentRoom.players.values()) {
          const count = p.completedCheckpoints?.length || 0;
          if (count > maxCompleted) {
            maxCompleted = count;
            bestPlayer = p;
          }
        }

        let rankedSummary: any = null;
        if (isRankedRoom && !currentRoom.rankedRecorded && bestPlayer) {
          const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
          const isCheated = Boolean(
            bestPlayer.isGpsSpoofed ||
            bestPlayer.rankedViolationReason ||
            (bestPlayer.totalOverspeedCount || 0) >= 2 ||
            (bestPlayer.consecutiveOverspeedCount || 0) >= 3
          );
          const totalCp = currentRoom.config.total_checkpoints ?? RANKED_TOTAL_CHECKPOINTS;
          rankedSummary = await rankedService.recordRankedResult({
            userId: bestPlayer.userId,
            displayName: bestPlayer.displayName || 'Runner',
            countryCode: currentRoom.config.countryCode,
            checkpointsCompleted: bestPlayer.completedCheckpoints?.length || 0,
            totalCheckpoints: totalCp,
            elapsedSec,
            isDisqualified: isCheated,
          });
          currentRoom.rankedRecorded = true;
        }

        currentRoom.status = RoomStatus.ENDED;
        await store.saveRoom(currentRoom);
        stopSnapshotTimer(normalizedId);

        const winPayload = {
          roomId: normalizedId,
          winnerId: bestPlayer?.userId || '',
          winnerName: bestPlayer?.displayName || 'Top Operative',
          winCondition: 'TIME_LIMIT',
          isRanked: isRankedRoom,
          rankedSummary,
          message: "Time's up. Head back.",
          status: RoomStatus.ENDED,
          completedAt: Date.now(),
        };

        io.to(`room:${normalizedId}`).emit('game_ended', winPayload);
        io.to(`room:${normalizedId}`).emit('waypoint_game_over', winPayload);
        console.log(`[WaypointDash] TIME_LIMIT expired in room ${normalizedId}. Winner: ${bestPlayer?.displayName} with ${maxCompleted} checkpoints`);
        return;
      }

      if (changed) {
        await store.saveRoom(currentRoom);
      }

      const delayMs = Math.max(200, nextDeadlineMs - now);
      const timer = setTimeout(() => {
        evaluateOrSchedule().catch((err) => {
          console.error(`[WaypointDash] Time limit check error in ${normalizedId}:`, err);
        });
      }, delayMs);
      timer.unref();
      snapshotTimers.set(timerKey, timer);
    };

    evaluateOrSchedule().catch((err) => {
      console.error(`[WaypointDash] Initial schedule error in ${normalizedId}:`, err);
    });
  };

  io.on('connection', (socket: Socket) => {
    console.log(`[Socket.IO] Client connected: ${socket.id}`);

    // Check unique handle availability
    socket.on('check_handle', async (data: { handle: string; deviceId?: string }, callback?: (res: any) => void) => {
      try {
        const { handle, deviceId } = data;
        if (!handle) {
          callback?.({ success: false, error: 'handle is required' });
          return;
        }
        const clean = handle.trim().toLowerCase().replace(/^@/, '');
        const normalized = `@${clean}`;
        const available = await store.checkHandleAvailable(normalized, deviceId);
        callback?.({ success: true, handle: normalized, available });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    // Claim unique handle permanently and lock account region once via location / IP geo
    socket.on(
      'claim_handle',
      async (
        data: {
          handle: string;
          deviceId: string;
          callsign?: string;
          countryCode?: string;
          googleUid?: string;
          lat?: number;
          lng?: number;
        },
        callback?: (res: any) => void
      ) => {
        try {
          const { handle, deviceId, callsign, countryCode, googleUid, lat, lng } = data;
          if (!handle || !deviceId) {
            callback?.({ success: false, error: 'handle and deviceId are required' });
            return;
          }
          const clean = handle.trim().toLowerCase().replace(/^@/, '');
          const normalized = `@${clean}`;

          const existing = await store.getAccountRegion(normalized);
          const rankedLocked = await rankedService.getLockedCountryCode(normalized);
          const effectiveCountry = await resolveEffectiveClaimCountry({
            existingHandleCountry: existing?.countryCode,
            existingRankedCountry: rankedLocked,
            clientCountryCode: countryCode,
            lat,
            lng,
            headers: socket.handshake.headers as Record<string, string | string[] | undefined>,
            remoteIp: socket.handshake.address,
          });

          const result = await store.claimHandle(
            normalized,
            deviceId,
            callsign || clean,
            effectiveCountry,
            googleUid
          );
          if (result.success && result.countryCode) {
            await rankedService.lockRegionOnce(normalized, result.countryCode, callsign || clean);
          }
          callback?.(result);
        } catch (err: any) {
          callback?.({ success: false, error: err.message });
        }
      }
    );

    // Monetization & Entitlements Sync (Layers 1, 2, 3)
    socket.on('get_entitlements', async (data: { userId: string; deviceKey?: string; deviceId?: string; googleUid?: string }, callback?: (res: any) => void) => {
      try {
        const userId = String(data?.userId || '').trim();
        if (!userId) {
          callback?.({ success: false, error: 'userId is required' });
          return;
        }
        const devKey = data?.deviceKey || data?.deviceId;
        const own = await store.verifyHandleOwnership(userId, devKey, data?.googleUid);
        if (!own.authorized) {
          callback?.({ success: false, error: own.reason });
          return;
        }
        const entitlements = await billingService.getEntitlements(userId, devKey);
        callback?.({ success: true, entitlements });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    socket.on(
      'verify_play_purchase',
      async (
        data: { userId: string; productId: string; purchaseToken: string; packageName?: string; deviceKey?: string; deviceId?: string; googleUid?: string },
        callback?: (res: any) => void
      ) => {
        try {
          if (!data?.userId || !data?.productId || !data?.purchaseToken) {
            callback?.({ success: false, error: 'userId, productId, and purchaseToken are required' });
            return;
          }
          const devKey = data?.deviceKey || data?.deviceId;
          const own = await store.verifyHandleOwnership(data.userId, devKey, data?.googleUid);
          if (!own.authorized) {
            callback?.({ success: false, error: own.reason });
            return;
          }
          const result = await billingService.verifyAndApplyPurchase(data);
          callback?.(result);
        } catch (err: any) {
          callback?.({ success: false, error: err.message });
        }
      }
    );

    socket.on(
      'claim_rewarded_ad',
      async (data: { userId: string; rewardType?: 'host_credit' | 'pro_share_card'; deviceKey?: string; deviceId?: string; googleUid?: string }, callback?: (res: any) => void) => {
        try {
          if (!data?.userId) {
            callback?.({ success: false, error: 'userId is required' });
            return;
          }
          const devKey = data?.deviceKey || data?.deviceId;
          const own = await store.verifyHandleOwnership(data.userId, devKey, data?.googleUid);
          if (!own.authorized) {
            callback?.({ success: false, error: own.reason });
            return;
          }
          const rewardType = data.rewardType === 'pro_share_card' ? 'pro_share_card' : 'host_credit';
          const result = await billingService.claimRewardedAdReward(data.userId, rewardType, devKey);
          callback?.(result);
        } catch (err: any) {
          callback?.({ success: false, error: err.message });
        }
      }
    );

    /**
     * CREATE_ROOM:
     * Generates a 6-character uppercase alphanumeric room code, verifies hosting entitlements,
     * creates RoomState, stores in Redis with 864,000s (10-day) TTL, and joins socket to room channel.
     */
    socket.on('create_room', async (data: CreateRoomDto, callback?: (res: any) => void) => {
      try {
        const { userId, displayName, deviceId, googleUid, config } = data;
        if (!userId) {
          callback?.({ success: false, error: 'userId is required' });
          return;
        }

        const deviceKey =
          typeof deviceId === 'string' && deviceId.trim()
            ? deviceId.trim()
            : (typeof config?.deviceKey === 'string' ? config.deviceKey.trim() : undefined);
        const own = await store.verifyHandleOwnership(userId, deviceKey, googleUid);
        if (!own.authorized) {
          callback?.({ success: false, error: own.reason });
          return;
        }

        const rawMode = String(config?.mode || config?.gameMode || DEFAULT_ROOM_CONFIG.mode).toUpperCase();
        const isRanked = Boolean(config?.isRanked ?? config?.is_ranked ?? false) && rawMode === GameMode.WAYPOINT_DASH;
        const isSinglePlayer = isRanked || Boolean(config?.is_single_player ?? config?.isSinglePlayer ?? false);
        const isSoloFree = isSinglePlayer && rawMode === GameMode.WAYPOINT_DASH;

        let reservedRanked = false;
        if (isRanked) {
          await rankedService.reconcileOrphanedRun(userId, store);
          const reservation = await rankedService.reserveRankedStart(userId, deviceKey);
          if (!reservation.reserved) {
            callback?.({
              success: false,
              code: 'RANKED_DAILY_LIMIT_REACHED',
              error: reservation.reason || 'Daily Ranked attempt already used today.',
            });
            return;
          }
          reservedRanked = true;
        }

        const authz = await billingService.authorizeAndConsumeRoomHost(userId, {
          isSinglePlayer: isSoloFree,
          gameMode: rawMode,
          deviceKey,
        });

        if (!authz.allowed) {
          if (reservedRanked) {
            await rankedService.releaseRankedReservation(userId, deviceKey);
          }
          callback?.({
            success: false,
            code: authz.code,
            error: authz.error || 'Hosting credit required',
            entitlements: authz.entitlements,
          });
          return;
        }

        const isFreeRoam =
          !isRanked &&
          rawMode === GameMode.WAYPOINT_DASH &&
          (Boolean(config?.isFreeRoam ?? config?.is_free_roam) ||
            String(config?.win_condition ?? config?.winCondition ?? '').toUpperCase() === 'FREE_ROAM');

        // Enforce tier caps on room duration & checkpoints cleanly
        const requestedDuration = isRanked
          ? RANKED_DURATION_SEC
          : (isFreeRoam ? 0 : (config?.roundDurationSec ?? DEFAULT_ROOM_CONFIG.roundDurationSec));
        const maxDurSec = (authz.hostTier === 'COMMANDER' ? COMMANDER_MAX_DURATION_MIN : STANDARD_MAX_DURATION_MIN) * 60;
        const clampedDuration = isRanked
          ? RANKED_DURATION_SEC
          : (isFreeRoam
              ? 0
              : (isSoloFree ? Math.min(requestedDuration, 60 * 60) : Math.min(requestedDuration, maxDurSec)));

        const requestedCheckpoints = isRanked
          ? RANKED_TOTAL_CHECKPOINTS
          : (isFreeRoam ? 0 : (config?.total_checkpoints ?? config?.totalCheckpoints ?? DEFAULT_ROOM_CONFIG.total_checkpoints ?? 5));
        const maxCp = authz.hostTier === 'COMMANDER' ? COMMANDER_MAX_CHECKPOINTS : STANDARD_MAX_CHECKPOINTS;
        const clampedCp = isRanked
          ? RANKED_TOTAL_CHECKPOINTS
          : (isFreeRoam
              ? 0
              : (isSoloFree ? Math.min(requestedCheckpoints, 20) : Math.min(requestedCheckpoints, maxCp)));

        const effectiveRadius = isRanked
          ? RANKED_RADIUS_METERS
          : (config?.geofenceRadiusMeters ?? DEFAULT_ROOM_CONFIG.geofenceRadiusMeters);
        const effectiveWinCondition = isRanked
          ? 'TIME_LIMIT'
          : (isFreeRoam
              ? 'FREE_ROAM'
              : (config?.win_condition ?? config?.winCondition ?? DEFAULT_ROOM_CONFIG.win_condition));
        const effectiveShuffle = isRanked
          ? false
          : Boolean(config?.shuffle_routes ?? config?.shuffleRoutes ?? DEFAULT_ROOM_CONFIG.shuffle_routes);
        const effectiveTimeBonusSec = (isRanked || isFreeRoam || rawMode !== GameMode.WAYPOINT_DASH)
          ? 0
          : Math.max(0, Math.min(120, Number(config?.checkpointTimeBonusSec ?? config?.checkpoint_time_bonus_sec ?? 0) || 0));

        // Generate 6-char uppercase alphanumeric room code (e.g. 'XR7B9P')
        let roomId = generateRoomCode(6);
        let attempts = 0;
        while (await store.roomExists(roomId) && attempts < 5) {
          roomId = generateRoomCode(6);
          attempts++;
        }

        const hostPlayer: Player = {
          socketId: socket.id,
          userId,
          displayName: displayName || `Host-${userId.slice(0, 4)}`,
          role: PlayerRole.NONE,
          state: PlayerState.ACTIVE,
          lastKnownCoords: null,
          lastUpdatedAt: null,
        };

        let authoritativeCountry = config?.countryCode;
        if (isRanked) {
          const lockedRanked =
            (await rankedService.getLockedCountryCode(userId)) ??
            (await store.getAccountRegion(userId))?.countryCode;
          if (lockedRanked) {
            authoritativeCountry = lockedRanked;
          } else {
            const centerLat = Number(config?.geofenceCenter?.lat);
            const centerLng = Number(config?.geofenceCenter?.lng);
            const geo = await resolveRegionCountry({
              lat: Number.isFinite(centerLat) ? centerLat : null,
              lng: Number.isFinite(centerLng) ? centerLng : null,
              headers: socket.handshake.headers as Record<string, string | string[] | undefined>,
              remoteIp: socket.handshake.address,
              fallbackCountry: config?.countryCode,
            });
            authoritativeCountry = geo.countryCode;
            await rankedService.lockRegionOnce(userId, geo.countryCode, displayName);
          }
        }

        const newRoom: RoomState = {
          roomId,
          hostId: userId,
          status: RoomStatus.LOBBY,
          config: {
            ...DEFAULT_ROOM_CONFIG,
            ...(config || {}),
            geofenceRadiusMeters: effectiveRadius,
            roundDurationSec: clampedDuration,
            total_checkpoints: clampedCp,
            totalCheckpoints: clampedCp,
            win_condition: effectiveWinCondition,
            winCondition: effectiveWinCondition,
            is_free_roam: isFreeRoam,
            isFreeRoam: isFreeRoam,
            checkpoint_time_bonus_sec: effectiveTimeBonusSec,
            checkpointTimeBonusSec: effectiveTimeBonusSec,
            is_single_player: isSinglePlayer,
            isSinglePlayer: isSinglePlayer,
            shuffle_routes: effectiveShuffle,
            shuffleRoutes: effectiveShuffle,
            isRanked,
            is_ranked: isRanked,
            countryCode: authoritativeCountry,
            deviceKey,
            maxPlayers: authz.maxPlayers,
            hostTier: authz.hostTier,
          },
          players: new Map([[socket.id, hostPlayer]]),
          createdAt: Date.now(),
          startedAt: null,
        };

        // Save to Redis with 10-day TTL (864000 seconds)
        await store.saveRoom(newRoom);

        socketToRoom.set(socket.id, roomId);
        socket.join(`room:${roomId}`);

        console.log(`[Lobby] Room ${roomId} created by host ${userId} (tier=${authz.hostTier}, maxPlayers=${authz.maxPlayers})`);

        const responsePayload = {
          success: true,
          roomId,
          entitlements: authz.entitlements,
          room: {
            ...newRoom,
            players: Object.fromEntries(newRoom.players),
          },
        };

        callback?.(responsePayload);
        socket.emit('room_created', responsePayload);
      } catch (err: any) {
        console.error('[create_room] Error:', err);
        callback?.({ success: false, error: err.message || 'Failed to create room' });
      }
    });

    /**
     * JOIN_ROOM:
     * Adds player to existing room in Redis and notifies other players.
     */
    socket.on('join_room', async (data: JoinRoomDto, callback?: (res: any) => void) => {
      try {
        const { roomId, userId, displayName, deviceId, googleUid, role } = data;
        const normalizedRoomId = (roomId || '').trim().toUpperCase();

        if (!isValidRoomCode(normalizedRoomId)) {
          callback?.({ success: false, error: 'Invalid 6-character room code format' });
          return;
        }

        const own = await store.verifyHandleOwnership(userId, deviceId, googleUid);
        if (!own.authorized) {
          callback?.({ success: false, error: own.reason });
          return;
        }

        const outcome = await store.withRoomLock(normalizedRoomId, async () => {
          const room = await store.getRoom(normalizedRoomId);
          if (!room) {
            return { error: `Room ${normalizedRoomId} not found or expired` };
          }

          // Cancel any pending disconnect grace forfeit timer for this user
          const dcTimerKey = `disconnect_${normalizedRoomId}_${userId.trim().toLowerCase()}`;
          const existingDcTimer = snapshotTimers.get(dcTimerKey);
          if (existingDcTimer) {
            clearTimeout(existingDcTimer);
            snapshotTimers.delete(dcTimerKey);
          }

          // Purge any stale socket IDs belonging to this user in this room & extract existing state
          let previousPlayer: Player | undefined;
          for (const [existingSocketId, existingPlayer] of room.players.entries()) {
            if (existingPlayer.userId === userId) {
              previousPlayer = { ...existingPlayer };
              if (existingSocketId !== socket.id) {
                room.players.delete(existingSocketId);
                socketToRoom.delete(existingSocketId);
                console.log(`[Lobby] Replaced stale socket ${existingSocketId} for user ${userId} in room ${normalizedRoomId}`);
              }
            }
          }

          const isReconnect = !!previousPlayer;
          const roomMaxPlayers = room.config.maxPlayers ?? MAX_PLAYERS_PER_ROOM;
          const uniqueUserIds = new Set(Array.from(room.players.values()).map((p) => p.userId));
          if (!uniqueUserIds.has(userId) && room.players.size >= roomMaxPlayers) {
            return { error: `Room is full (max ${roomMaxPlayers} players)` };
          }

          const playerState =
            isReconnect && previousPlayer?.state === PlayerState.TAGGED
              ? PlayerState.TAGGED
              : PlayerState.ACTIVE;

          const newPlayer: Player = {
            socketId: socket.id,
            userId,
            displayName: displayName || previousPlayer?.displayName || `Player-${userId.slice(0, 4)}`,
            role: previousPlayer?.role || role || PlayerRole.RUNNER,
            state: playerState,
            disconnectedAt: null,
            lastKnownCoords: previousPlayer?.lastKnownCoords || null,
            lastUpdatedAt: previousPlayer?.lastUpdatedAt || null,
            startCoords: previousPlayer?.startCoords || null,
            lastCheckpointCoords: previousPlayer?.lastCheckpointCoords || null,
            lastCheckpointAt: previousPlayer?.lastCheckpointAt || null,
            cumulativeStepDelta: previousPlayer?.cumulativeStepDelta || 0,
            lastCheckpointSteps: previousPlayer?.lastCheckpointSteps || 0,
            hasStepTelemetry: previousPlayer?.hasStepTelemetry,
            totalOverspeedCount: previousPlayer?.totalOverspeedCount || 0,
            consecutiveOverspeedCount: previousPlayer?.consecutiveOverspeedCount || 0,
            isGpsSpoofed: previousPlayer?.isGpsSpoofed,
            rankedViolationReason: previousPlayer?.rankedViolationReason,
            completedPhotoHashes: previousPlayer?.completedPhotoHashes,
            safeRerollsUsed: previousPlayer?.safeRerollsUsed,
            checkpointQueue: previousPlayer?.checkpointQueue,
            completedCheckpoints: previousPlayer?.completedCheckpoints,
            currentCheckpoint: previousPlayer?.currentCheckpoint,
            finishedAt: previousPlayer?.finishedAt,
            bonusTimeSec: previousPlayer?.bonusTimeSec,
            timeExpired: previousPlayer?.timeExpired,
          };

          room.players.set(socket.id, newPlayer);
          await store.saveRoom(room);
          return { room, newPlayer, isReconnect };
        });

        if ('error' in outcome && outcome.error) {
          callback?.({ success: false, error: outcome.error });
          return;
        }

        const { room, newPlayer, isReconnect } = outcome as {
          room: RoomState;
          newPlayer: Player;
          isReconnect: boolean;
        };

        socketToRoom.set(socket.id, normalizedRoomId);
        socket.join(`room:${normalizedRoomId}`);
        socket.join(normalizedRoomId);

        console.log(`[Lobby] User ${userId} joined room ${normalizedRoomId} as ${newPlayer.role}${isReconnect ? ' (RECONNECTED)' : ''}`);

        const responsePayload = {
          success: true,
          roomId: normalizedRoomId,
          room: {
            ...room,
            players: Object.fromEntries(room.players),
          },
          player: newPlayer,
        };

        callback?.(responsePayload);

        if (isReconnect && room.status !== RoomStatus.LOBBY) {
          io.to(`room:${normalizedRoomId}`).emit('player_reconnected', {
            roomId: normalizedRoomId,
            player: newPlayer,
          });
          if (
            (String(room.config.mode || '').toUpperCase() === 'WAYPOINT_DASH' ||
              String(room.config.gameMode || '').toUpperCase() === 'WAYPOINT_DASH') &&
            newPlayer.currentCheckpoint
          ) {
            const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);
            const isFreeRoamRoom = !isRankedRoom && Boolean(
              room.config.isFreeRoam ||
              room.config.is_free_roam ||
              room.config.win_condition === 'FREE_ROAM' ||
              room.config.winCondition === 'FREE_ROAM'
            );
            const isEndless = isRankedRoom || isFreeRoamRoom;
            io.to(socket.id).emit('next_target', {
              roomId: normalizedRoomId,
              target: newPlayer.currentCheckpoint,
              queue: newPlayer.checkpointQueue,
              remaining: isEndless ? -1 : (newPlayer.checkpointQueue?.length || 0),
              total: isEndless
                ? 0
                : (room.config.total_checkpoints ?? ((newPlayer.completedCheckpoints?.length || 0) + (newPlayer.checkpointQueue?.length || 0))),
              isFreeRoam: isFreeRoamRoom,
              isRanked: isRankedRoom,
              completedCount: newPlayer.completedCheckpoints?.length || 0,
              alertMessage: 'Reconnected. Continue to target.',
            });
          }
        } else {
          socket.to(`room:${normalizedRoomId}`).emit('player_joined', {
            roomId: normalizedRoomId,
            player: newPlayer,
            players: Object.fromEntries(room.players),
          });
        }
      } catch (err: any) {
        console.error('[join_room] Error:', err);
        callback?.({ success: false, error: err.message || 'Failed to join room' });
      }
    });

    /**
     * SET_ROLE:
     * Sets role ('Hunter', 'Runner', 'Spectator', 'None') strictly in LOBBY state.
     */
    socket.on('set_role', async (data: SetRoleDto, callback?: (res: any) => void) => {
      try {
        const { roomId, role } = data;
        const normalizedRoomId = (roomId || '').trim().toUpperCase();
        if (!Object.values(PlayerRole).includes(role)) {
          callback?.({ success: false, error: 'Invalid player role' });
          return;
        }

        const outcome = await store.withRoomLock(normalizedRoomId, async () => {
          const room = await store.getRoom(normalizedRoomId);
          if (!room) {
            return { error: 'Room not found' };
          }
          if (room.status !== RoomStatus.LOBBY) {
            return { error: 'Roles cannot be changed after the match has started' };
          }
          const player = room.players.get(socket.id);
          if (!player) {
            return { error: 'Player not found in room' };
          }
          player.role = role;
          await store.saveRoom(room);
          return { ok: true };
        });

        if ('error' in outcome && outcome.error) {
          callback?.({ success: false, error: outcome.error });
          return;
        }

        io.to(`room:${normalizedRoomId}`).emit('player_role_updated', {
          roomId: normalizedRoomId,
          socketId: socket.id,
          role,
        });

        callback?.({ success: true, role });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * START_GAME / startGame:
     * Transitions room status from LOBBY to HEAD_START / ACTIVE.
     * Initializes the 180s runner ping snapshot interval.
     */
    const handleStartGame = async (data: StartGameDto, callback?: (res: any) => void) => {
      try {
        const { roomId } = data;
        const normalizedRoomId = (roomId || '').trim().toUpperCase();
        const room = await store.getRoom(normalizedRoomId);

        if (!room) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }

        // Authoritative verification: caller must be host
        const player = room.players.get(socket.id);
        if (!player || player.userId !== room.hostId) {
          callback?.({ success: false, error: 'Only the room host can start the game' });
          return;
        }

        // Corner Case: Cannot restart already running or ended game
        if (room.status === RoomStatus.ACTIVE || room.status === RoomStatus.HEAD_START) {
          callback?.({ success: true, status: room.status, message: 'Game already in progress' });
          return;
        }
        if (room.status === RoomStatus.ENDED) {
          callback?.({ success: false, error: 'Cannot start an ended game' });
          return;
        }

        // Check Game Mode (STEALTH vs WAYPOINT_DASH)
        const isWaypointMode =
          String(room.config.mode || '').toUpperCase() === 'WAYPOINT_DASH' ||
          String(room.config.gameMode || '').toUpperCase() === 'WAYPOINT_DASH';

        const playerEntries = Array.from(room.players.entries());

        if (isWaypointMode) {
          const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);
          if (isRankedRoom) {
            const devKey = typeof room.config.deviceKey === 'string' ? room.config.deviceKey : undefined;
            const rankedGate = await rankedService.canStartRankedToday(room.hostId, Date.now(), devKey);
            if (!rankedGate.allowed) {
              callback?.({
                success: false,
                code: 'RANKED_DAILY_LIMIT_REACHED',
                error: rankedGate.reason || 'Daily Ranked attempt already used today.',
              });
              return;
            }
          }

          // WAYPOINT DASH (PHOTO HUNT / WAYPOINT RANKED / FREE ROAM) LOGIC
          const isFreeRoamRoom =
            !isRankedRoom &&
            (Boolean(room.config.isFreeRoam || room.config.is_free_roam) ||
              String(room.config.win_condition || room.config.winCondition || '').toUpperCase() === 'FREE_ROAM');
          const totalCheckpoints = isRankedRoom
            ? RANKED_TOTAL_CHECKPOINTS
            : (isFreeRoamRoom
                ? 0
                : Math.max(
                    3,
                    Math.min(20, room.config.total_checkpoints || room.config.totalCheckpoints || 5)
                  ));
          const initialBatchCount = isRankedRoom ? 1 : (isFreeRoamRoom ? 8 : totalCheckpoints);
          room.config.total_checkpoints = totalCheckpoints;
          room.config.totalCheckpoints = totalCheckpoints;
          room.config.is_free_roam = isFreeRoamRoom;
          room.config.isFreeRoam = isFreeRoamRoom;
          room.config.win_condition = isRankedRoom
            ? 'TIME_LIMIT'
            : (isFreeRoamRoom ? 'FREE_ROAM' : (room.config.win_condition || room.config.winCondition || 'FIRST_TO_FINISH'));
          room.config.winCondition = room.config.win_condition;
          if (isFreeRoamRoom) {
            room.config.roundDurationSec = 0;
            room.config.checkpoint_time_bonus_sec = 0;
            room.config.checkpointTimeBonusSec = 0;
          }

          const hasZone = (isRankedRoom || isFreeRoamRoom) ? true : (room.config.has_zone !== false && room.config.hasZone !== false);
          room.config.has_zone = hasZone;
          room.config.hasZone = hasZone;

          const polygonPoints =
            !isRankedRoom &&
            room.config.zoneType === 'POLYGON' &&
            Array.isArray(room.config.polygonPoints) &&
            room.config.polygonPoints.length >= 3
              ? room.config.polygonPoints
              : undefined;

          const center = room.config.geofenceCenter ||
            (polygonPoints
              ? {
                  lat: polygonPoints.reduce((s, p) => s + p.lat, 0) / polygonPoints.length,
                  lng: polygonPoints.reduce((s, p) => s + p.lng, 0) / polygonPoints.length,
                }
              : { lat: 18.6260, lng: 73.8122 });
          const radius = isRankedRoom
            ? RANKED_RADIUS_METERS
            : (hasZone
                ? (room.config.geofenceRadiusMeters && room.config.geofenceRadiusMeters > 0 ? room.config.geofenceRadiusMeters : 500.0)
                : 2500.0);

          const startCoords = player.lastKnownCoords || center;
          const excludeCoords = await getRecentWaypointCoords(room.hostId);
          const rankedProtocol = isRankedRoom ? getDailyProtocol() : null;

          // Ranked spawns only 1 active checkpoint up front; subsequent ones spawn 1-by-1 after player confirms
          const masterCheckpoints = isRankedRoom
            ? [
                await generateSingleRankedNextCheckpoint({
                  center,
                  radiusMeters: radius,
                  startCoords,
                  excludeCoords,
                  nextOrder: 1,
                  protocolCode: rankedProtocol?.code,
                }),
              ]
            : await generatePublicRoadCheckpoints(center, radius, initialBatchCount, {
                polygonPoints,
                excludeCoords,
                startCoords,
                isRanked: false,
              });
          room.config.masterCheckpoints = masterCheckpoints;
          await saveRecentWaypointCoords(room.hostId, masterCheckpoints);

          // Check if randomized routes are enabled (Ranked preserves progressive tier order)
          const isRandomized = !isRankedRoom && room.config.shuffle_routes !== false && room.config.shuffleRoutes !== false;

          const roomStartedAt = Date.now();
          playerEntries.forEach(([_, p]) => {
            p.role = PlayerRole.RUNNER;
            const assignedRoute = isRandomized
              ? chainCheckpointsWithMomentum(masterCheckpoints, {
                  startCoords: p.lastKnownCoords || center,
                  radiusMeters: radius,
                }).map((cp, idx) => ({ ...cp, order: idx + 1 }))
              : masterCheckpoints.map((cp, idx) => ({ ...cp, order: idx + 1 }));
            p.checkpointQueue = assignedRoute;
            p.completedCheckpoints = [];
            p.currentCheckpoint = assignedRoute[0] || null;
            p.finishedAt = null;
            p.bonusTimeSec = 0;
            p.timeExpired = false;
            p.startCoords = p.lastKnownCoords || center;
            p.lastCheckpointCoords = p.lastKnownCoords || center;
            p.lastCheckpointAt = roomStartedAt;
            p.cumulativeStepDelta = 0;
            p.lastCheckpointSteps = 0;
            p.totalOverspeedCount = 0;
            p.rankedViolationReason = null;
            p.completedPhotoHashes = [];
            p.safeRerollsUsed = 0;
          });

          if (isRankedRoom) {
            const devKey = typeof room.config.deviceKey === 'string' ? room.config.deviceKey : undefined;
            await rankedService.markDailyAttemptStarted(room.hostId, normalizedRoomId, {
              displayName: player.displayName,
              countryCode: room.config.countryCode,
              deviceKey: devKey,
            });
          }

          console.log(`[WaypointDash] Initialized ${isFreeRoamRoom ? 'FREE_ROAM (unlimited)' : totalCheckpoints} ${isRankedRoom ? 'RANKED ' : ''}road/public checkpoints within ${radius}m geofence for room ${normalizedRoomId}. Route mode: ${isRandomized ? 'RANDOMIZED' : 'PROGRESSIVE'}. Assigned to ${playerEntries.length} operative(s).`);
        } else {
          // Role Assignment for match (Among Us style):
          // Support multiple hunters if configured in lobby settings!
          const maxAllowedHunters = playerEntries.length > 1 ? playerEntries.length - 1 : 1;
          const targetHunterCount = Math.max(1, Math.min(
            (room.config as any)?.hunterCount ?? (room.config as any)?.huntersCount ?? 1,
            maxAllowedHunters
          ));

          const currentHunters = playerEntries.filter(([_, p]) => p.role === PlayerRole.HUNTER);
          
          if (currentHunters.length === 0 && playerEntries.length > 0) {
            // Shuffle player indices
            const indices = Array.from({ length: playerEntries.length }, (_, i) => i);
            for (let i = indices.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [indices[i], indices[j]] = [indices[j], indices[i]];
            }
            const hunterIndices = new Set(indices.slice(0, targetHunterCount));

            playerEntries.forEach(([_, p], idx) => {
              p.role = hunterIndices.has(idx) ? PlayerRole.HUNTER : PlayerRole.RUNNER;
            });
            console.log(`[Lobby] Role Roulette: Assigned ${targetHunterCount} SEEKER/HUNTER(s). Remaining ${playerEntries.length - targetHunterCount} as RUNNERS.`);
          } else {
            // Preserve explicitly assigned Hunters in Lobby while guaranteeing >= 1 Runner whenever 2+ players exist
            if (currentHunters.length > maxAllowedHunters) {
              const allowedHunterEntries = currentHunters.slice(0, maxAllowedHunters);
              const allowedHunterIds = new Set(allowedHunterEntries.map(([sId]) => sId));
              playerEntries.forEach(([sId, p]) => {
                p.role = allowedHunterIds.has(sId) ? PlayerRole.HUNTER : PlayerRole.RUNNER;
              });
            } else {
              let needed = targetHunterCount - currentHunters.length;
              playerEntries.forEach(([_, p]) => {
                if (p.role === PlayerRole.NONE) {
                  if (needed > 0 && playerEntries.filter(([__, x]) => x.role === PlayerRole.HUNTER).length < maxAllowedHunters) {
                    p.role = PlayerRole.HUNTER;
                    needed--;
                  } else {
                    p.role = PlayerRole.RUNNER;
                  }
                }
              });
            }
          }
        }

        // In STEALTH mode: register authoritative match countdown timer for round duration
        if (!isWaypointMode) {
          const durationSec = room.config.roundDurationSec || 2700;
          const durationMs = Math.max(10, durationSec) * 1000;
          const stealthTimer = setTimeout(async () => {
            const currentRoom = await store.getRoom(normalizedRoomId);
            if (!currentRoom || currentRoom.status === RoomStatus.ENDED) return;

            const survivingRunners = Array.from(currentRoom.players.values()).filter(
              p => p.role === PlayerRole.RUNNER && p.state === PlayerState.ACTIVE
            );

            currentRoom.status = RoomStatus.ENDED;
            await store.saveRoom(currentRoom);
            stopSnapshotTimer(normalizedRoomId);

            const isRunnerVictory = survivingRunners.length > 0;
            const winPayload = {
              roomId: normalizedRoomId,
              winnerRole: isRunnerVictory ? 'Runner' : 'Hunter',
              winnerName: isRunnerVictory ? (survivingRunners[0]?.displayName || 'Runners') : 'Hunters',
              winCondition: isRunnerVictory ? 'TIME_EXPIRED_SURVIVED' : 'ALL_RUNNERS_TAGGED',
              message: isRunnerVictory
                ? 'Time expired! Surviving runners outlasted the hunters.'
                : 'All runners eliminated before extraction! Hunters win.',
              status: RoomStatus.ENDED,
              completedAt: Date.now(),
            };

            io.to(`room:${normalizedRoomId}`).emit('game_ended', winPayload);
            io.to(`room:${normalizedRoomId}`).emit('stealth_game_over', winPayload);
            console.log(`[Stealth] Match duration expired in room ${normalizedRoomId}. Result: ${winPayload.winnerRole} Victory.`);
          }, durationMs);

          stealthTimer.unref();
          snapshotTimers.set(`match_${normalizedRoomId}`, stealthTimer);
        }

        const headStartSec = !isWaypointMode ? Math.max(0, Number(room.config.headStartSec || 0)) : 0;
        room.status = headStartSec <= 0 ? RoomStatus.ACTIVE : RoomStatus.HEAD_START;
        room.startedAt = Date.now();
        room.headStartEndsAt = headStartSec > 0 ? room.startedAt + headStartSec * 1000 : null;
        await store.saveRoom(room);

        if (headStartSec > 0) {
          const hsTimer = setTimeout(async () => {
            await store.withRoomLock(normalizedRoomId, async () => {
              const curr = await store.getRoom(normalizedRoomId);
              if (!curr || curr.status !== RoomStatus.HEAD_START) return;
              curr.status = RoomStatus.ACTIVE;
              curr.headStartEndsAt = null;
              await store.saveRoom(curr);
              io.to(`room:${normalizedRoomId}`).emit('head_start_ended', {
                roomId: normalizedRoomId,
                status: RoomStatus.ACTIVE,
                timestamp: Date.now(),
              });
              io.to(`room:${normalizedRoomId}`).emit('room_status_updated', {
                roomId: normalizedRoomId,
                status: RoomStatus.ACTIVE,
              });
            });
          }, headStartSec * 1000);
          hsTimer.unref();
          snapshotTimers.set(`headstart_${normalizedRoomId}`, hsTimer);
        }

        // Start runner ping snapshot scheduler for Hunters in stealth mode if ping is enabled
        if (!isWaypointMode && room.config.pingEnabled !== false) {
          ensureSnapshotTimer(normalizedRoomId, io, store, room.config.pingIntervalSec || 180);
        }

        const playersPayload = Object.fromEntries(room.players);

        io.to(`room:${normalizedRoomId}`).emit('game_started', {
          roomId: normalizedRoomId,
          status: room.status,
          startedAt: room.startedAt,
          config: room.config,
          players: playersPayload,
        });

        // Broadcast individual role updates for all players
        for (const [sId, p] of room.players.entries()) {
          io.to(`room:${normalizedRoomId}`).emit('player_role_updated', {
            roomId: normalizedRoomId,
            socketId: sId,
            userId: p.userId,
            displayName: p.displayName,
            role: p.role,
          });
        }

        // If WAYPOINT_DASH, dispatch unique initial target coordinates to each player
        if (isWaypointMode) {
          const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);
          const isFreeRoamRoom = !isRankedRoom && Boolean(room.config.isFreeRoam || room.config.is_free_roam || room.config.win_condition === 'FREE_ROAM');
          const isEndlessQueue = isFreeRoamRoom || isRankedRoom;
          if (room.config.win_condition === 'TIME_LIMIT' || room.config.winCondition === 'TIME_LIMIT') {
            scheduleWaypointTimeLimitCheck(normalizedRoomId);
          }
          for (const [sId, p] of room.players.entries()) {
            io.to(sId).emit('next_target', {
              roomId: normalizedRoomId,
              target: p.currentCheckpoint,
              queue: p.checkpointQueue,
              remaining: isEndlessQueue ? -1 : (p.checkpointQueue?.length || 0),
              total: isEndlessQueue ? 0 : (room.config.total_checkpoints ?? 5),
              isFreeRoam: isFreeRoamRoom,
              isRanked: isRankedRoom,
              completedCount: 0,
              alertMessage: isFreeRoamRoom
                ? "Free roam active. Explore at your pace."
                : (isRankedRoom ? "Target #1 locked. Click & confirm to advance." : "Points set. Start running."),
            });
          }
        }

        callback?.({ success: true, status: room.status, players: playersPayload });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    };

    socket.on('start_game', handleStartGame);
    socket.on('startGame', handleStartGame);

    /**
     * SUBMIT_PHOTO:
     * Authoritative Waypoint Dash (Photo Hunt) verification listener.
     * When a player snaps a photo at an active checkpoint:
     * 1. Pops that coordinate from their queue.
     * 2. Emits their next target coordinate.
     * 3. Triggers the win condition if their queue is empty.
     */
    socket.on('submit_photo', async (data: {
      roomId?: string;
      photo?: string;
      photoHash?: string;
      meanLuma?: number;
      stdLuma?: number;
      isInAppCapture?: boolean;
      stepDelta?: number;
      stepCounterActive?: boolean;
      coords?: { lat: number; lng: number };
    }, callback?: (res: any) => void) => {
      try {
        let normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        if (!normalizedRoomId) {
          for (const r of socket.rooms) {
            if (r.startsWith('room:')) {
              normalizedRoomId = r.replace('room:', '');
              break;
            }
          }
        }

        if (!normalizedRoomId) {
          callback?.({ success: false, error: 'Room not found', alertMessage: "Blurry. Try again." });
          return;
        }

        const roomIdLocked = normalizedRoomId;
        await store.withRoomLock(roomIdLocked, async () => {
        const room = await store.getRoom(roomIdLocked);
        if (!room) {
          callback?.({ success: false, error: 'Room expired or not found', alertMessage: "Blurry. Try again." });
          return;
        }

        if (room.status !== RoomStatus.ACTIVE) {
          callback?.({ success: false, error: 'Game is not active', alertMessage: "Blurry. Try again." });
          return;
        }

        const player = room.players.get(socket.id);
        if (!player) {
          callback?.({ success: false, error: 'Player not found in room', alertMessage: "Blurry. Try again." });
          return;
        }

        const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);

        // Anti-Cheat: Concurrency lock to prevent rapid-fire double submissions
        if (player.isSubmittingPhoto) {
          return;
        }
        player.isSubmittingPhoto = true;

        if (player.isGpsSpoofed || (isRankedRoom && player.rankedViolationReason)) {
          player.isSubmittingPhoto = false;
          console.warn(`[Anti-Cheat] Blocked photo submission from flagged player: ${player.displayName} (${player.rankedViolationReason || 'MOCK_GPS'})`);
          callback?.({
            success: false,
            error: 'GPS Spoofing or integrity violation detected',
            alertMessage: isRankedRoom && player.rankedViolationReason
              ? 'Ranked run flagged by Anti-Cheat.'
              : 'Mock location active. Real GPS required.',
          });
          return;
        }

        if (player.timeExpired) {
          player.isSubmittingPhoto = false;
          callback?.({
            success: false,
            error: 'Player time expired',
            alertMessage: "Time's up. Head back.",
          });
          return;
        }

        if (!player.checkpointQueue || player.checkpointQueue.length === 0) {
          player.isSubmittingPhoto = false;
          callback?.({ success: false, error: 'All checkpoints already completed', alertMessage: "Done. Go catch your breath." });
          return;
        }

        const candidateCheckpoint = player.checkpointQueue[0];

        if (typeof data?.stepDelta === 'number' && Number.isFinite(data.stepDelta) && data.stepDelta >= 0) {
          player.cumulativeStepDelta = Math.max(player.cumulativeStepDelta || 0, data.stepDelta);
        }
        if (data?.stepCounterActive) {
          player.hasStepTelemetry = true;
        }

        // Anti-Cheat: Authoritative distance verification to active checkpoint
        // In Ranked, require server-observed location_update track strictly.
        // In Casual, prefer server-observed track once GPS telemetry has started cleanly.
        const playerCoords = player.lastKnownCoords ?? (isRankedRoom ? null : data?.coords);
        if (isRankedRoom && !playerCoords) {
          player.isSubmittingPhoto = false;
          callback?.({
            success: false,
            error: 'Verified GPS stream required before capture',
            alertMessage: 'Awaiting verified GPS signal before Ranked capture.',
          });
          return;
        }
        if (playerCoords && candidateCheckpoint?.lat != null && candidateCheckpoint?.lng != null) {
          const dist = calculateHaversineDistanceMeters(
            playerCoords,
            { lat: candidateCheckpoint.lat, lng: candidateCheckpoint.lng }
          );
          // 25m trigger radius with 45m sidewalk GPS tolerance
          if (dist > 45.0) {
            console.warn(`[Anti-Cheat] Checkpoint spoofing rejected: Player ${player.displayName} is ${dist.toFixed(1)}m from checkpoint (max 45m)`);
            player.isSubmittingPhoto = false;
            callback?.({
              success: false,
              error: 'Too far from target location',
              alertMessage: "Too far. Advance to checkpoint (≤25m).",
            });
            return;
          }
        }

        if (isRankedRoom) {
          const nowMs = Date.now();
          const prevAt = player.lastCheckpointAt ?? room.startedAt ?? nowMs;
          const legElapsedSec = Math.max(1, (nowMs - prevAt) / 1000);
          const legSteps = Math.max(0, (player.cumulativeStepDelta || 0) - (player.lastCheckpointSteps || 0));
          const legCheck = evaluateLegAntiCheat({
            fromCoords: player.lastCheckpointCoords ?? player.startCoords,
            toCoords: { lat: candidateCheckpoint.lat, lng: candidateCheckpoint.lng },
            elapsedSec: legElapsedSec,
            speedLimitMps: room.config.speedLimitMps || 6.7,
            hasStepTelemetry: Boolean(player.hasStepTelemetry),
            legSteps,
          });
          if (!legCheck.ok) {
            player.rankedViolationReason = legCheck.reason || 'VEHICLE_PACE_DETECTED';
            player.isSubmittingPhoto = false;
            await store.saveRoom(room);
            socket.emit('anti_cheat_violation', {
              type: player.rankedViolationReason,
              message: 'Ranked integrity lock: Motorized speed or teleport jump detected.',
            });
            callback?.({
              success: false,
              error: 'Ranked leg integrity violation',
              alertMessage: 'Vehicle speed/teleport detected. Ranked run disqualified.',
            });
            return;
          }

          if (typeof data?.meanLuma === 'number' && data.meanLuma < 12 && (data.stdLuma ?? 0) < 5) {
            player.isSubmittingPhoto = false;
            callback?.({
              success: false,
              error: 'Camera obstructed',
              alertMessage: 'Camera lens covered or dark. Capture a clear landmark view.',
            });
            return;
          }

          if (data?.photoHash && player.completedPhotoHashes?.includes(data.photoHash)) {
            player.isSubmittingPhoto = false;
            callback?.({
              success: false,
              error: 'Duplicate photo hash',
              alertMessage: 'Duplicate photo detected. Take a fresh live photo here.',
            });
            return;
          }
        }

        // Pop that coordinate from their queue
        const completedCheckpoint = player.checkpointQueue.shift()!;
        player.isSubmittingPhoto = false;
        player.lastCheckpointCoords = { lat: completedCheckpoint.lat, lng: completedCheckpoint.lng };
        player.lastCheckpointAt = Date.now();
        player.lastCheckpointSteps = player.cumulativeStepDelta || 0;
        if (data?.photoHash) {
          if (!player.completedPhotoHashes) player.completedPhotoHashes = [];
          player.completedPhotoHashes.push(data.photoHash);
        }
        if (!player.completedCheckpoints) {
          player.completedCheckpoints = [];
        }
        player.completedCheckpoints.push(completedCheckpoint);

        const isFreeRoamRoom = !isRankedRoom && Boolean(
          room.config.isFreeRoam ||
          room.config.is_free_roam ||
          room.config.win_condition === 'FREE_ROAM' ||
          room.config.winCondition === 'FREE_ROAM'
        );

        // Award per-checkpoint time bonus when enabled (e.g. +30s)
        const timeBonusPerCheckpoint = (isFreeRoamRoom || isRankedRoom)
          ? 0
          : Math.max(0, Number(room.config.checkpointTimeBonusSec ?? room.config.checkpoint_time_bonus_sec ?? 0) || 0);
        if (timeBonusPerCheckpoint > 0) {
          player.bonusTimeSec = (player.bonusTimeSec || 0) + timeBonusPerCheckpoint;
        }

        // In Ranked Mode: generate ONLY the next single checkpoint after player confirms the current one
        if (isRankedRoom && player.checkpointQueue.length === 0) {
          const center = room.config.geofenceCenter || { lat: completedCheckpoint.lat, lng: completedCheckpoint.lng };
          const rankedProtocol = getDailyProtocol();
          const historyExclude = await getRecentWaypointCoords(room.hostId);
          const sessionExclude = [...player.completedCheckpoints, completedCheckpoint]
            .slice(-24)
            .map((cp) => ({ lat: cp.lat, lng: cp.lng }));
          const nextCp = await generateSingleRankedNextCheckpoint({
            center,
            radiusMeters: RANKED_RADIUS_METERS,
            startCoords: { lat: completedCheckpoint.lat, lng: completedCheckpoint.lng },
            excludeCoords: [...sessionExclude, ...historyExclude],
            nextOrder: player.completedCheckpoints.length + 1,
            protocolCode: rankedProtocol.code,
          });
          player.checkpointQueue.push(nextCp);
          await saveRecentWaypointCoords(room.hostId, [nextCp]);
        } else if (isFreeRoamRoom && player.checkpointQueue.length <= 2) {
          // In FREE_ROAM, auto-replenish fresh random checkpoints endlessly inside the chosen zone
          const center = room.config.geofenceCenter || { lat: completedCheckpoint.lat, lng: completedCheckpoint.lng };
          const radius = room.config.geofenceRadiusMeters && room.config.geofenceRadiusMeters > 0
            ? room.config.geofenceRadiusMeters
            : 500.0;
          const polygonPoints =
            room.config.zoneType === 'POLYGON' &&
            Array.isArray(room.config.polygonPoints) &&
            room.config.polygonPoints.length >= 3
              ? room.config.polygonPoints
              : undefined;
          const recentExclude = [...player.completedCheckpoints, ...player.checkpointQueue]
            .slice(-24)
            .map((cp) => ({ lat: cp.lat, lng: cp.lng }));
          const nextBatch = await generatePublicRoadCheckpoints(center, radius, 6, {
            polygonPoints,
            excludeCoords: recentExclude,
            startCoords: { lat: completedCheckpoint.lat, lng: completedCheckpoint.lng },
            isRanked: false,
          });
          const baseOrder = player.completedCheckpoints.length + player.checkpointQueue.length;
          nextBatch.forEach((cp, idx) => {
            player.checkpointQueue!.push({ ...cp, order: baseOrder + idx + 1 });
          });
        }

        const isUnlimitedProgressive = isFreeRoamRoom || isRankedRoom;

        // Update player's active target
        const nextTarget = player.checkpointQueue.length > 0 ? player.checkpointQueue[0] : null;
        player.currentCheckpoint = nextTarget;
        const isQueueEmpty = !isUnlimitedProgressive && player.checkpointQueue.length === 0;

        if (isQueueEmpty) {
          player.finishedAt = Date.now();
        }

        await store.saveRoom(room);

        if (timeBonusPerCheckpoint > 0 && (room.config.win_condition === 'TIME_LIMIT' || room.config.winCondition === 'TIME_LIMIT')) {
          scheduleWaypointTimeLimitCheck(normalizedRoomId);
        }

        const totalCheckpoints = isUnlimitedProgressive
          ? 0
          : (room.config.total_checkpoints ?? (player.completedCheckpoints.length + player.checkpointQueue.length));
        const remaining = isUnlimitedProgressive ? -1 : player.checkpointQueue.length;
        const rankedElapsedSec = Math.max(1, Math.round((Date.now() - (room.startedAt || Date.now())) / 1000));
        const rankedScore = isRankedRoom
          ? computeRankedRunPoints({
              checkpointsCompleted: player.completedCheckpoints.length,
              totalCheckpoints,
              elapsedSec: rankedElapsedSec,
              protocolCode: getDailyProtocol().code,
            })
          : undefined;
        const successMsg = isRankedRoom
          ? `Confirmed! ${rankedScore} PTS • Next checkpoint locked.`
          : (timeBonusPerCheckpoint > 0
              ? `+${timeBonusPerCheckpoint}s bonus! Next one.`
              : "Nice shot. Next one.");

        // Emit their next target to this player
        socket.emit('next_target', {
          roomId: normalizedRoomId,
          target: nextTarget,
          remaining,
          total: totalCheckpoints,
          isFreeRoam: isFreeRoamRoom,
          isRanked: isRankedRoom,
          rankedScore,
          timeBonusSec: timeBonusPerCheckpoint,
          completedCount: player.completedCheckpoints.length,
          alertMessage: isQueueEmpty ? "Done. Go catch your breath." : successMsg,
          isFinished: isQueueEmpty,
        });

        // Emit acceptance confirmation
        socket.emit('photo_accepted', {
          success: true,
          checkpointId: completedCheckpoint.id,
          completedOrder: completedCheckpoint.order,
          remaining,
          rankedScore,
          timeBonusSec: timeBonusPerCheckpoint,
          alertMessage: successMsg,
        });

        // Broadcast progress update to entire room so opponents see live standings
        io.to(`room:${normalizedRoomId}`).emit('player_progress_updated', {
          roomId: normalizedRoomId,
          userId: player.userId,
          socketId: socket.id,
          displayName: player.displayName,
          completedCount: player.completedCheckpoints.length,
          remaining,
          isFinished: isQueueEmpty,
        });

        console.log(`[WaypointDash] Player ${player.displayName} completed checkpoint ${completedCheckpoint.order}. Remaining: ${remaining} in room ${normalizedRoomId}`);

        // Trigger win condition if their queue is empty
        let rankedSummary: any = null;
        if (isQueueEmpty) {
          const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);
          const winCondition = room.config.win_condition || room.config.winCondition || 'FIRST_TO_FINISH';
          
          if (isRankedRoom || winCondition === 'FIRST_TO_FINISH') {
            if (isRankedRoom && !room.rankedRecorded) {
              const elapsedSec = Math.max(
                1,
                Math.round((Date.now() - (room.startedAt || Date.now())) / 1000)
              );
              const isCheated = Boolean(
                player.isGpsSpoofed ||
                player.rankedViolationReason ||
                (player.totalOverspeedCount || 0) >= 2 ||
                (player.consecutiveOverspeedCount || 0) >= 3
              );
              rankedSummary = await rankedService.recordRankedResult({
                userId: player.userId,
                displayName: player.displayName || 'Runner',
                countryCode: room.config.countryCode,
                checkpointsCompleted: player.completedCheckpoints.length,
                totalCheckpoints: totalCheckpoints,
                elapsedSec,
                isDisqualified: isCheated,
              });
              room.rankedRecorded = true;
            }

            room.status = RoomStatus.ENDED;
            await store.saveRoom(room);
            stopSnapshotTimer(normalizedRoomId);

            const winPayload = {
              roomId: normalizedRoomId,
              winnerId: player.userId,
              winnerName: player.displayName,
              winCondition: isRankedRoom ? 'RANKED_COMPLETE' : 'FIRST_TO_FINISH',
              isRanked: isRankedRoom,
              rankedSummary,
              message: isRankedRoom ? "WAYPOINT RANKED LOGGED." : "Done. Go catch your breath.",
              status: RoomStatus.ENDED,
              completedAt: Date.now(),
            };

            io.to(`room:${normalizedRoomId}`).emit('game_ended', winPayload);
            io.to(`room:${normalizedRoomId}`).emit('waypoint_game_over', winPayload);
            console.log(`[WaypointDash] Match won by ${player.displayName} (${isRankedRoom ? 'RANKED_COMPLETE' : 'FIRST_TO_FINISH'}) in room ${normalizedRoomId}!`);
          } else {
            // TIME_LIMIT: check if all active players finished
            const allFinished = Array.from(room.players.values()).every(
              p => (p.checkpointQueue?.length || 0) === 0
            );

            if (allFinished) {
              room.status = RoomStatus.ENDED;
              await store.saveRoom(room);
              stopSnapshotTimer(normalizedRoomId);

              const winPayload = {
                roomId: normalizedRoomId,
                winnerId: player.userId,
                winnerName: player.displayName,
                winCondition: 'TIME_LIMIT',
                message: "Time's up. Head back.",
                status: RoomStatus.ENDED,
                completedAt: Date.now(),
              };

              io.to(`room:${normalizedRoomId}`).emit('game_ended', winPayload);
              io.to(`room:${normalizedRoomId}`).emit('waypoint_game_over', winPayload);
            }
          }
        }

        callback?.({
          success: true,
          nextTarget,
          remaining,
          total: totalCheckpoints,
          completedCount: player.completedCheckpoints.length,
          isFreeRoam: isFreeRoamRoom,
          isRanked: isRankedRoom,
          rankedScore,
          timeBonusSec: timeBonusPerCheckpoint,
          isFinished: isQueueEmpty,
          rankedSummary,
          alertMessage: isQueueEmpty ? "Done. Go catch your breath." : successMsg,
        });
        });
      } catch (err: any) {
        console.error('[submit_photo] Error:', err);
        socket.emit('photo_rejected', {
          success: false,
          error: err.message,
          alertMessage: "Blurry. Try again.",
        });
        callback?.({
          success: false,
          error: err.message,
          alertMessage: "Blurry. Try again.",
        });
      }
    });

    /**
     * ADD_TEST_PLAYER:
     * Allows adding a simulated squad operative to the room (useful for testing 2+ player lobbies).
     */
    socket.on('add_test_player', async (data: { roomId: string; displayName?: string }, callback?: (res: any) => void) => {
      try {
        if (
          process.env.NODE_ENV === 'production' &&
          process.env.ALLOW_TEST_PLAYERS !== 'true' &&
          process.env.USE_REDIS_MOCK !== 'true'
        ) {
          callback?.({ success: false, error: 'Simulated operatives are disabled in production' });
          return;
        }
        const { roomId, displayName } = data;
        const normalizedRoomId = (roomId || '').trim().toUpperCase();
        const outcome = await store.withRoomLock(normalizedRoomId, async () => {
          const room = await store.getRoom(normalizedRoomId);
          if (!room) return { error: 'Room not found' };
          const caller = room.players.get(socket.id);
          if (!caller || caller.userId !== room.hostId) {
            return { error: 'Only the room host can add test operatives' };
          }
          if (room.status !== RoomStatus.LOBBY) {
            return { error: 'Cannot add simulated operatives after game start' };
          }

          const botId = `bot_${Date.now().toString().slice(-4)}`;
          const botNames = ['Viper_02', 'Shadow_03', 'Ghost_04', 'Phantom_05'];
          const chosenName = displayName || botNames[room.players.size % botNames.length];

          const testPlayer: Player = {
            socketId: `sim_${botId}`,
            userId: botId,
            displayName: chosenName,
            role: PlayerRole.RUNNER,
            state: PlayerState.ACTIVE,
            lastKnownCoords: room.config.geofenceCenter ? { ...room.config.geofenceCenter } : null,
            lastUpdatedAt: Date.now(),
          };

          room.players.set(testPlayer.socketId, testPlayer);
          await store.saveRoom(room);
          return { room, testPlayer, chosenName };
        });

        if ('error' in outcome && outcome.error) {
          callback?.({ success: false, error: outcome.error });
          return;
        }
        const { room, testPlayer, chosenName } = outcome as {
          room: RoomState;
          testPlayer: Player;
          chosenName: string;
        };

        io.to(`room:${normalizedRoomId}`).emit('player_joined', {
          roomId: normalizedRoomId,
          player: testPlayer,
          players: Object.fromEntries(room.players),
        });

        console.log(`[Lobby] Added simulated operative ${chosenName} to room ${normalizedRoomId}`);
        callback?.({ success: true, player: testPlayer, players: Object.fromEntries(room.players) });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * GET_ROOM:
     * Authoritative query for room state from Redis.
     */
    socket.on('get_room', async (roomId: string, callback?: (res: any) => void) => {
      try {
        const normalizedRoomId = (roomId || '').trim().toUpperCase();
        const room = await store.getRoom(normalizedRoomId);
        const ttl = await store.getRoomTTL(normalizedRoomId);

        if (!room) {
          callback?.({ success: false, error: 'Room not found or expired' });
          return;
        }

        callback?.({
          success: true,
          room: {
            ...room,
            players: Object.fromEntries(room.players),
          },
          ttlSecondsRemaining: ttl,
        });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * UPDATE_CONFIG:
     * Host-only: updates room config settings while in lobby.
     * Broadcasts config_updated to all players so they see new settings live.
     */
    socket.on('update_config', async (data: UpdateConfigDto, callback?: (res: any) => void) => {
      try {
        const { roomId, config } = data;
        const normalizedRoomId = (roomId || '').trim().toUpperCase();
        const room = await store.getRoom(normalizedRoomId);

        if (!room) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }

        // Only host may change config
        const player = room.players.get(socket.id);
        if (!player || player.userId !== room.hostId) {
          callback?.({ success: false, error: 'Only the host can update config' });
          return;
        }

        // Only allow config changes while in lobby
        if (room.status !== RoomStatus.LOBBY) {
          callback?.({ success: false, error: 'Cannot change settings after game has started' });
          return;
        }

        // Merge partial config update while preserving authoritative quota & tier bounds
        const maxAllowedDuration =
          (room.config.hostTier === 'COMMANDER' ? COMMANDER_MAX_DURATION_MIN : STANDARD_MAX_DURATION_MIN) * 60;
        const maxAllowedCheckpoints =
          room.config.hostTier === 'COMMANDER' ? COMMANDER_MAX_CHECKPOINTS : STANDARD_MAX_CHECKPOINTS;
        const mergedDuration = config.roundDurationSec ?? room.config.roundDurationSec;
        const mergedCp = config.total_checkpoints ?? config.totalCheckpoints ?? room.config.total_checkpoints;

        room.config = {
          ...room.config,
          ...config,
          roundDurationSec: room.config.hostTier === 'SOLO_FREE' ? mergedDuration : Math.min(mergedDuration, maxAllowedDuration),
          ...(mergedCp != null
            ? {
                total_checkpoints: Math.min(mergedCp, maxAllowedCheckpoints),
                totalCheckpoints: Math.min(mergedCp, maxAllowedCheckpoints),
              }
            : {}),
          maxPlayers: room.config.maxPlayers,
          hostTier: room.config.hostTier,
        };
        await store.saveRoom(room);

        // If pingEnabled changed to false, ensure no snapshot timer is queued
        if (room.config.pingEnabled === false) {
          stopSnapshotTimer(normalizedRoomId);
        }

        const configPayload = {
          roomId: normalizedRoomId,
          config: room.config,
        };

        // Broadcast updated config to everyone in the room
        io.to(`room:${normalizedRoomId}`).emit('config_updated', configPayload);
        io.to(normalizedRoomId).emit('config_updated', configPayload);

        console.log(`[Lobby] Config updated for room ${normalizedRoomId} by host ${player.displayName}`);
        callback?.({ success: true, config: room.config });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * LOCATION_UPDATE:
     * Receives GPS position updates.
     * 1. Server-side Haversine verification calculates speed.
     * 2. Flags payload as overspeed violation if speed > 6.7 m/s (~24 km/h).
     * 3. Implements asymmetric broadcasting:
     *    - Runners stream live coordinates ONLY to allied runners.
     *    - Hunters stream live coordinates ONLY to fellow hunters.
     *    - Runners' locations are buffered for hunters, emitting a runner_ping_snapshot
     *      only every 180 seconds.
     */
    socket.on('location_update', async (data: LocationUpdateDto, callback?: (res: any) => void) => {
      try {
        const { roomId, coords, speed, accuracy } = data;
        if (!roomId || !coords || !isValidLatLng(coords)) {
          callback?.({ success: false, error: 'roomId and valid coords (finite lat/lng) required' });
          return;
        }

        const normalizedRoomId = roomId.trim().toUpperCase();
        await store.withRoomLock(normalizedRoomId, async () => {
        const room = await store.getRoom(normalizedRoomId);
        if (!room) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }

        const player = room.players.get(socket.id);
        if (!player) {
          callback?.({ success: false, error: 'Player not found in room' });
          return;
        }

        const nowServerMs = Date.now();
        const updateTimestamp = player.lastUpdatedAt
          ? Math.max(nowServerMs, player.lastUpdatedAt + 1)
          : nowServerMs;
        const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);

        // ── 0. Anti-Cheat: Mock Location / GPS Spoofing Detection ──
        if (data.isMocked) {
          player.isGpsSpoofed = true;
          if (isRankedRoom) {
            player.rankedViolationReason = player.rankedViolationReason || 'MOCK_GPS_DETECTED';
          }
          socket.emit('anti_cheat_violation', {
            type: 'GPS_SPOOFING',
            message: 'GPS Spoofing detected. Disable mock locations to continue playing.',
          });
        } else if (!isRankedRoom && room.status === RoomStatus.LOBBY) {
          // Only allow clearing mock flag back to clean before match starts
          player.isGpsSpoofed = false;
        }
        player.disconnectedAt = null;

        if (typeof (data as any)?.stepDelta === 'number' && Number.isFinite((data as any).stepDelta)) {
          player.cumulativeStepDelta = Math.max(player.cumulativeStepDelta || 0, (data as any).stepDelta);
        }
        if ((data as any)?.stepCounterActive) {
          player.hasStepTelemetry = true;
        }

        // ── 1. Authoritative Server-side Haversine Speed Verification ──
        const speedVerification = verifyPlayerSpeed(
          player.lastKnownCoords,
          player.lastUpdatedAt,
          coords,
          updateTimestamp,
          room.config.speedLimitMps, // 6.7 m/s limit
          speed,
          accuracy
        );

        const instantOverspeed = speedVerification.isOverspeed;
        if (instantOverspeed) {
          player.consecutiveOverspeedCount = (player.consecutiveOverspeedCount || 0) + 1;
          player.totalOverspeedCount = (player.totalOverspeedCount || 0) + 1;
        } else {
          player.consecutiveOverspeedCount = 0;
        }
        if (isRankedRoom) {
          if (speedVerification.isTeleport) {
            player.rankedViolationReason = player.rankedViolationReason || 'GPS_TELEPORT_DETECTED';
          } else if ((player.totalOverspeedCount || 0) >= 2) {
            player.rankedViolationReason = player.rankedViolationReason || 'VEHICLE_OVERSPEED_DETECTED';
          }
          if (player.rankedViolationReason && (speedVerification.isTeleport || instantOverspeed)) {
            socket.emit('anti_cheat_violation', {
              type: player.rankedViolationReason,
              message: 'Ranked integrity lock: Vehicle speed or teleportation detected.',
            });
          }
        }
        // Debounce UI banner: require 2 consecutive updates OR teleport jump
        const isOverspeed = speedVerification.isTeleport || (player.consecutiveOverspeedCount || 0) >= 2;

        // Update player's authoritative position in state
        if (!player.startCoords) {
          player.startCoords = coords;
        }
        if (!player.lastCheckpointCoords) {
          player.lastCheckpointCoords = coords;
        }
        player.lastKnownCoords = coords;
        player.lastUpdatedAt = updateTimestamp;
        player.speed = speedVerification.calculatedSpeed;
        player.isOverspeed = isOverspeed;

        // Ensure the ping snapshot timer is active if the game is ongoing and ping is enabled
        if ((room.status === RoomStatus.ACTIVE || room.status === RoomStatus.HEAD_START) && room.config.pingEnabled !== false) {
          ensureSnapshotTimer(normalizedRoomId, io, store, room.config.pingIntervalSec || 180);
        }

        // ── 2. Authoritative Geofence Boundary Verification ──
        const GEOFENCE_CENTER = room?.config?.geofenceCenter || { lat: 18.6260, lng: 73.8122 };
        const GEOFENCE_RADIUS_METERS = room?.config?.geofenceRadiusMeters || 500.0;
        const distanceFromCenterMeters = calculateHaversineDistanceMeters(GEOFENCE_CENTER, coords);
        const isPolygonZone = room?.config?.zoneType === 'POLYGON' && Array.isArray(room?.config?.polygonPoints) && room.config.polygonPoints.length >= 3;
        
        let isBoundaryBreached = false;
        let activeLimitMeters = GEOFENCE_RADIUS_METERS;
        let isCustomPolygonPhase1 = false;

        if (isPolygonZone) {
          const isZoneShrinkEnabled = Boolean(room.config?.zoneShrinkEnabled);
          const totalDurationSec = room.config?.roundDurationSec || 900;
          const startedAt = room.startedAt || 0;
          const elapsedSec = startedAt > 0 ? Math.floor((Date.now() - startedAt) / 1000) : 0;
          const t1 = Math.round(totalDurationSec * 0.28);
          const shrinkDurationSec = Math.min(60, Math.max(30, Math.round(totalDurationSec * 0.05)));

          // Phase 1: custom polygon shape is the safe zone
          isCustomPolygonPhase1 = !isZoneShrinkEnabled || elapsedSec < (t1 + shrinkDurationSec);
          if (isCustomPolygonPhase1) {
            isBoundaryBreached = !isPointInPolygon(coords, room.config.polygonPoints!);
          } else {
            // Phase 2+: transitions to contracting circle centered at custom zone centroid
            const zone1Radius = GEOFENCE_RADIUS_METERS;
            const zone2Radius = Math.max(160.0, zone1Radius * 0.50);
            const zone3Radius = Math.max(90.0, zone2Radius * 0.50);
            const zone4Radius = 50.0;
            const t2 = Math.round(totalDurationSec * 0.55);
            const t3 = Math.round(totalDurationSec * 0.82);

            if (elapsedSec < t2) {
              activeLimitMeters = zone2Radius;
            } else if (elapsedSec < t2 + shrinkDurationSec) {
              const p = Math.max(0, Math.min(1, (elapsedSec - t2) / shrinkDurationSec));
              activeLimitMeters = zone2Radius + (zone3Radius - zone2Radius) * p;
            } else if (elapsedSec < t3) {
              activeLimitMeters = zone3Radius;
            } else if (elapsedSec < t3 + shrinkDurationSec) {
              const p = Math.max(0, Math.min(1, (elapsedSec - t3) / shrinkDurationSec));
              activeLimitMeters = zone3Radius + (zone4Radius - zone3Radius) * p;
            } else {
              activeLimitMeters = zone4Radius;
            }
            isBoundaryBreached = distanceFromCenterMeters > activeLimitMeters;
          }
        } else {
          // Regular circular zone
          if (room.config?.zoneShrinkEnabled) {
            const totalDurationSec = room.config?.roundDurationSec || 900;
            const startedAt = room.startedAt || 0;
            const elapsedSec = startedAt > 0 ? Math.floor((Date.now() - startedAt) / 1000) : 0;
            const t1 = Math.round(totalDurationSec * 0.28);
            const shrinkDurationSec = Math.min(60, Math.max(30, Math.round(totalDurationSec * 0.05)));
            const zone1Radius = GEOFENCE_RADIUS_METERS;
            const zone2Radius = Math.max(160.0, zone1Radius * 0.55);
            const zone3Radius = Math.max(90.0, zone2Radius * 0.50);
            const zone4Radius = 50.0;
            const t2 = Math.round(totalDurationSec * 0.55);
            const t3 = Math.round(totalDurationSec * 0.82);

            if (elapsedSec < t1) {
              activeLimitMeters = zone1Radius;
            } else if (elapsedSec < t1 + shrinkDurationSec) {
              const p = Math.max(0, Math.min(1, (elapsedSec - t1) / shrinkDurationSec));
              activeLimitMeters = zone1Radius + (zone2Radius - zone1Radius) * p;
            } else if (elapsedSec < t2) {
              activeLimitMeters = zone2Radius;
            } else if (elapsedSec < t2 + shrinkDurationSec) {
              const p = Math.max(0, Math.min(1, (elapsedSec - t2) / shrinkDurationSec));
              activeLimitMeters = zone2Radius + (zone3Radius - zone2Radius) * p;
            } else if (elapsedSec < t3) {
              activeLimitMeters = zone3Radius;
            } else if (elapsedSec < t3 + shrinkDurationSec) {
              const p = Math.max(0, Math.min(1, (elapsedSec - t3) / shrinkDurationSec));
              activeLimitMeters = zone3Radius + (zone4Radius - zone3Radius) * p;
            } else {
              activeLimitMeters = zone4Radius;
            }
          }
          isBoundaryBreached = distanceFromCenterMeters > activeLimitMeters;
        }

        const previousOutOfBounds = Boolean(player.isOutOfBounds);
        player.isOutOfBounds = isBoundaryBreached;
        player.distanceFromCenterMeters = distanceFromCenterMeters;
        await store.saveRoom(room);

        if (isBoundaryBreached) {
          console.warn(`[Geofence] Boundary Warning in ${normalizedRoomId}: Player ${player.displayName} (${player.role}) is ${isCustomPolygonPhase1 ? 'outside custom polygon zone' : `${distanceFromCenterMeters.toFixed(1)}m from center (Limit: ${activeLimitMeters.toFixed(0)}m)`}`);
          
          const boundaryPayload = {
            roomId: normalizedRoomId,
            socketId: socket.id,
            userId: player.userId,
            displayName: player.displayName,
            role: player.role,
            coords,
            distanceMeters: distanceFromCenterMeters,
            limitMeters: activeLimitMeters,
            timestamp: updateTimestamp,
            isCompromised: player.role === PlayerRole.RUNNER,
            message: player.role === PlayerRole.RUNNER
              ? (isCustomPolygonPhase1 
                  ? `⚠️ GEOFENCE BREACHED: You exited the custom sector polygon! Your LIVE location is now EXPOSED to Hunters!`
                  : `⚠️ GEOFENCE BREACHED: You are ${distanceFromCenterMeters.toFixed(0)}m from center (> ${activeLimitMeters.toFixed(0)}m limit). Your LIVE location is now EXPOSED to Hunters!`)
              : (isCustomPolygonPhase1
                  ? `⚠️ GEOFENCE BREACHED: You exited the custom sector polygon!`
                  : `⚠️ GEOFENCE BREACHED: You are ${distanceFromCenterMeters.toFixed(0)}m from center (> ${activeLimitMeters.toFixed(0)}m limit)!`),
          };

          // Emit directly to violating player
          socket.emit('boundary_warning', boundaryPayload);
          // Broadcast to room channels
          io.to(`room:${normalizedRoomId}`).emit('boundary_warning', boundaryPayload);
          io.to(normalizedRoomId).emit('boundary_warning', boundaryPayload);
        } else if (previousOutOfBounds) {
          // Player was previously out of bounds and has now returned to the safe zone!
          console.log(`[Geofence] Player ${player.displayName} (${player.role}) returned to safe zone in ${normalizedRoomId}`);
          
          const restoredPayload = {
            roomId: normalizedRoomId,
            socketId: socket.id,
            userId: player.userId,
            displayName: player.displayName,
            role: player.role,
            coords,
            distanceMeters: distanceFromCenterMeters,
            limitMeters: activeLimitMeters,
            timestamp: updateTimestamp,
            message: 'SAFE ZONE RESTORED: You have re-entered the play zone. Stealth cover re-engaged.',
          };

          socket.emit('boundary_restored', restoredPayload);
          io.to(`room:${normalizedRoomId}`).emit('boundary_restored', restoredPayload);
          io.to(normalizedRoomId).emit('boundary_restored', restoredPayload);

          // If the player is a Runner, notify all Hunters that the live signal has ceased
          if (player.role === PlayerRole.RUNNER) {
            for (const [targetSocketId, targetPlayer] of room.players.entries()) {
              if (targetPlayer.role === PlayerRole.HUNTER) {
                io.to(targetSocketId).emit('runner_out_of_bounds_cleared', {
                  roomId: normalizedRoomId,
                  userId: player.userId,
                  socketId: socket.id,
                  displayName: player.displayName,
                  timestamp: updateTimestamp,
                  message: `TARGET IN COVER: Runner ${player.displayName} re-entered the play zone. Live tracking terminated.`,
                });
              }
            }
          }
        }

        // ── 3. Location Payload with Overspeed & Boundary Flags ──
        const locationPayload = {
          socketId: socket.id,
          userId: player.userId,
          displayName: player.displayName,
          role: player.role,
          state: player.state,
          coords,
          reportedSpeed: speed ?? 0,
          calculatedSpeed: speedVerification.calculatedSpeed,
          distanceMeters: speedVerification.distanceMeters,
          timeDeltaSeconds: speedVerification.timeDeltaSeconds,
          isOverspeed,
          overspeedViolation: isOverspeed, // Flagged violation if > 6.7 m/s
          isBoundaryBreached,
          boundaryWarning: isBoundaryBreached,
          isOutOfBounds: isBoundaryBreached,
          isCompromised: player.role === PlayerRole.RUNNER && isBoundaryBreached,
          distanceFromCenterMeters,
          speedLimitMps: room.config.speedLimitMps,
          accuracy: accuracy ?? 0,
          timestamp: updateTimestamp,
        };

        if (isOverspeed) {
          console.warn(`[Anti-Cheat] Overspeed Violation in ${normalizedRoomId}: Player ${player.displayName} (${player.role}) moving at ${speedVerification.calculatedSpeed.toFixed(2)} m/s (Limit: ${room.config.speedLimitMps} m/s)`);
          socket.emit('overspeed_violation', {
            roomId: normalizedRoomId,
            calculatedSpeed: speedVerification.calculatedSpeed,
            limit: room.config.speedLimitMps,
            timestamp: updateTimestamp,
            message: `Overspeed violation: Speed ${speedVerification.calculatedSpeed.toFixed(2)} m/s exceeds speed limit of ${room.config.speedLimitMps} m/s`,
          });
        }

        // ── 4. Asymmetric Broadcast Logic ──
        if (player.role === PlayerRole.RUNNER) {
          // Runners stream continuous live GPS coordinates to ALLIED RUNNERS
          for (const [targetSocketId, targetPlayer] of room.players.entries()) {
            if (targetPlayer.role === PlayerRole.RUNNER && targetSocketId !== socket.id) {
              io.to(targetSocketId).emit('player_location', locationPayload);
            }
          }

          // ── OUT-OF-BOUNDS CONTINUOUS REVEAL RULE ──
          // If a runner is OUTSIDE the zone, broadcast their location continuously to HUNTERS!
          if (isBoundaryBreached) {
            const outOfBoundsPayload = {
              ...locationPayload,
              isCompromised: true,
              isOutOfBounds: true,
              boundaryWarning: true,
              alertNotice: `⚠️ TARGET COMPROMISED: Runner ${player.displayName} is outside the safe zone (${distanceFromCenterMeters.toFixed(0)}m). Live signal active!`,
            };

            for (const [targetSocketId, targetPlayer] of room.players.entries()) {
              if (targetPlayer.role === PlayerRole.HUNTER) {
                io.to(targetSocketId).emit('player_location', outOfBoundsPayload);
                if (!previousOutOfBounds) {
                  io.to(targetSocketId).emit('runner_out_of_bounds_alert', {
                    roomId: normalizedRoomId,
                    userId: player.userId,
                    socketId: socket.id,
                    displayName: player.displayName,
                    coords,
                    distanceMeters: distanceFromCenterMeters,
                    limitMeters: GEOFENCE_RADIUS_METERS,
                    timestamp: updateTimestamp,
                    message: `⚠️ ENEMY TARGET EXPOSED: Runner ${player.displayName} has breached the sector geofence! Continuous live GPS signal is active.`,
                  });
                }
              }
            }
          }
          // When INSIDE the zone, Hunters do NOT receive live runner positions (they only receive periodic 180s snapshots)
        } else if (player.role === PlayerRole.HUNTER) {
          // Hunters stream continuous live GPS coordinates to FELLOW HUNTERS ONLY
          for (const [targetSocketId, targetPlayer] of room.players.entries()) {
            if (targetPlayer.role === PlayerRole.HUNTER && targetSocketId !== socket.id) {
              io.to(targetSocketId).emit('player_location', locationPayload);
            }
          }
          // Runners do NOT receive live hunter positions (runners are visually blind to hunters)
        } else {
          // Spectators receive full tactical feed
          for (const [targetSocketId, targetPlayer] of room.players.entries()) {
            if (targetPlayer.role === PlayerRole.SPECTATOR && targetSocketId !== socket.id) {
              io.to(targetSocketId).emit('player_location', locationPayload);
            }
          }
        }

        callback?.({ 
          success: true, 
          isOverspeed, 
          calculatedSpeed: speedVerification.calculatedSpeed,
          overspeedViolation: isOverspeed
        });
        });
      } catch (err: any) {
        console.error('[location_update] Error:', err);
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * TRIGGER_PING_SNAPSHOT:
     * Hunter-only cooldown-protected trigger of runner_ping_snapshot.
     */
    socket.on('trigger_ping_snapshot', async (data: { roomId: string }, callback?: (res: any) => void) => {
      try {
        const normalizedRoomId = (data?.roomId || '').trim().toUpperCase();
        const room = await store.getRoom(normalizedRoomId);
        if (!room || (room.status !== RoomStatus.ACTIVE && room.status !== RoomStatus.HEAD_START)) {
          callback?.({ success: false, error: 'Active room not found' });
          return;
        }
        if (room.config.pingEnabled === false) {
          callback?.({ success: false, error: 'Ping is disabled in room settings' });
          return;
        }
        const caller = room.players.get(socket.id);
        if (!caller || caller.role !== PlayerRole.HUNTER) {
          callback?.({ success: false, error: 'Only Hunters can request radar ping snapshots' });
          return;
        }
        const minCooldownMs = Math.max(10_000, Math.floor((room.config.pingIntervalSec || 180) * 1000 * 0.8));
        if (room.lastPingSnapshotAt && Date.now() - room.lastPingSnapshotAt < minCooldownMs) {
          callback?.({ success: false, error: 'Ping cooldown active' });
          return;
        }
        await emitRunnerPingSnapshot(normalizedRoomId, io, store);
        callback?.({ success: true });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * PLAYER:TAGGED:
     * Runner confirms being physically tagged.
     * Enforces active match status, active Runner role, and proximity verification when GPS coords are available.
     */
    socket.on('player:tagged', async (data?: { roomId?: string }, callback?: (res: any) => void) => {
      try {
        let normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        if (!normalizedRoomId) {
          for (const r of socket.rooms) {
            if (r.startsWith('room:')) {
              normalizedRoomId = r.replace('room:', '');
              break;
            }
          }
        }

        if (!normalizedRoomId) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }

        const outcome = await store.withRoomLock(normalizedRoomId, async () => {
          const room = await store.getRoom(normalizedRoomId!);
          if (!room) {
            return { error: 'Room not found' };
          }
          if (room.status !== RoomStatus.ACTIVE) {
            return {
              error: room.status === RoomStatus.HEAD_START
                ? 'Head start grace period is still active'
                : 'Match is not active',
            };
          }

          const player = room.players.get(socket.id);
          if (!player) {
            return { error: 'Player not found in room' };
          }
          if (player.role !== PlayerRole.RUNNER || player.state !== PlayerState.ACTIVE) {
            return { error: 'Only active Runners can be tagged' };
          }

          // Proximity guard when Runner & at least one Hunter have recent GPS coordinates
          const now = Date.now();
          const runnerPos = player.lastKnownCoords;
          const runnerFresh = Boolean(runnerPos && player.lastUpdatedAt && now - player.lastUpdatedAt <= 300_000);
          if (runnerFresh && runnerPos) {
            const freshHunters = Array.from(room.players.values()).filter(
              (p) =>
                p.role === PlayerRole.HUNTER &&
                p.lastKnownCoords &&
                p.lastUpdatedAt &&
                now - p.lastUpdatedAt <= 300_000
            );
            if (freshHunters.length > 0) {
              const nearestHunterDist = Math.min(
                ...freshHunters.map((h) => calculateHaversineDistanceMeters(runnerPos, h.lastKnownCoords!))
              );
              if (nearestHunterDist > 75.0) {
                console.warn(`[Anti-Cheat] Rejected remote player:tagged (${nearestHunterDist.toFixed(1)}m from nearest hunter)`);
                return { error: `Too far from any Hunter to be tagged (${nearestHunterDist.toFixed(0)}m away)` };
              }
            }
          }

          player.state = PlayerState.TAGGED;
          player.role = PlayerRole.SPECTATOR;
          await store.saveRoom(room);

          console.log(`[Tag] Player ${player.displayName} (${player.userId}) tagged in room ${normalizedRoomId}`);

          io.to(`room:${normalizedRoomId}`).emit('player_tagged', {
            roomId: normalizedRoomId,
            socketId: socket.id,
            userId: player.userId,
            displayName: player.displayName,
            state: player.state,
            role: player.role,
          });

          if (room.config.mode !== 'WAYPOINT_DASH') {
            const remainingActiveRunners = Array.from(room.players.values()).filter(
              (p) => p.role === PlayerRole.RUNNER && p.state === PlayerState.ACTIVE
            );

            if (remainingActiveRunners.length === 0) {
              room.status = RoomStatus.ENDED;
              await store.saveRoom(room);
              stopSnapshotTimer(normalizedRoomId!);

              const winPayload = {
                roomId: normalizedRoomId,
                winnerRole: 'Hunter',
                winnerName: 'Hunters',
                winCondition: 'ALL_RUNNERS_TAGGED',
                message: 'All runners have been eliminated! Hunters win.',
                status: RoomStatus.ENDED,
                completedAt: Date.now(),
              };

              io.to(`room:${normalizedRoomId}`).emit('game_ended', winPayload);
              io.to(`room:${normalizedRoomId}`).emit('stealth_game_over', winPayload);
              console.log(`[Tag] All runners eliminated in room ${normalizedRoomId}. Hunters win!`);
            }
          }

          return { player };
        });

        if ('error' in outcome && outcome.error) {
          callback?.({ success: false, error: outcome.error });
          return;
        }
        const { player } = outcome as { player: Player };

        callback?.({
          success: true,
          message: 'Tag confirmed. Switched to Spectator mode.',
          player: {
            ...player,
            state: player.state,
            role: player.role,
          },
        });
      } catch (err: any) {
        console.error('[player:tagged] Error:', err);
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * SEND_RUNNER_CHAT / runner_chat_message:
     * Authoritative covert team comms for RUNNERS in active gameplay.
     * Transmits intelligence/messages exclusively to allied RUNNER & SPECTATOR sockets,
     * maintaining tactical stealth by shielding messages from Hunters.
     */
    const handleRunnerChatMessage = async (
      data: { roomId?: string; message: string; senderCallsign?: string },
      callback?: (res: any) => void
    ) => {
      try {
        const rawMessage = (data?.message || '').trim();
        if (!rawMessage) {
          callback?.({ success: false, error: 'Message cannot be empty' });
          return;
        }

        let normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        let room: RoomState | null = null;

        if (normalizedRoomId) {
          room = await store.getRoom(normalizedRoomId);
        } else {
          for (const r of socket.rooms) {
            if (r.startsWith('room:')) {
              normalizedRoomId = r.replace('room:', '');
              room = await store.getRoom(normalizedRoomId);
              break;
            }
          }
        }

        if (!room || !normalizedRoomId) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }

        const player = room.players.get(socket.id);
        const senderDisplayName = data.senderCallsign || player?.displayName || 'Allied Runner';
        const senderUserId = player?.userId || socket.id;

        const chatPayload = {
          id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          roomId: normalizedRoomId,
          senderId: senderUserId,
          socketId: socket.id,
          senderName: senderDisplayName,
          senderRole: player?.role || PlayerRole.RUNNER,
          message: rawMessage,
          timestamp: Date.now(),
        };

        console.log(`[RunnerChat] Room ${normalizedRoomId} | ${senderDisplayName}: ${rawMessage}`);

        // Asymmetric broadcast: Send exclusively to allied RUNNER and SPECTATOR sockets in room
        let delivered = 0;
        for (const [targetSocketId, targetPlayer] of room.players.entries()) {
          if (
            targetPlayer.role === PlayerRole.RUNNER ||
            targetPlayer.role === PlayerRole.SPECTATOR ||
            targetSocketId === socket.id
          ) {
            io.to(targetSocketId).emit('runner_chat_message', chatPayload);
            delivered++;
          }
        }

        callback?.({ success: true, message: chatPayload, deliveredCount: delivered });
      } catch (err: any) {
        console.error('[send_runner_chat] Error:', err);
        callback?.({ success: false, error: err.message });
      }
    };

    socket.on('send_runner_chat', handleRunnerChatMessage);
    socket.on('runner_chat_message', handleRunnerChatMessage);

    /**
     * REROLL_UNSAFE_WAYPOINT:
     * Safety relief valve: lets a runner swap their current active waypoint (1x per match)
     * if the spot appears inaccessible, fenced, or near unsafe traffic.
     */
    socket.on('reroll_unsafe_waypoint', async (data?: { roomId?: string }, callback?: (res: any) => void) => {
      try {
        const normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        if (!normalizedRoomId) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }
        const room = await store.getRoom(normalizedRoomId);
        if (!room || room.status !== RoomStatus.ACTIVE || room.config.mode !== 'WAYPOINT_DASH') {
          callback?.({ success: false, error: 'Active Waypoint Dash room not found' });
          return;
        }
        const player = room.players.get(socket.id);
        if (!player || !player.checkpointQueue || player.checkpointQueue.length === 0) {
          callback?.({ success: false, error: 'No active waypoint to replace' });
          return;
        }
        const used = player.safeRerollsUsed ?? 0;
        if (used >= 1) {
          callback?.({ success: false, error: 'Safety skip already used for this match' });
          return;
        }

        const isRankedRoom = Boolean(room.config.isRanked || room.config.is_ranked);
        const center = room.config.geofenceCenter || player.lastKnownCoords || { lat: 18.6260, lng: 73.8122 };
        const radius = isRankedRoom ? RANKED_RADIUS_METERS : (room.config.geofenceRadiusMeters || 500.0);
        const polygonPoints =
          !isRankedRoom &&
          room.config.zoneType === 'POLYGON' &&
          Array.isArray(room.config.polygonPoints) &&
          room.config.polygonPoints.length >= 3
            ? room.config.polygonPoints
            : undefined;
        const excluded = [
          ...(player.completedCheckpoints || []),
          ...(player.checkpointQueue || []),
        ].map((cp) => ({ lat: cp.lat, lng: cp.lng }));

        const fresh = await generatePublicRoadCheckpoints(center, radius, 1, {
          polygonPoints,
          excludeCoords: excluded,
          startCoords: player.lastKnownCoords || center,
          isRanked: isRankedRoom,
        });
        if (!fresh || fresh.length === 0) {
          callback?.({ success: false, error: 'Unable to find safe alternate spot' });
          return;
        }

        const currentOrder = player.checkpointQueue[0].order;
        const replacement = { ...fresh[0], order: currentOrder };
        player.checkpointQueue[0] = replacement;
        player.currentCheckpoint = replacement;
        player.safeRerollsUsed = used + 1;
        await store.saveRoom(room);

        const isEndless = isRankedRoom || Boolean(
          room.config.isFreeRoam ||
          room.config.is_free_roam ||
          room.config.win_condition === 'FREE_ROAM' ||
          room.config.winCondition === 'FREE_ROAM'
        );
        socket.emit('next_target', {
          roomId: normalizedRoomId,
          target: replacement,
          remaining: isEndless ? -1 : player.checkpointQueue.length,
          total: isEndless
            ? 0
            : (room.config.total_checkpoints ?? ((player.completedCheckpoints?.length || 0) + player.checkpointQueue.length)),
          isFreeRoam: !isRankedRoom && isEndless,
          isRanked: isRankedRoom,
          completedCount: player.completedCheckpoints?.length || 0,
          alertMessage: 'Safety reroll applied. Stay on sidewalks & public walkways.',
          isFinished: false,
        });
        callback?.({ success: true, target: replacement, rerollsLeft: Math.max(0, 1 - player.safeRerollsUsed) });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * FINISH_RANKED_EARLY:
     * Lets a Ranked runner lock in their earned checkpoints before the 12:00 timer hits 00:00.
     */
    socket.on('finish_ranked_early', async (data?: { roomId?: string }, callback?: (res: any) => void) => {
      try {
        const normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        if (!normalizedRoomId) {
          callback?.({ success: false, error: 'Room not found' });
          return;
        }
        const room = await store.getRoom(normalizedRoomId);
        if (!room || !(room.config.isRanked || room.config.is_ranked)) {
          callback?.({ success: false, error: 'Active Ranked room not found' });
          return;
        }
        const player = room.players.get(socket.id);
        if (!player) {
          callback?.({ success: false, error: 'Player not found in Ranked room' });
          return;
        }

        const elapsedSec = Math.max(1, Math.round((Date.now() - (room.startedAt || Date.now())) / 1000));
        let rankedSummary: any = null;
        if (!room.rankedRecorded) {
          const isCheated = Boolean(
            player.isGpsSpoofed ||
            player.rankedViolationReason ||
            (player.totalOverspeedCount || 0) >= 2 ||
            (player.consecutiveOverspeedCount || 0) >= 3
          );
          rankedSummary = await rankedService.recordRankedResult({
            userId: player.userId,
            displayName: player.displayName || 'Runner',
            countryCode: room.config.countryCode,
            checkpointsCompleted: player.completedCheckpoints?.length || 0,
            totalCheckpoints: room.config.total_checkpoints ?? RANKED_TOTAL_CHECKPOINTS,
            elapsedSec,
            isDisqualified: isCheated,
          });
          room.rankedRecorded = true;
        }

        room.status = RoomStatus.ENDED;
        await store.saveRoom(room);
        stopSnapshotTimer(normalizedRoomId);

        const winPayload = {
          roomId: normalizedRoomId,
          winnerId: player.userId,
          winnerName: player.displayName || 'Runner',
          winCondition: 'RANKED_EXTRACTED',
          isRanked: true,
          rankedSummary,
          message: 'Ranked run locked on leaderboards.',
          status: RoomStatus.ENDED,
          completedAt: Date.now(),
        };

        io.to(`room:${normalizedRoomId}`).emit('game_ended', winPayload);
        io.to(`room:${normalizedRoomId}`).emit('waypoint_game_over', winPayload);
        callback?.({ success: true, rankedSummary });
      } catch (err: any) {
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * LEAVE_ROOM:
     * Authoritatively exits the room. If the host leaves during LOBBY status,
     * the room is closed, snapshot timers stopped, and guests notified.
     */
    socket.on('leave_room', async (data?: { roomId?: string }, callback?: (res: any) => void) => {
      try {
        let normalizedRoomId = data?.roomId?.trim().toUpperCase() || socketToRoom.get(socket.id);
        if (!normalizedRoomId) {
          for (const r of socket.rooms) {
            if (r.startsWith('room:')) {
              normalizedRoomId = r.replace('room:', '');
              break;
            }
          }
        }

        if (!normalizedRoomId) {
          callback?.({ success: true, message: 'Not in a room' });
          return;
        }

        socketToRoom.delete(socket.id);
        socket.leave(`room:${normalizedRoomId}`);
        socket.leave(normalizedRoomId);

        const roomIdLocked = normalizedRoomId;
        await store.withRoomLock(roomIdLocked, async () => {
        const room = await store.getRoom(roomIdLocked);
        if (!room) {
          callback?.({ success: true, message: 'Room already removed' });
          return;
        }

        const player = room.players.get(socket.id);
        if (!player) {
          callback?.({ success: true, message: 'Player was not in room' });
          return;
        }

        const isHost = player.userId === room.hostId;
        if (isHost && room.status === RoomStatus.LOBBY) {
          stopSnapshotTimer(roomIdLocked);
          if (room.config.isRanked || room.config.is_ranked) {
            await rankedService.releaseRankedReservation(room.hostId, room.config.deviceKey);
          }
          await store.deleteRoom(roomIdLocked);
          console.log(`[Lobby] Host left. Room ${roomIdLocked} closed.`);
          io.to(`room:${roomIdLocked}`).emit('room_closed', {
            roomId: roomIdLocked,
            reason: 'Host closed the room',
          });
          io.to(roomIdLocked).emit('room_closed', {
            roomId: roomIdLocked,
            reason: 'Host closed the room',
          });
        } else {
          room.players.delete(socket.id);
          await store.saveRoom(room);
          console.log(`[Lobby] Player ${player.displayName} left room ${roomIdLocked}`);
          io.to(`room:${roomIdLocked}`).emit('player_left', {
            roomId: roomIdLocked,
            socketId: socket.id,
            userId: player.userId,
            displayName: player.displayName,
          });
          io.to(roomIdLocked).emit('player_left', {
            roomId: roomIdLocked,
            socketId: socket.id,
            userId: player.userId,
            displayName: player.displayName,
          });
        }

        callback?.({ success: true });
        });
      } catch (err: any) {
        console.error('[leave_room] Error:', err);
        callback?.({ success: false, error: err.message });
      }
    });

    /**
     * DISCONNECT:
     * Authoritatively cleans up socket from active rooms or marks disconnected with grace forfeit.
     */
    socket.on('disconnect', async () => {
      console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
      const roomId = socketToRoom.get(socket.id);
      if (!roomId) return;
      socketToRoom.delete(socket.id);

      try {
        await store.withRoomLock(roomId, async () => {
          const room = await store.getRoom(roomId);
          if (!room) return;

          const player = room.players.get(socket.id);
          if (!player) return;

          const isHost = player.userId === room.hostId;
          if (room.status === RoomStatus.LOBBY) {
            if (isHost) {
              stopSnapshotTimer(roomId);
              if (room.config.isRanked || room.config.is_ranked) {
                await rankedService.releaseRankedReservation(room.hostId, room.config.deviceKey);
              }
              await store.deleteRoom(roomId);
              console.log(`[Lobby] Host socket ${socket.id} disconnected. Closing room ${roomId}.`);
              io.to(`room:${roomId}`).emit('room_closed', {
                roomId,
                reason: 'Host disconnected from lobby',
              });
              io.to(roomId).emit('room_closed', {
                roomId,
                reason: 'Host disconnected from lobby',
              });
            } else {
              room.players.delete(socket.id);
              await store.saveRoom(room);
              console.log(`[Lobby] Player ${player.displayName} disconnected. Removed from room ${roomId}.`);
              io.to(`room:${roomId}`).emit('player_left', {
                roomId,
                socketId: socket.id,
                userId: player.userId,
                displayName: player.displayName,
              });
              io.to(roomId).emit('player_left', {
                roomId,
                socketId: socket.id,
                userId: player.userId,
                displayName: player.displayName,
              });
            }
          } else {
            // Mid-match: mark player DISCONNECTED with timestamp & start 120s grace forfeit for active Stealth Runners
            player.state = PlayerState.DISCONNECTED;
            player.disconnectedAt = Date.now();
            await store.saveRoom(room);
            io.to(`room:${roomId}`).emit('player_disconnected', {
              roomId,
              socketId: socket.id,
              userId: player.userId,
              displayName: player.displayName,
            });

            if (room.config.mode !== 'WAYPOINT_DASH' && player.role === PlayerRole.RUNNER) {
              const dcTimerKey = `disconnect_${roomId}_${player.userId.trim().toLowerCase()}`;
              if (snapshotTimers.has(dcTimerKey)) {
                clearTimeout(snapshotTimers.get(dcTimerKey));
              }
              const dcTimer = setTimeout(async () => {
                snapshotTimers.delete(dcTimerKey);
                await store.withRoomLock(roomId, async () => {
                  const curr = await store.getRoom(roomId);
                  if (!curr || curr.status === RoomStatus.ENDED) return;
                  const targetEntry = Array.from(curr.players.entries()).find(
                    ([_, p]) => p.userId === player.userId
                  );
                  if (!targetEntry) return;
                  const [tSock, tPlayer] = targetEntry;
                  if (tPlayer.state !== PlayerState.DISCONNECTED) return;

                  tPlayer.state = PlayerState.TAGGED;
                  tPlayer.role = PlayerRole.SPECTATOR;
                  await store.saveRoom(curr);

                  io.to(`room:${roomId}`).emit('player_tagged', {
                    roomId,
                    socketId: tSock,
                    userId: tPlayer.userId,
                    displayName: tPlayer.displayName,
                    state: tPlayer.state,
                    role: tPlayer.role,
                    reason: 'DISCONNECT_FORFEIT',
                  });

                  const survivingRunners = Array.from(curr.players.values()).filter(
                    (p) => p.role === PlayerRole.RUNNER && p.state === PlayerState.ACTIVE
                  );
                  if (survivingRunners.length === 0) {
                    curr.status = RoomStatus.ENDED;
                    await store.saveRoom(curr);
                    stopSnapshotTimer(roomId);
                    const winPayload = {
                      roomId,
                      winnerRole: 'Hunter',
                      winnerName: 'Hunters',
                      winCondition: 'ALL_RUNNERS_TAGGED',
                      message: 'All runners have been eliminated! Hunters win.',
                      status: RoomStatus.ENDED,
                      completedAt: Date.now(),
                    };
                    io.to(`room:${roomId}`).emit('game_ended', winPayload);
                    io.to(`room:${roomId}`).emit('stealth_game_over', winPayload);
                  }
                });
              }, 120_000);
              dcTimer.unref();
              snapshotTimers.set(dcTimerKey, dcTimer);
            }
          }
        });
      } catch (err: any) {
        console.error(`[disconnect] Error cleaning up socket ${socket.id}:`, err);
      }
    });
  });
}
