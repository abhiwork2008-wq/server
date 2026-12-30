import { getRedisClient } from './redis';
import type { RoomState } from '../types/game.types';

export interface MinimalRoomStoreReader {
  getRoom(roomId: string): Promise<RoomState | null>;
  saveRoom(room: RoomState): Promise<void>;
}

export const RANKED_DURATION_SEC = 1200; // 20-minute Waypoint Ranked run
export const RANKED_RADIUS_METERS = 1000; // 1km runnable tactical sector
export const RANKED_TOTAL_CHECKPOINTS = 0; // Unlimited 1-by-1 progressive targets inside 20:00 (no 15 cap)
export const RANKED_MIN_SPACING_METERS = 75;

export type RankedDivision = 'RECON' | 'TRACKER' | 'STRIKER' | 'APEX' | 'PHANTOM';

export interface DailyProtocolSpec {
  code: 'BLITZ_SURGE' | 'STRIDE_PROTOCOL' | 'APEX_TRIAL';
  title: string;
  tagline: string;
  bonusRule: string;
  durationSec: number;
  radiusMeters: number;
  totalCheckpoints: number;
}

export interface RankedDailyEntry {
  userId: string;
  displayName: string;
  countryCode: string;
  dayKey: string;
  checkpointsCompleted: number;
  totalCheckpoints: number;
  elapsedSec: number;
  score: number;
  streakDays: number;
  division: RankedDivision;
  protocolCode: DailyProtocolSpec['code'];
  submittedAt: number;
}

export interface RankedSeasonEntry {
  userId: string;
  displayName: string;
  countryCode: string;
  seasonCheckpoints: number;
  seasonPoints: number;
  bestRunCheckpoints: number;
  bestRunElapsedSec: number;
  runsPlayed: number;
  streakDays: number;
  bestStreak: number;
  division: RankedDivision;
  updatedAt: number;
}

export interface RankedPlayerProfile {
  userId: string;
  displayName: string;
  countryCode: string;
  lastStartedDayKey: string | null;
  lastCompletedDayKey: string | null;
  activeRoomId: string | null;
  streakDays: number;
  bestStreak: number;
  seasonPoints: number;
  seasonCheckpoints: number;
  bestRunCheckpoints: number;
  bestRunElapsedSec: number;
  runsPlayed: number;
  division: RankedDivision;
  todayEntry: RankedDailyEntry | null;
  regionLockedAt?: number | null;
  updatedAt: number;
}

export interface RankedLeaderboardRow {
  rank: number;
  userId: string;
  displayName: string;
  countryCode: string;
  checkpointsCompleted: number;
  totalCheckpoints: number;
  elapsedSec: number;
  score: number;
  streakDays: number;
  division: RankedDivision;
  isMe: boolean;
}

export interface RankedStatusPayload {
  dayKey: string;
  nextResetUtcMs: number;
  canPlayToday: boolean;
  hasPlayedToday: boolean;
  dailyEntryCost: number;
  dailyProtocol: DailyProtocolSpec;
  profile: {
    userId: string;
    displayName: string;
    countryCode: string;
    streakDays: number;
    bestStreak: number;
    seasonPoints: number;
    seasonCheckpoints: number;
    bestRunCheckpoints: number;
    bestRunElapsedSec: number;
    runsPlayed: number;
    division: RankedDivision;
    regionLocked: boolean;
  };
  todayResult: RankedDailyEntry | null;
  dailyNationalRank: number | null;
  dailyGlobalRank: number | null;
  dailyNationalTotal: number;
  dailyGlobalTotal: number;
  seasonNationalRank: number | null;
  seasonGlobalRank: number | null;
}

const KEY_PROFILE_PREFIX = 'ranked:profile:';
const KEY_DAILY_BOARD_PREFIX = 'ranked:daily:';
const KEY_SEASON_BOARD = 'ranked:season:global';

const PROTOCOLS: readonly Omit<DailyProtocolSpec, 'durationSec' | 'radiusMeters' | 'totalCheckpoints'>[] = [
  {
    code: 'BLITZ_SURGE',
    title: 'BLITZ SURGE',
    tagline: 'RAPID-FIRE MOMENTUM',
    bonusRule: '+40 BONUS PTS per fast split captured across the 1km sector in 20:00.',
  },
  {
    code: 'STRIDE_PROTOCOL',
    title: 'STRIDE PROTOCOL',
    tagline: 'DEEP SECTOR EXPANSION',
    bonusRule: '+50 BONUS PTS per waypoint from #6 onward secured inside 20:00.',
  },
  {
    code: 'APEX_TRIAL',
    title: 'APEX TRIAL',
    tagline: '2X STREAK & PRECISION',
    bonusRule: '2x Daily Streak Multiplier active — consecutive days propel your Season Division.',
  },
];

