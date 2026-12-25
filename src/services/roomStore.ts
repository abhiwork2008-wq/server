import { Redis as RedisInstance } from 'ioredis';
import { 
  RoomState, 
  SerializedRoomState, 
  Player, 
  RoomStatus,
  GameMode,
  WaypointWinCondition,
  CheckpointCoord,
  REDIS_ROOM_TTL_SECONDS 
} from '../types/game.types';
import { getRedisClient } from './redis';

export { GameMode, WaypointWinCondition, CheckpointCoord };

const ROOM_KEY_PREFIX = 'room:';

export function serializeRoomState(room: RoomState): string {
  const serialized: SerializedRoomState = {
    roomId: room.roomId,
    hostId: room.hostId,
    status: room.status,
    config: room.config,
    players: Object.fromEntries(room.players),
    createdAt: room.createdAt,
    startedAt: room.startedAt,
    headStartEndsAt: room.headStartEndsAt,
    lastPingSnapshotAt: room.lastPingSnapshotAt,
    rankedRecorded: room.rankedRecorded,
  };
  return JSON.stringify(serialized);
}

export function deserializeRoomState(jsonString: string): RoomState {
  const parsed = JSON.parse(jsonString) as SerializedRoomState;
  
  const playersMap = new Map<string, Player>(
    Object.entries(parsed.players || {})
  );

  return {
    roomId: parsed.roomId,
    hostId: parsed.hostId,
    status: parsed.status,
    config: parsed.config,
    players: playersMap,
    createdAt: parsed.createdAt,
    startedAt: parsed.startedAt,
    headStartEndsAt: parsed.headStartEndsAt,
    lastPingSnapshotAt: parsed.lastPingSnapshotAt,
    rankedRecorded: parsed.rankedRecorded,
  };
}

/**
 * Resilient Ephemeral Room Store:
 * Connects to Redis with strict 10-day TTL (864,000s).
 * Maintains an internal memory backup in case Redis is completely unreachable.
 */
export class RedisRoomStore {
  private redis: RedisInstance;
  private memoryBackup = new Map<string, { data: string; expiresAt: number }>();
  private roomLocks = new Map<string, Promise<unknown>>();
  private handleLocks = new Map<string, Promise<unknown>>();

  constructor(redisClient?: RedisInstance) {
    this.redis = redisClient ?? getRedisClient();
  }

  /**
   * Serializes read-modify-write operations per room to prevent concurrent clobbering.
   */
  public withRoomLock<T>(roomId: string, task: () => Promise<T>): Promise<T> {
    const key = (roomId || '').trim().toUpperCase();
    const prev = this.roomLocks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.roomLocks.set(key, tail);
    tail.then(() => {
      if (this.roomLocks.get(key) === tail) {
        this.roomLocks.delete(key);
      }
    });
    return run;
  }

  private withHandleLock<T>(handleKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.handleLocks.get(handleKey) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.handleLocks.set(handleKey, tail);
    tail.then(() => {
      if (this.handleLocks.get(handleKey) === tail) {
        this.handleLocks.delete(handleKey);
      }
    });
    return run;
  }

  private getRoomKey(roomId: string): string {
    return `${ROOM_KEY_PREFIX}${roomId.trim().toUpperCase()}`;
  }

  /**
   * Saves or updates a RoomState with strict 10-day TTL (864000 seconds).
   */
  async saveRoom(room: RoomState): Promise<void> {
    const key = this.getRoomKey(room.roomId);
    const serializedData = serializeRoomState(room);

    // Save in memory backup with 10-day TTL
    this.memoryBackup.set(key, {
      data: serializedData,
      expiresAt: Date.now() + REDIS_ROOM_TTL_SECONDS * 1000,
    });

    try {
      await this.redis.set(key, serializedData, 'EX', REDIS_ROOM_TTL_SECONDS);
    } catch (err: any) {
      console.warn(`[RoomStore] Notice: Redis set returned ${err.message}. Maintained in-memory.`);
    }
  }

  /**
   * Retrieves RoomState from Redis (or memory backup).
   */
  async getRoom(roomId: string): Promise<RoomState | null> {
    const key = this.getRoomKey(roomId);
    
    try {
      const data = await this.redis.get(key);
      if (data) {
        return deserializeRoomState(data);
      }
    } catch (err: any) {
      // Fall through to memory backup
    }

    // Check memory backup
    const backup = this.memoryBackup.get(key);
    if (backup && backup.expiresAt > Date.now()) {
      return deserializeRoomState(backup.data);
    } else if (backup) {
      this.memoryBackup.delete(key);
    }

    return null;
  }

  /**
   * Checks remaining TTL in seconds for a given room.
   */
  async getRoomTTL(roomId: string): Promise<number> {
    const key = this.getRoomKey(roomId);
    try {
      const ttl = await this.redis.ttl(key);
      if (ttl > 0) return ttl;
    } catch {
      // Ignore
    }

    const backup = this.memoryBackup.get(key);
    if (backup) {
      const remainingMs = backup.expiresAt - Date.now();
      return Math.max(0, Math.floor(remainingMs / 1000));
    }
    return -2;
  }

  /**
   * Checks if room exists in Redis or memory store.
   */
  async roomExists(roomId: string): Promise<boolean> {
    const key = this.getRoomKey(roomId);
    try {
      const count = await this.redis.exists(key);
      if (count === 1) return true;
    } catch {
      // Ignore
    }

    const backup = this.memoryBackup.get(key);
    return !!(backup && backup.expiresAt > Date.now());
  }

  /**
   * Deletes a room immediately.
   */
  async deleteRoom(roomId: string): Promise<void> {
    const key = this.getRoomKey(roomId);
    this.memoryBackup.delete(key);
    try {
      await this.redis.del(key);
    } catch {
      // Ignore
    }
  }

  async addPlayer(roomId: string, player: Player): Promise<RoomState | null> {
    const room = await this.getRoom(roomId);
    if (!room) return null;

    room.players.set(player.socketId, player);
    await this.saveRoom(room);
    return room;
  }

  async removePlayer(roomId: string, socketId: string): Promise<RoomState | null> {
    const room = await this.getRoom(roomId);
    if (!room) return null;

    room.players.delete(socketId);
    await this.saveRoom(room);
    return room;
  }

  async updateRoomStatus(roomId: string, status: RoomStatus): Promise<RoomState | null> {
    const room = await this.getRoom(roomId);
    if (!room) return null;

    room.status = status;
    if (status === RoomStatus.ACTIVE && !room.startedAt) {
      room.startedAt = Date.now();
    }
    await this.saveRoom(room);
    return room;
  }

  /**
   * Updates game mode and host parameters for WAYPOINT_DASH or STEALTH.
   */
  async updateGameMode(
    roomId: string,
    mode: GameMode | 'STEALTH' | 'WAYPOINT_DASH',
    totalCheckpoints: number = 5,
    winCondition: WaypointWinCondition = 'FIRST_TO_FINISH'
  ): Promise<RoomState | null> {
    const room = await this.getRoom(roomId);
    if (!room) return null;

    room.config.mode = mode;
    room.config.gameMode = mode;
    room.config.total_checkpoints = totalCheckpoints;
    room.config.totalCheckpoints = totalCheckpoints;
    room.config.win_condition = winCondition;
    room.config.winCondition = winCondition;

    await this.saveRoom(room);
    return room;
  }

  // ── USER HANDLE REGISTRY ──
  private getHandleKey(handle: string): string {
    const clean = handle.trim().toLowerCase().replace(/^@/, '');
    return `user:handle:@${clean}`;
  }