export function getUtcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function getPreviousUtcDayKey(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map((v) => parseInt(v, 10));
  const dt = new Date(Date.UTC(y, m - 1, d) - 86_400_000);
  return dt.toISOString().slice(0, 10);
}

export function getNextUtcMidnightMs(ts = Date.now()): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

export function normalizeCountryCode(raw?: string | null): string {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (cleaned.length === 2) return cleaned;
  return 'UN';
}

export function normalizeUserKey(rawUserId: string): string {
  return rawUserId.trim().toLowerCase().replace(/\s+/g, '_');
}

export function divisionForSeasonPoints(points: number): RankedDivision {
  if (points >= 22000) return 'PHANTOM';
  if (points >= 10000) return 'APEX';
  if (points >= 4500) return 'STRIKER';
  if (points >= 1500) return 'TRACKER';
  return 'RECON';
}

export function getDailyProtocol(dayKey = getUtcDayKey()): DailyProtocolSpec {
  const [y, m, d] = dayKey.split('-').map((v) => parseInt(v, 10));
  const epochDays = Math.floor(Date.UTC(y || 2026, (m || 1) - 1, d || 1) / 86_400_000);
  const spec = PROTOCOLS[Math.abs(epochDays) % PROTOCOLS.length];
  return {
    ...spec,
    durationSec: RANKED_DURATION_SEC,
    radiusMeters: RANKED_RADIUS_METERS,
    totalCheckpoints: RANKED_TOTAL_CHECKPOINTS,
  };
}

export function computeRankedRunPoints(params: {
  checkpointsCompleted: number;
  totalCheckpoints?: number;
  elapsedSec: number;
  protocolCode: DailyProtocolSpec['code'];
}): number {
  const cpCompleted = Math.max(0, Math.round(params.checkpointsCompleted));
  if (cpCompleted <= 0) return 0;

  const totalCp = params.totalCheckpoints && params.totalCheckpoints > 0 ? params.totalCheckpoints : 0;
  const elapsedSec = Math.max(1, Math.min(RANKED_DURATION_SEC, Math.round(params.elapsedSec)));

  let score = cpCompleted * 100;
  if (totalCp > 0 && cpCompleted === totalCp) {
    score += 150 + Math.max(0, RANKED_DURATION_SEC - elapsedSec);
  } else {
    const avgSecPerCp = elapsedSec / cpCompleted;
    if (avgSecPerCp <= 90) {
      score += cpCompleted * 20;
    }
    if (avgSecPerCp <= 60) {
      score += cpCompleted * 15;
    }
  }

  if (params.protocolCode === 'BLITZ_SURGE') {
    const fastPaceCount = Math.min(
      cpCompleted,
      Math.floor((cpCompleted * 60) / Math.max(30, elapsedSec / cpCompleted))
    );
    score += fastPaceCount * 40;
  } else if (params.protocolCode === 'STRIDE_PROTOCOL' && cpCompleted > 5) {
    score += (cpCompleted - 5) * 50;
  }

  return score;
}

function compareDailyEntries(a: RankedDailyEntry, b: RankedDailyEntry): number {
  if (b.checkpointsCompleted !== a.checkpointsCompleted) {
    return b.checkpointsCompleted - a.checkpointsCompleted;
  }
  if (a.elapsedSec !== b.elapsedSec) {
    return a.elapsedSec - b.elapsedSec;
  }
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  return a.submittedAt - b.submittedAt;
}

function compareSeasonEntries(a: RankedSeasonEntry, b: RankedSeasonEntry): number {
  if (b.seasonCheckpoints !== a.seasonCheckpoints) {
    return b.seasonCheckpoints - a.seasonCheckpoints;
  }
  if (b.seasonPoints !== a.seasonPoints) {
    return b.seasonPoints - a.seasonPoints;
  }
  if (a.bestRunElapsedSec !== b.bestRunElapsedSec) {
    return a.bestRunElapsedSec - b.bestRunElapsedSec;
  }
  return a.updatedAt - b.updatedAt;
}

export class RankedService {
  private memoryProfiles = new Map<string, RankedPlayerProfile>();
  private memoryDailyBoards = new Map<string, RankedDailyEntry[]>();
  private memorySeasonBoard: RankedSeasonEntry[] = [];
  private memoryDeviceLocks = new Set<string>();
  private memoryPendingLocks = new Set<string>();

  private async readRawProfile(userId: string): Promise<RankedPlayerProfile | null> {
    const key = `${KEY_PROFILE_PREFIX}${normalizeUserKey(userId)}`;
    let profile: RankedPlayerProfile | null = null;
    try {
      const raw = await getRedisClient().get(key);
      if (raw) {
        profile = JSON.parse(raw) as RankedPlayerProfile;
      }
    } catch {
      // Fallback to memory store
    }
    const mem = this.memoryProfiles.get(key);
    if (!profile) {
      return mem ?? null;
    }
    if (mem && mem.updatedAt > profile.updatedAt) {
      return mem;
    }
    return profile;
  }

  private async loadProfile(
    userId: string,
    defaults?: { displayName?: string; countryCode?: string; now?: number }
  ): Promise<RankedPlayerProfile> {
    const key = `${KEY_PROFILE_PREFIX}${normalizeUserKey(userId)}`;
    let profile = await this.readRawProfile(userId);

    const now = defaults?.now ?? Date.now();
    if (!profile) {
      const initialCountry = normalizeCountryCode(defaults?.countryCode);
      profile = {
        userId: normalizeUserKey(userId),
        displayName: defaults?.displayName?.trim() || 'Runner',
        countryCode: initialCountry,
        lastStartedDayKey: null,
        lastCompletedDayKey: null,
        activeRoomId: null,
        streakDays: 0,
        bestStreak: 0,
        seasonPoints: 0,
        seasonCheckpoints: 0,
        bestRunCheckpoints: 0,
        bestRunElapsedSec: RANKED_DURATION_SEC,
        runsPlayed: 0,
        division: 'RECON',
        todayEntry: null,
        regionLockedAt: initialCountry !== 'UN' ? now : null,
        updatedAt: now,
      };
      await this.saveProfile(profile);
      return profile;
    }

    let dirty = false;
    if (defaults?.displayName?.trim() && profile.displayName !== defaults.displayName.trim()) {
      profile.displayName = defaults.displayName.trim();
      dirty = true;
    }
    const normCountry = normalizeCountryCode(defaults?.countryCode);
    // Permanent region lock: once assigned a valid ISO country (!== 'UN'), NEVER allow changing afterward.
    if (profile.countryCode === 'UN' && normCountry !== 'UN') {
      profile.countryCode = normCountry;
      profile.regionLockedAt = profile.regionLockedAt ?? now;
      dirty = true;
    } else if (profile.countryCode !== 'UN' && !profile.regionLockedAt) {
      profile.regionLockedAt = now;
      dirty = true;
    }
    const today = getUtcDayKey(now);
    if (profile.todayEntry && profile.todayEntry.dayKey !== today) {
      profile.todayEntry = null;
      dirty = true;
    }
    if (profile.lastStartedDayKey && profile.lastStartedDayKey !== today && profile.activeRoomId) {
      profile.activeRoomId = null;
      dirty = true;
    }
    if (dirty) {
      await this.saveProfile(profile);
    } else {
      this.memoryProfiles.set(key, profile);
    }
    return profile;
  }

  private async saveProfile(profile: RankedPlayerProfile): Promise<void> {
    const key = `${KEY_PROFILE_PREFIX}${normalizeUserKey(profile.userId)}`;
    profile.updatedAt = Date.now();
    this.memoryProfiles.set(key, profile);
    try {
      await getRedisClient().set(key, JSON.stringify(profile));
    } catch {
      // Memory fallback already updated
    }
  }

  private async loadDailyBoard(dayKey: string): Promise<RankedDailyEntry[]> {
    const key = `${KEY_DAILY_BOARD_PREFIX}${dayKey}`;
    try {
      const raw = await getRedisClient().get(key);
      if (raw) {
        const parsed = JSON.parse(raw) as RankedDailyEntry[];
        if (Array.isArray(parsed)) {
          this.memoryDailyBoards.set(key, parsed);
          return parsed;
        }
      }
    } catch {
      // Memory fallback
    }
    return [...(this.memoryDailyBoards.get(key) ?? [])];
  }