  /**
   * Returns stored handle metadata from Redis or memory backup.
   */
  public async getHandleRecord(handle: string): Promise<Record<string, any> | null> {
    const key = this.getHandleKey(handle);
    try {
      const existing = await this.redis.get(key);
      if (existing) {
        return JSON.parse(existing) as Record<string, any>;
      }
    } catch {
      // Fallback to memory backup
    }
    const backup = this.memoryBackup.get(key);
    if (backup) {
      try {
        return JSON.parse(backup.data) as Record<string, any>;
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Checks if a unique user ID handle is available.
   * If deviceId is provided, returns true if the handle is already registered to that same device.
   */
  async checkHandleAvailable(handle: string, deviceId?: string): Promise<boolean> {
    const parsed = await this.getHandleRecord(handle);
    if (!parsed) return true;
    if (deviceId && parsed.deviceId === deviceId) {
      return true; // Already owned by this device
    }
    return false;
  }

  /**
   * Returns the permanently locked region for an account handle if already set.
   */
  async getAccountRegion(handle: string): Promise<{ countryCode: string; regionLocked: boolean } | null> {
    const parsed = await this.getHandleRecord(handle);
    const code = typeof parsed?.countryCode === 'string' ? parsed.countryCode.trim().toUpperCase() : '';
    if (code.length === 2 && /^[A-Z]{2}$/.test(code) && code !== 'UN') {
      return { countryCode: code, regionLocked: true };
    }
    return null;
  }

  /**
   * Verifies handle ownership for claimed `@handle` accounts.
   * Unclaimed handles (and test IDs without `@` handle registration) remain permitted.
   */
  public async verifyHandleOwnership(
    userId: string,
    deviceId?: string | null,
    googleUid?: string | null
  ): Promise<{ authorized: boolean; reason?: string }> {
    const raw = (userId || '').trim();
    if (!raw.startsWith('@')) {
      return { authorized: true };
    }
    const existing = await this.getHandleRecord(raw);
    if (!existing) {
      return { authorized: true };
    }
    const cleanDev = typeof deviceId === 'string' ? deviceId.trim() : '';
    const cleanGid = typeof googleUid === 'string' ? googleUid.trim() : '';
    if (cleanDev && existing.deviceId && existing.deviceId === cleanDev) {
      return { authorized: true };
    }
    if (cleanGid && existing.googleUid && existing.googleUid === cleanGid) {
      return { authorized: true };
    }
    return {
      authorized: false,
      reason: `Handle ${raw} is registered to another device/account.`,
    };
  }

  /**
   * Claims a unique user ID handle permanently and binds it to deviceId (and optional googleUid).
   * Once a 2-letter countryCode is fixed on the account, subsequent calls never mutate it.
   */
  async claimHandle(
    handle: string,
    deviceId: string,
    callsign: string,
    countryCode?: string | null,
    googleUid?: string | null
  ): Promise<{ success: boolean; error?: string; countryCode?: string | null; regionLocked?: boolean }> {
    const cleanHandle = handle.trim().toLowerCase().replace(/^@/, '');
    const normalized = `@${cleanHandle}`;
    const key = this.getHandleKey(normalized);

    return this.withHandleLock(key, async () => {
      const existing = await this.getHandleRecord(normalized);
      const cleanGid = typeof googleUid === 'string' ? googleUid.trim() : '';
      const deviceMatches = Boolean(deviceId && existing?.deviceId === deviceId);
      const googleMatches = Boolean(cleanGid && existing?.googleUid && existing.googleUid === cleanGid);

      if (existing && !deviceMatches && !googleMatches) {
        return {
          success: false,
          error: `Handle ${normalized} is already taken by another operative.`,
        };
      }

      const existingCountry =
        typeof existing?.countryCode === 'string' && /^[A-Z]{2}$/.test(existing.countryCode) && existing.countryCode !== 'UN'
          ? existing.countryCode
          : null;
      const candidateCountry =
        typeof countryCode === 'string' && /^[A-Z]{2}$/.test(countryCode.trim().toUpperCase()) && countryCode.trim().toUpperCase() !== 'UN'
          ? countryCode.trim().toUpperCase()
          : null;

      // Permanent write-once region lock
      const lockedCountry = existingCountry ?? candidateCountry;
      const now = Date.now();

      const payload = JSON.stringify({
        handle: normalized,
        deviceId: existing?.deviceId || deviceId,
        googleUid: cleanGid || existing?.googleUid || null,
        callsign: callsign.trim(),
        countryCode: lockedCountry,
        regionLocked: Boolean(lockedCountry),
        regionLockedAt: existing?.regionLockedAt ?? (lockedCountry ? now : null),
        claimedAt: existing?.claimedAt ?? now,
      });

      this.memoryBackup.set(key, {
        data: payload,
        expiresAt: Date.now() + 365 * 24 * 3600 * 1000, // 1 year
      });

      try {
        await this.redis.set(key, payload);
      } catch (err: any) {
        console.warn(`[RoomStore] Notice: Redis set returned ${err.message}. Maintained in-memory.`);
      }

      return {
        success: true,
        countryCode: lockedCountry,
        regionLocked: Boolean(lockedCountry),
      };
    });
  }
}

export const roomStore = new RedisRoomStore();