  private async saveDailyBoard(dayKey: string, entries: RankedDailyEntry[]): Promise<void> {
    const key = `${KEY_DAILY_BOARD_PREFIX}${dayKey}`;
    entries.sort(compareDailyEntries);
    const trimmed = entries.slice(0, 500);
    this.memoryDailyBoards.set(key, trimmed);
    try {
      await getRedisClient().set(key, JSON.stringify(trimmed), 'EX', 60 * 60 * 24 * 14);
    } catch {
      // Memory fallback
    }
  }

  private async loadSeasonBoard(): Promise<RankedSeasonEntry[]> {
    try {
      const raw = await getRedisClient().get(KEY_SEASON_BOARD);
      if (raw) {
        const parsed = JSON.parse(raw) as RankedSeasonEntry[];
        if (Array.isArray(parsed)) {
          this.memorySeasonBoard = parsed;
          return parsed;
        }
      }
    } catch {
      // Memory fallback
    }
    return [...this.memorySeasonBoard];
  }

  private async saveSeasonBoard(entries: RankedSeasonEntry[]): Promise<void> {
    entries.sort(compareSeasonEntries);
    const trimmed = entries.slice(0, 500);
    this.memorySeasonBoard = trimmed;
    try {
      await getRedisClient().set(KEY_SEASON_BOARD, JSON.stringify(trimmed));
    } catch {
      // Memory fallback
    }
  }

  public async getLockedCountryCode(userId: string): Promise<string | null> {
    if (!userId || !userId.trim()) return null;
    const profile = await this.readRawProfile(userId);
    if (!profile) return null;
    const code = normalizeCountryCode(profile.countryCode);
    return code !== 'UN' ? code : null;
  }

  public async lockRegionOnce(
    userId: string,
    countryCode: string,
    displayName?: string
  ): Promise<{ countryCode: string; regionLocked: boolean }> {
    const profile = await this.loadProfile(userId, { displayName, countryCode });
    return {
      countryCode: profile.countryCode,
      regionLocked: profile.countryCode !== 'UN',
    };
  }

  private deviceLockKey(dayKey: string, deviceKey: string): string {
    const clean = deviceKey.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return `ranked:device:${dayKey}:${clean}`;
  }

  private pendingUserKey(dayKey: string, userId: string): string {
    return `ranked:pending:${dayKey}:u:${normalizeUserKey(userId)}`;
  }

  private pendingDeviceKey(dayKey: string, deviceKey: string): string {
    const clean = deviceKey.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return `ranked:pending:${dayKey}:d:${clean}`;
  }

  /**
   * Acquires a short-lived reservation during `create_room` to close the TOCTOU window
   * before `start_game` marks `lastStartedDayKey`.
   */
  public async reserveRankedStart(
    userId: string,
    deviceKey?: string,
    now = Date.now()
  ): Promise<{ reserved: boolean; reason?: string }> {
    const gate = await this.canStartRankedToday(userId, now, deviceKey);
    if (!gate.allowed) {
      return { reserved: false, reason: gate.reason };
    }

    const uKey = this.pendingUserKey(gate.dayKey, userId);
    if (this.memoryPendingLocks.has(uKey)) {
      return { reserved: false, reason: 'A Waypoint Ranked session is already initializing for this account.' };
    }

    let redisReserved = false;
    try {
      const ok = await getRedisClient().set(uKey, '1', 'EX', 120, 'NX');
      if (ok !== 'OK') {
        return { reserved: false, reason: 'A Waypoint Ranked session is already initializing for this account.' };
      }
      redisReserved = true;
    } catch {
      // Fallback to in-memory lock
    }

    const hasDev = Boolean(deviceKey && deviceKey.trim().length >= 6);
    const dKey = hasDev ? this.pendingDeviceKey(gate.dayKey, deviceKey!) : null;
    if (dKey) {
      if (this.memoryPendingLocks.has(dKey)) {
        if (redisReserved) {
          try { await getRedisClient().del(uKey); } catch {}
        }
        return { reserved: false, reason: 'A Waypoint Ranked session is already initializing on this device.' };
      }
      try {
        const okDev = await getRedisClient().set(dKey, normalizeUserKey(userId), 'EX', 120, 'NX');
        if (okDev !== 'OK') {
          if (redisReserved) {
            try { await getRedisClient().del(uKey); } catch {}
          }
          return { reserved: false, reason: 'A Waypoint Ranked session is already initializing on this device.' };
        }
      } catch {
        // Memory fallback
      }
      this.memoryPendingLocks.add(dKey);
    }

    this.memoryPendingLocks.add(uKey);
    return { reserved: true };
  }

  public async releaseRankedReservation(userId: string, deviceKey?: string, now = Date.now()): Promise<void> {
    const dayKey = getUtcDayKey(now);
    const uKey = this.pendingUserKey(dayKey, userId);
    this.memoryPendingLocks.delete(uKey);
    try { await getRedisClient().del(uKey); } catch {}

    if (deviceKey && deviceKey.trim().length >= 6) {
      const dKey = this.pendingDeviceKey(dayKey, deviceKey);
      this.memoryPendingLocks.delete(dKey);
      try { await getRedisClient().del(dKey); } catch {}
    }
  }

  /**
   * If the node process restarted mid-match and dropped the 20-min timer, lazily finalizes
   * any expired Ranked room stored in Redis so the runner's progress is never orphaned.
   */
  public async reconcileOrphanedRun(userId: string, store: MinimalRoomStoreReader, now = Date.now()): Promise<void> {
    if (!userId || !userId.trim()) return;
    const profile = await this.readRawProfile(userId);
    if (!profile?.activeRoomId) return;

    const room = await store.getRoom(profile.activeRoomId);
    if (!room) {
      profile.activeRoomId = null;
      await this.saveProfile(profile);
      return;
    }

    if (room.status === 'ENDED' || room.rankedRecorded) {
      profile.activeRoomId = null;
      await this.saveProfile(profile);
      return;
    }

    const startedAt = room.startedAt ?? room.createdAt;
    const maxEndMs = startedAt + (room.config.roundDurationSec || RANKED_DURATION_SEC) * 1000 + 15_000;
    if (now < maxEndMs) return;

    const normUid = normalizeUserKey(userId);
    const player = Array.from(room.players.values()).find((p) => normalizeUserKey(p.userId) === normUid);
    if (!player) return;

    const isCheated = Boolean(
      player.isGpsSpoofed ||
      player.rankedViolationReason ||
      (player.totalOverspeedCount || 0) >= 2 ||
      (player.consecutiveOverspeedCount || 0) >= 3
    );
    await this.recordRankedResult({
      userId: player.userId,
      displayName: player.displayName || profile.displayName || 'Runner',
      countryCode: room.config.countryCode || profile.countryCode,
      checkpointsCompleted: player.completedCheckpoints?.length || 0,
      totalCheckpoints: room.config.total_checkpoints ?? RANKED_TOTAL_CHECKPOINTS,
      elapsedSec: Math.min(RANKED_DURATION_SEC, Math.max(1, Math.round((maxEndMs - startedAt) / 1000))),
      isDisqualified: isCheated,
      now,
    });
    room.rankedRecorded = true;
    room.status = 'ENDED' as any;
    await store.saveRoom(room);
  }

  public async canStartRankedToday(
    userId: string,
    now = Date.now(),
    deviceKey?: string
  ): Promise<{ allowed: boolean; reason?: string; dayKey: string }> {
    const dayKey = getUtcDayKey(now);
    const profile = await this.loadProfile(userId, { now });
    if (profile.lastCompletedDayKey === dayKey || profile.lastStartedDayKey === dayKey) {
      return {
        allowed: false,
        dayKey,
        reason: 'Daily Waypoint Ranked entry already used today (1 free entry/day). Resets at 00:00 UTC.',
      };
    }

    if (deviceKey && deviceKey.trim().length >= 6) {
      const lockKey = this.deviceLockKey(dayKey, deviceKey);
      let deviceUsed = this.memoryDeviceLocks.has(lockKey);
      if (!deviceUsed) {
        try {
          const val = await getRedisClient().get(lockKey);
          if (val && val !== profile.userId) deviceUsed = true;
        } catch (_) {}
      }
      if (deviceUsed) {
        return {
          allowed: false,
          dayKey,
          reason: 'One free Waypoint Ranked entry per device per UTC day to keep leaderboards fair.',
        };
      }
    }

    return { allowed: true, dayKey };
  }

  public async markDailyAttemptStarted(
    userId: string,
    roomId: string,
    options?: { displayName?: string; countryCode?: string; now?: number; deviceKey?: string }
  ): Promise<void> {
    const now = options?.now ?? Date.now();
    const dayKey = getUtcDayKey(now);
    const profile = await this.loadProfile(userId, options);
    profile.lastStartedDayKey = dayKey;
    profile.activeRoomId = roomId;
    await this.saveProfile(profile);
    await this.releaseRankedReservation(userId, options?.deviceKey, now);

    if (options?.deviceKey && options.deviceKey.trim().length >= 6) {
      const lockKey = this.deviceLockKey(dayKey, options.deviceKey);
      this.memoryDeviceLocks.add(lockKey);
      try {
        await getRedisClient().set(lockKey, profile.userId, 'EX', 60 * 60 * 36);
      } catch (_) {}
    }
  }

  public async recordRankedResult(params: {
    userId: string;
    displayName: string;
    countryCode?: string;
    checkpointsCompleted: number;
    totalCheckpoints?: number;
    elapsedSec: number;
    isDisqualified?: boolean;
    now?: number;
  }): Promise<{
    accepted: boolean;
    alreadyRecorded?: boolean;
    reason?: string;
    entry?: RankedDailyEntry;
    dailyGlobalRank?: number | null;
    dailyNationalRank?: number | null;
    profile: RankedPlayerProfile;
  }> {
    const now = params.now ?? Date.now();
    const dayKey = getUtcDayKey(now);
    const normUid = normalizeUserKey(params.userId);
    const country = normalizeCountryCode(params.countryCode);
    const profile = await this.loadProfile(params.userId, {
      displayName: params.displayName,
      countryCode: country,
      now,
    });

    if (profile.lastCompletedDayKey === dayKey && profile.todayEntry) {
      const board = await this.loadDailyBoard(dayKey);
      const { globalRank, nationalRank } = this.findDailyRanks(board, normUid, profile.countryCode);
      return {
        accepted: false,
        alreadyRecorded: true,
        entry: profile.todayEntry,
        dailyGlobalRank: globalRank,
        dailyNationalRank: nationalRank,
        profile,
      };
    }

    if (params.isDisqualified) {
      profile.lastCompletedDayKey = dayKey;
      profile.lastStartedDayKey = dayKey;
      profile.activeRoomId = null;
      await this.saveProfile(profile);
      return {
        accepted: false,
        reason: 'Ranked run invalidated by Anti-Cheat (mock GPS or vehicle overspeed detected).',
        profile,
      };
    }

    const rawTotal = params.totalCheckpoints ?? RANKED_TOTAL_CHECKPOINTS;
    const totalCp = rawTotal > 0 ? Math.max(1, rawTotal) : 0;
    const cpCompleted = totalCp > 0
      ? Math.max(0, Math.min(totalCp, Math.round(params.checkpointsCompleted)))
      : Math.max(0, Math.min(250, Math.round(params.checkpointsCompleted)));
    const elapsedSec = Math.max(1, Math.min(RANKED_DURATION_SEC, Math.round(params.elapsedSec)));
    const protocol = getDailyProtocol(dayKey);

    // Update consecutive UTC day streak
    const prevDay = getPreviousUtcDayKey(dayKey);
    const nextStreak =
      profile.lastCompletedDayKey === prevDay
        ? profile.streakDays + 1
        : (profile.lastCompletedDayKey === dayKey ? Math.max(1, profile.streakDays) : 1);

    // Score formula: 100 pts per checkpoint + pace efficiency + Daily Protocol + Streak bonus
    let score = computeRankedRunPoints({
      checkpointsCompleted: cpCompleted,
      totalCheckpoints: totalCp,
      elapsedSec,
      protocolCode: protocol.code,
    });

    const streakMultiplier = protocol.code === 'APEX_TRIAL' ? 2 : 1;
    score += Math.min(7, nextStreak) * 35 * streakMultiplier;

    profile.streakDays = nextStreak;
    profile.bestStreak = Math.max(profile.bestStreak, nextStreak);
    profile.seasonCheckpoints += cpCompleted;
    profile.seasonPoints += score;
    profile.runsPlayed += 1;
    profile.lastCompletedDayKey = dayKey;
    profile.lastStartedDayKey = dayKey;
    profile.activeRoomId = null;
    if (
      cpCompleted > profile.bestRunCheckpoints ||
      (cpCompleted === profile.bestRunCheckpoints && elapsedSec < profile.bestRunElapsedSec)
    ) {
      profile.bestRunCheckpoints = cpCompleted;
      profile.bestRunElapsedSec = elapsedSec;
    }
    profile.division = divisionForSeasonPoints(profile.seasonPoints);

    const entry: RankedDailyEntry = {
      userId: normUid,
      displayName: profile.displayName,
      countryCode: profile.countryCode,
      dayKey,
      checkpointsCompleted: cpCompleted,
      totalCheckpoints: totalCp,
      elapsedSec,
      score,
      streakDays: profile.streakDays,
      division: profile.division,
      protocolCode: protocol.code,
      submittedAt: now,
    };
    profile.todayEntry = entry;
    await this.saveProfile(profile);

    // Save into daily board (upsert by userId)
    const dailyBoard = await this.loadDailyBoard(dayKey);
    const existingIdx = dailyBoard.findIndex((e) => e.userId === normUid);
    if (existingIdx >= 0) {
      dailyBoard[existingIdx] = entry;
    } else {
      dailyBoard.push(entry);
    }
    await this.saveDailyBoard(dayKey, dailyBoard);

    // Save into season board (upsert by userId)
    const seasonBoard = await this.loadSeasonBoard();
    const seasonRow: RankedSeasonEntry = {
      userId: normUid,
      displayName: profile.displayName,
      countryCode: profile.countryCode,
      seasonCheckpoints: profile.seasonCheckpoints,
      seasonPoints: profile.seasonPoints,
      bestRunCheckpoints: profile.bestRunCheckpoints,
      bestRunElapsedSec: profile.bestRunElapsedSec,
      runsPlayed: profile.runsPlayed,
      streakDays: profile.streakDays,
      bestStreak: profile.bestStreak,
      division: profile.division,
      updatedAt: now,
    };
    const sIdx = seasonBoard.findIndex((e) => e.userId === normUid);
    if (sIdx >= 0) {
      seasonBoard[sIdx] = seasonRow;
    } else {
      seasonBoard.push(seasonRow);
    }
    await this.saveSeasonBoard(seasonBoard);

    const { globalRank, nationalRank } = this.findDailyRanks(dailyBoard, normUid, profile.countryCode);

    return {
      accepted: true,
      entry,
      dailyGlobalRank: globalRank,
      dailyNationalRank: nationalRank,
      profile,
    };
  }

  private findDailyRanks(
    board: RankedDailyEntry[],
    normUid: string,
    countryCode: string
  ): { globalRank: number | null; nationalRank: number | null; nationalTotal: number } {
    const sorted = [...board].sort(compareDailyEntries);
    const gIdx = sorted.findIndex((e) => e.userId === normUid);
    const national = sorted.filter((e) => e.countryCode === countryCode);
    const nIdx = national.findIndex((e) => e.userId === normUid);
    return {
      globalRank: gIdx >= 0 ? gIdx + 1 : null,
      nationalRank: nIdx >= 0 ? nIdx + 1 : null,
      nationalTotal: national.length,
    };
  }

  public async getStatus(
    userId: string,
    options?: { displayName?: string; countryCode?: string; now?: number }
  ): Promise<RankedStatusPayload> {
    const now = options?.now ?? Date.now();
    const dayKey = getUtcDayKey(now);
    const profile = await this.loadProfile(userId, options);
    const protocol = getDailyProtocol(dayKey);
    const hasPlayedToday = profile.lastCompletedDayKey === dayKey || profile.lastStartedDayKey === dayKey;

    const normUid = normalizeUserKey(userId);
    const dailyBoard = await this.loadDailyBoard(dayKey);
    const { globalRank: dGlobalRank, nationalRank: dNatRank, nationalTotal: dNatTotal } = this.findDailyRanks(
      dailyBoard,
      normUid,
      profile.countryCode
    );

    const seasonBoard = [...(await this.loadSeasonBoard())].sort(compareSeasonEntries);
    const sGlobalIdx = seasonBoard.findIndex((e) => e.userId === normUid);
    const sNational = seasonBoard.filter((e) => e.countryCode === profile.countryCode);
    const sNatIdx = sNational.findIndex((e) => e.userId === normUid);

    return {
      dayKey,
      nextResetUtcMs: getNextUtcMidnightMs(now),
      canPlayToday: !hasPlayedToday,
      hasPlayedToday,
      dailyEntryCost: 0,
      dailyProtocol: protocol,
      profile: {
        userId: profile.userId,
        displayName: profile.displayName,
        countryCode: profile.countryCode,
        streakDays: profile.streakDays,
        bestStreak: profile.bestStreak,
        seasonPoints: profile.seasonPoints,
        seasonCheckpoints: profile.seasonCheckpoints,
        bestRunCheckpoints: profile.bestRunCheckpoints,
        bestRunElapsedSec: profile.bestRunElapsedSec,
        runsPlayed: profile.runsPlayed,
        division: profile.division,
        regionLocked: profile.countryCode !== 'UN',
      },
      todayResult: profile.todayEntry,
      dailyNationalRank: dNatRank,
      dailyGlobalRank: dGlobalRank,
      dailyNationalTotal: dNatTotal,
      dailyGlobalTotal: dailyBoard.length,
      seasonNationalRank: sNatIdx >= 0 ? sNatIdx + 1 : null,
      seasonGlobalRank: sGlobalIdx >= 0 ? sGlobalIdx + 1 : null,
    };
  }

  public async getLeaderboard(params: {
    scope: 'global' | 'national';
    period: 'daily' | 'season';
    countryCode?: string;
    userId?: string;
    dayKey?: string;
    limit?: number;
  }): Promise<{
    scope: 'global' | 'national';
    period: 'daily' | 'season';
    countryCode: string;
    dayKey: string;
    totalPlayers: number;
    entries: RankedLeaderboardRow[];
    myEntry: RankedLeaderboardRow | null;
  }> {
    const dayKey = params.dayKey || getUtcDayKey();
    const country = normalizeCountryCode(params.countryCode);
    const normUid = params.userId ? normalizeUserKey(params.userId) : '';
    const limit = Math.max(1, Math.min(100, params.limit ?? 50));

    if (params.period === 'season') {
      const rawBoard = await this.loadSeasonBoard();
      const filtered =
        params.scope === 'national' && country !== 'UN'
          ? rawBoard.filter((e) => e.countryCode === country)
          : rawBoard;
      filtered.sort(compareSeasonEntries);

      const mapped: RankedLeaderboardRow[] = filtered.map((e, idx) => ({
        rank: idx + 1,
        userId: e.userId,
        displayName: e.displayName,
        countryCode: e.countryCode,
        checkpointsCompleted: e.seasonCheckpoints,
        totalCheckpoints: 0,
        elapsedSec: e.bestRunElapsedSec,
        score: e.seasonPoints,
        streakDays: e.streakDays,
        division: e.division,
        isMe: normUid !== '' && e.userId === normUid,
      }));

      const myEntry = normUid ? mapped.find((r) => r.userId === normUid) ?? null : null;
      return {
        scope: params.scope,
        period: 'season',
        countryCode: country,
        dayKey,
        totalPlayers: mapped.length,
        entries: mapped.slice(0, limit),
        myEntry,
      };
    }

    const rawBoard = await this.loadDailyBoard(dayKey);
    const filtered =
      params.scope === 'national' && country !== 'UN'
        ? rawBoard.filter((e) => e.countryCode === country)
        : rawBoard;
    filtered.sort(compareDailyEntries);

    const mapped: RankedLeaderboardRow[] = filtered.map((e, idx) => ({
      rank: idx + 1,
      userId: e.userId,
      displayName: e.displayName,
      countryCode: e.countryCode,
      checkpointsCompleted: e.checkpointsCompleted,
      totalCheckpoints: e.totalCheckpoints,
      elapsedSec: e.elapsedSec,
      score: e.score,
      streakDays: e.streakDays,
      division: e.division,
      isMe: normUid !== '' && e.userId === normUid,
    }));

    const myEntry = normUid ? mapped.find((r) => r.userId === normUid) ?? null : null;
    return {
      scope: params.scope,
      period: 'daily',
      countryCode: country,
      dayKey,
      totalPlayers: mapped.length,
      entries: mapped.slice(0, limit),
      myEntry,
    };
  }
}

export const rankedService = new RankedService();
