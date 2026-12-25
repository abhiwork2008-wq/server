import crypto from 'crypto';
import { getRedisClient } from './redis';

export const PLAY_PACKAGE_NAME = process.env.PLAY_PACKAGE_NAME || 'com.tapapo.game';
export const STARTER_HOST_CREDITS = 3;
export const ADS_REQUIRED_PER_FREE_TOKEN = 3;
export const MAX_REWARDED_TOKENS_PER_DAY = 1;
export const MAX_REWARDED_HOST_CREDITS_PER_DAY = ADS_REQUIRED_PER_FREE_TOKEN;
export const STANDARD_MAX_PLAYERS = 20;
export const COMMANDER_MAX_PLAYERS = 50;
export const SOLO_MAX_PLAYERS = 1;
export const STANDARD_MAX_DURATION_MIN = 60;
export const COMMANDER_MAX_DURATION_MIN = 180;
export const STANDARD_MAX_CHECKPOINTS = 10;
export const COMMANDER_MAX_CHECKPOINTS = 20;

export type CommanderPlan = 'monthly' | 'yearly';

export interface ProductCatalogItem {
  sku: string;
  kind: 'consumable' | 'subscription';
  credits?: number;
  durationDays?: number;
  plan?: CommanderPlan;
  grantsAdFree: boolean;
}

export const PRODUCT_CATALOG: Readonly<Record<string, ProductCatalogItem>> = Object.freeze({
  topa_host_match_pass: {
    sku: 'topa_host_match_pass',
    kind: 'consumable',
    credits: 1,
    grantsAdFree: true,
  },
  topa_host_pack_5: {
    sku: 'topa_host_pack_5',
    kind: 'consumable',
    credits: 5,
    grantsAdFree: true,
  },
  topa_host_pack_20: {
    sku: 'topa_host_pack_20',
    kind: 'consumable',
    credits: 20,
    grantsAdFree: true,
  },
  topa_commander_monthly: {
    sku: 'topa_commander_monthly',
    kind: 'subscription',
    durationDays: 31,
    plan: 'monthly',
    grantsAdFree: true,
  },
  topa_commander_yearly: {
    sku: 'topa_commander_yearly',
    kind: 'subscription',
    durationDays: 366,
    plan: 'yearly',
    grantsAdFree: true,
  },
});

export interface StoredEntitlementRecord {
  userId: string;
  hostCredits: number;
  starterGranted: boolean;
  starterGrantedAt: number;
  commanderPlan: CommanderPlan | null;
  commanderExpiresAt: number | null;
  adFreeUnlocked: boolean;
  proShareUnlockedUntil: number | null;
  rewardedAdsDayKey: string;
  rewardedAdsToday: number;
  lastRewardedAdAt: number;
  processedPurchaseTokens: string[];
  totalHostedRooms: number;
  updatedAt: number;
}

export interface PublicEntitlementSummary {
  userId: string;
  hostCredits: number;
  isCommander: boolean;
  commanderPlan: CommanderPlan | null;
  commanderExpiresAt: number | null;
  adFreeUnlocked: boolean;
  proShareCardsUnlocked: boolean;
  rewardedAdsToday: number;
  adsRequiredPerToken: number;
  maxRewardedTokensPerDay: number;
  rewardedTokenClaimedToday: boolean;
  maxRewardedAdsPerDay: number;
  rewardedAdCreditsRemainingToday: number;
  maxPlayersLimit: number;
  maxDurationMinutes: number;
  maxCheckpoints: number;
}

export interface RoomHostAuthorizationResult {
  allowed: boolean;
  code?: string;
  error?: string;
  hostTier: 'SOLO_FREE' | 'CREDIT' | 'COMMANDER';
  maxPlayers: number;
  creditConsumed: boolean;
  entitlements: PublicEntitlementSummary;
}

interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
}

const BILLING_KEY_PREFIX = 'billing:entitlement:';

function getUtcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function normalizeUserKey(rawUserId: string): string {
  return rawUserId.trim().toLowerCase().replace(/\s+/g, '_');
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex').slice(0, 32);
}

export class BillingService {
  private memoryLedger = new Map<string, StoredEntitlementRecord>();
  private memoryDeviceStarters = new Map<string, string>();
  private memoryDeviceAdDays = new Map<string, { userId: string; count: number }>();
  private usedTokensGlobal = new Map<string, string>();
  private cachedAccessToken: { token: string; expiresAt: number } | null = null;

  private getKey(userId: string): string {
    return `${BILLING_KEY_PREFIX}${normalizeUserKey(userId)}`;
  }

  private normalizeDeviceHash(deviceKey?: string): string | null {
    const clean = (deviceKey || '').trim().toLowerCase();
    if (clean.length < 6) return null;
    return hashToken(clean);
  }

  private createFreshRecord(userId: string, initialCredits = STARTER_HOST_CREDITS): StoredEntitlementRecord {
    const now = Date.now();
    return {
      userId: normalizeUserKey(userId),
      hostCredits: initialCredits,
      starterGranted: initialCredits > 0,
      starterGrantedAt: initialCredits > 0 ? now : 0,
      commanderPlan: null,
      commanderExpiresAt: null,
      adFreeUnlocked: false,
      proShareUnlockedUntil: null,
      rewardedAdsDayKey: getUtcDayKey(now),
      rewardedAdsToday: 0,
      lastRewardedAdAt: 0,
      processedPurchaseTokens: [],
      totalHostedRooms: 0,
      updatedAt: now,
    };
  }

  private normalizeDailyCounters(record: StoredEntitlementRecord, now = Date.now()): boolean {
    const today = getUtcDayKey(now);
    let dirty = false;
    if (record.rewardedAdsDayKey !== today) {
      record.rewardedAdsDayKey = today;
      record.rewardedAdsToday = 0;
      dirty = true;
    }
    if (record.commanderExpiresAt !== null && record.commanderExpiresAt <= now) {
      record.commanderExpiresAt = null;
      record.commanderPlan = null;
      dirty = true;
    }
    if (record.proShareUnlockedUntil !== null && record.proShareUnlockedUntil <= now) {
      record.proShareUnlockedUntil = null;
      dirty = true;
    }
    return dirty;
  }

  public toPublicSummary(record: StoredEntitlementRecord, now = Date.now()): PublicEntitlementSummary {
    const isCommander = record.commanderExpiresAt !== null && record.commanderExpiresAt > now;
    const proShareUnlocked =
      isCommander ||
      record.adFreeUnlocked ||
      (record.proShareUnlockedUntil !== null && record.proShareUnlockedUntil > now);

    return {
      userId: record.userId,
      hostCredits: Math.max(0, record.hostCredits),
      isCommander,
      commanderPlan: isCommander ? record.commanderPlan : null,
      commanderExpiresAt: isCommander ? record.commanderExpiresAt : null,
      adFreeUnlocked: record.adFreeUnlocked || isCommander,
      proShareCardsUnlocked: proShareUnlocked,
      rewardedAdsToday: record.rewardedAdsToday,
      adsRequiredPerToken: ADS_REQUIRED_PER_FREE_TOKEN,
      maxRewardedTokensPerDay: MAX_REWARDED_TOKENS_PER_DAY,
      rewardedTokenClaimedToday: record.rewardedAdsToday >= ADS_REQUIRED_PER_FREE_TOKEN,
      maxRewardedAdsPerDay: ADS_REQUIRED_PER_FREE_TOKEN,
      rewardedAdCreditsRemainingToday: Math.max(0, ADS_REQUIRED_PER_FREE_TOKEN - record.rewardedAdsToday),
      maxPlayersLimit: isCommander ? COMMANDER_MAX_PLAYERS : STANDARD_MAX_PLAYERS,
      maxDurationMinutes: isCommander ? COMMANDER_MAX_DURATION_MIN : STANDARD_MAX_DURATION_MIN,
      maxCheckpoints: isCommander ? COMMANDER_MAX_CHECKPOINTS : STANDARD_MAX_CHECKPOINTS,
    };
  }

  private async loadRecord(userId: string, deviceKey?: string): Promise<StoredEntitlementRecord> {
    const key = this.getKey(userId);
    const normUid = normalizeUserKey(userId);
    let record: StoredEntitlementRecord | null = null;

    try {
      const redis = getRedisClient();
      const raw = await redis.get(key);
      if (raw) {
        record = JSON.parse(raw) as StoredEntitlementRecord;
      }
    } catch {
      // Fallback to local memory ledger when Redis is unavailable
    }

    if (!record) {
      record = this.memoryLedger.get(key) ?? null;
    }

    if (!record) {
      let starterCredits = STARTER_HOST_CREDITS;
      const devHash = this.normalizeDeviceHash(deviceKey);
      if (devHash) {
        const starterKey = `billing:device:starter:${devHash}`;
        let claimedBy = this.memoryDeviceStarters.get(starterKey) ?? null;
        if (!claimedBy) {
          try {
            claimedBy = await getRedisClient().get(starterKey);
          } catch {
            // Memory fallback
          }
        }
        if (claimedBy && claimedBy !== normUid) {
          // Only first account on this device receives starter credits
          starterCredits = 0;
        } else {
          this.memoryDeviceStarters.set(starterKey, normUid);
          try {
            await getRedisClient().set(starterKey, normUid, 'EX', 365 * 24 * 3600);
          } catch {
            // Memory fallback
          }
        }
      }
      record = this.createFreshRecord(userId, starterCredits);
      await this.saveRecord(record);
      return record;
    }

    const updated = this.normalizeDailyCounters(record);
    this.memoryLedger.set(key, record);
    if (updated) {
      await this.saveRecord(record);
    }
    return record;
  }

  private async saveRecord(record: StoredEntitlementRecord): Promise<void> {
    const key = this.getKey(record.userId);
    record.updatedAt = Date.now();
    this.memoryLedger.set(key, record);
    try {
      const redis = getRedisClient();
      await redis.set(key, JSON.stringify(record));
    } catch (err: any) {
      console.warn(`[BillingService] Redis write fallback to memory for ${record.userId}: ${err?.message || err}`);
    }
  }

  public async getEntitlements(userId: string, deviceKey?: string): Promise<PublicEntitlementSummary> {
    const record = await this.loadRecord(userId, deviceKey);
    return this.toPublicSummary(record);
  }

  /**
   * Authorizes a room creation attempt.
   * - Layer 1: Solo Waypoint Dash (`isSinglePlayer === true`) is 100% FREE.
   * - Layer 2: TOPA COMMANDER subscription has unlimited multiplayer hosting (up to 50 players).
   * - Layer 1 & 2 Credits: Starter credits / Purchased Host Passes / Ad Credits consume 1 credit (up to 20 players).
   */
  public async authorizeAndConsumeRoomHost(
    userId: string,
    options: { isSinglePlayer: boolean; gameMode?: string; deviceKey?: string }
  ): Promise<RoomHostAuthorizationResult> {
    const record = await this.loadRecord(userId, options.deviceKey);
    const now = Date.now();

    if (options.isSinglePlayer) {
      record.totalHostedRooms += 1;
      await this.saveRecord(record);
      return {
        allowed: true,
        hostTier: 'SOLO_FREE',
        maxPlayers: SOLO_MAX_PLAYERS,
        creditConsumed: false,
        entitlements: this.toPublicSummary(record, now),
      };
    }

    const summaryBefore = this.toPublicSummary(record, now);
    if (summaryBefore.isCommander) {
      record.totalHostedRooms += 1;
      await this.saveRecord(record);
      return {
        allowed: true,
        hostTier: 'COMMANDER',
        maxPlayers: COMMANDER_MAX_PLAYERS,
        creditConsumed: false,
        entitlements: this.toPublicSummary(record, now),
      };
    }

    if (record.hostCredits <= 0) {
      return {
        allowed: false,
        code: 'HOST_CREDITS_REQUIRED',
        error: 'No Sector Host Credits remaining. Get a Sector Pass, unlock TOPA COMMANDER, or watch a short ad for +1 free credit.',
        hostTier: 'CREDIT',
        maxPlayers: STANDARD_MAX_PLAYERS,
        creditConsumed: false,
        entitlements: summaryBefore,
      };
    }

    record.hostCredits -= 1;
    record.totalHostedRooms += 1;
    await this.saveRecord(record);

    return {
      allowed: true,
      hostTier: 'CREDIT',
      maxPlayers: STANDARD_MAX_PLAYERS,
      creditConsumed: true,
      entitlements: this.toPublicSummary(record, now),
    };
  }

  /**
   * Grants Layer 3 Rewarded Video Ad rewards with server-side daily quota enforcement:
   * Watch 3 rewarded ads per UTC day to unlock +1 Free Host Token (max 1 token/day).
   */
  public async claimRewardedAdReward(
    userId: string,
    rewardType: 'host_credit' | 'pro_share_card' = 'host_credit',
    deviceKey?: string
  ): Promise<{
    success: boolean;
    tokenGranted?: boolean;
    code?: string;
    message: string;
    entitlements: PublicEntitlementSummary;
  }> {
    const record = await this.loadRecord(userId, deviceKey);
    const now = Date.now();

    if (rewardType === 'pro_share_card') {
      // Unlocks Pro Share Card skins for 24 hours without burning daily host-token ad cap
      record.proShareUnlockedUntil = now + 24 * 60 * 60 * 1000;
      record.lastRewardedAdAt = now;
      await this.saveRecord(record);
      return {
        success: true,
        tokenGranted: false,
        message: 'Pro Tactical Share Card unlocked for 24 hours.',
        entitlements: this.toPublicSummary(record, now),
      };
    }

    if (record.rewardedAdsToday >= ADS_REQUIRED_PER_FREE_TOKEN) {
      return {
        success: false,
        tokenGranted: false,
        code: 'DAILY_AD_LIMIT_REACHED',
        message: `Daily free token already claimed (${ADS_REQUIRED_PER_FREE_TOKEN}/${ADS_REQUIRED_PER_FREE_TOKEN} ads today). Resets at 00:00 UTC.`,
        entitlements: this.toPublicSummary(record, now),
      };
    }

    const devHash = this.normalizeDeviceHash(deviceKey);
    const dayKey = getUtcDayKey(now);
    const devAdKey = devHash ? `billing:device:ad:${dayKey}:${devHash}` : null;
    let devAdState: { userId: string; count: number } | null = null;
    if (devAdKey) {
      devAdState = this.memoryDeviceAdDays.get(devAdKey) ?? null;
      if (!devAdState) {
        try {
          const raw = await getRedisClient().get(devAdKey);
          if (raw) {
            devAdState = JSON.parse(raw) as { userId: string; count: number };
          }
        } catch {
          // Memory fallback
        }
      }
      if (devAdState && devAdState.count >= ADS_REQUIRED_PER_FREE_TOKEN) {
        return {
          success: false,
          tokenGranted: false,
          code: 'DAILY_DEVICE_AD_LIMIT_REACHED',
          message: `Device daily free token already claimed (${ADS_REQUIRED_PER_FREE_TOKEN}/${ADS_REQUIRED_PER_FREE_TOKEN} ads today). Resets at 00:00 UTC.`,
          entitlements: this.toPublicSummary(record, now),
        };
      }
    }

    record.rewardedAdsToday += 1;
    const tokenGranted = record.rewardedAdsToday >= ADS_REQUIRED_PER_FREE_TOKEN;
    if (tokenGranted) {
      record.hostCredits += 1;
    }
    record.lastRewardedAdAt = now;
    await this.saveRecord(record);

    if (devAdKey) {
      const nextDevState = {
        userId: record.userId,
        count: Math.max((devAdState?.count ?? 0) + 1, record.rewardedAdsToday),
      };
      this.memoryDeviceAdDays.set(devAdKey, nextDevState);
      try {
        await getRedisClient().set(devAdKey, JSON.stringify(nextDevState), 'EX', 60 * 60 * 36);
      } catch {
        // Memory fallback
      }
    }

    const remainingAds = Math.max(0, ADS_REQUIRED_PER_FREE_TOKEN - record.rewardedAdsToday);
    return {
      success: true,
      tokenGranted,
      message: tokenGranted
        ? '3/3 Ads complete! +1 Free Host Token unlocked!'
        : `Ad ${record.rewardedAdsToday}/${ADS_REQUIRED_PER_FREE_TOKEN} verified! Watch ${remainingAds} more for +1 Free Host Token.`,
      entitlements: this.toPublicSummary(record, now),
    };
  }

  /**
   * Verifies a Google Play Billing purchase token and grants the matching SKU entitlements.
   * Uses Google Play Developer API when GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is configured,
   * and enforces replay-safe token deduplication across all environments.
   */
  public async verifyAndApplyPurchase(params: {
    userId: string;
    productId: string;
    purchaseToken: string;
    packageName?: string;
  }): Promise<{
    success: boolean;
    alreadyProcessed?: boolean;
    verificationMode: 'google_play_api' | 'token_dedup_sandbox' | 'rejected';
    error?: string;
    entitlements?: PublicEntitlementSummary;
  }> {
    const { userId, productId, purchaseToken, packageName } = params;
    const item = PRODUCT_CATALOG[productId];
    if (!item) {
      return {
        success: false,
        verificationMode: 'rejected',
        error: `Unknown product SKU: ${productId}`,
      };
    }

    if (!purchaseToken || purchaseToken.trim().length < 6) {
      return {
        success: false,
        verificationMode: 'rejected',
        error: 'Valid Play purchaseToken is required',
      };
    }

    const record = await this.loadRecord(userId);
    const tokenHash = hashToken(purchaseToken);
    if (record.processedPurchaseTokens.includes(tokenHash)) {
      return {
        success: true,
        alreadyProcessed: true,
        verificationMode: 'token_dedup_sandbox',
        entitlements: this.toPublicSummary(record),
      };
    }

    // Global cross-account token replay check
    const globalTokenKey = `billing:used_token:${tokenHash}`;
    let claimedOwner = this.usedTokensGlobal.get(tokenHash) ?? null;
    if (!claimedOwner) {
      try {
        claimedOwner = await getRedisClient().get(globalTokenKey);
      } catch {
        // Memory fallback
      }
    }
    if (claimedOwner && claimedOwner !== record.userId) {
      return {
        success: false,
        verificationMode: 'rejected',
        error: 'Purchase token already redeemed by another operative account.',
      };
    }

    const pkg = packageName?.trim() || PLAY_PACKAGE_NAME;
    let verificationMode: 'google_play_api' | 'token_dedup_sandbox' = 'token_dedup_sandbox';

    const sa = this.loadServiceAccount();
    if (sa) {
      const apiOk = await this.verifyWithPlayPublisherApi(sa, pkg, item, purchaseToken.trim());
      if (!apiOk.valid) {
        return {
          success: false,
          verificationMode: 'rejected',
          error: apiOk.error || 'Google Play receipt validation failed',
        };
      }
      verificationMode = 'google_play_api';
    } else if (process.env.REQUIRE_STRICT_PLAY_VERIFICATION === 'true') {
      return {
        success: false,
        verificationMode: 'rejected',
        error: 'Play Developer API credentials missing while strict verification is enabled.',
      };
    } else {
      console.warn(`[BillingService] GOOGLE_PLAY_SERVICE_ACCOUNT_JSON not set; applied replay-safe sandbox validation for ${productId}.`);
    }

    const now = Date.now();
    if (item.kind === 'consumable') {
      record.hostCredits += item.credits ?? 1;
    } else {
      const durationMs = (item.durationDays ?? 31) * 24 * 60 * 60 * 1000;
      const baseTime = record.commanderExpiresAt && record.commanderExpiresAt > now ? record.commanderExpiresAt : now;
      record.commanderPlan = item.plan ?? 'monthly';
      record.commanderExpiresAt = baseTime + durationMs;
    }

    if (item.grantsAdFree) {
      record.adFreeUnlocked = true;
    }

    record.processedPurchaseTokens.push(tokenHash);
    if (record.processedPurchaseTokens.length > 60) {
      record.processedPurchaseTokens = record.processedPurchaseTokens.slice(-60);
    }

    this.usedTokensGlobal.set(tokenHash, record.userId);
    try {
      await getRedisClient().set(globalTokenKey, record.userId, 'EX', 365 * 24 * 3600);
    } catch {
      // Memory fallback
    }

    await this.saveRecord(record);

    return {
      success: true,
      alreadyProcessed: false,
      verificationMode,
      entitlements: this.toPublicSummary(record, now),
    };
  }

  private loadServiceAccount(): GoogleServiceAccount | null {
    const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
    if (!raw || !raw.trim()) return null;
    try {
      const trimmed = raw.trim();
      const jsonText = trimmed.startsWith('{')
        ? trimmed
        : Buffer.from(trimmed, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonText) as Partial<GoogleServiceAccount>;
      if (parsed.client_email && parsed.private_key) {
        return {
          client_email: parsed.client_email,
          private_key: parsed.private_key.replace(/\\n/g, '\n'),
        };
      }
    } catch (err: any) {
      console.error('[BillingService] Invalid GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:', err?.message || err);
    }
    return null;
  }

  private async getPlayApiAccessToken(sa: GoogleServiceAccount): Promise<string> {
    const now = Date.now();
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAt > now + 60_000) {
      return this.cachedAccessToken.token;
    }

    const iat = Math.floor(now / 1000);
    const exp = iat + 3600;
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/androidpublisher',
        aud: 'https://oauth2.googleapis.com/token',
        exp,
        iat,
      })
    ).toString('base64url');

    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(sa.private_key).toString('base64url');
    const assertion = `${unsigned}.${signature}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });

    const data = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || `OAuth token request failed (${res.status})`);
    }

    this.cachedAccessToken = {
      token: data.access_token,
      expiresAt: now + ((data.expires_in ?? 3600) * 1000),
    };
    return data.access_token;
  }

  private async verifyWithPlayPublisherApi(
    sa: GoogleServiceAccount,
    packageName: string,
    item: ProductCatalogItem,
    purchaseToken: string
  ): Promise<{ valid: boolean; error?: string }> {
    try {
      const accessToken = await this.getPlayApiAccessToken(sa);
      const encodedPkg = encodeURIComponent(packageName);
      const encodedToken = encodeURIComponent(purchaseToken);

      if (item.kind === 'consumable') {
        const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodedPkg}/purchases/products/${encodeURIComponent(item.sku)}/tokens/${encodedToken}`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const body = (await res.json()) as { purchaseState?: number; error?: { message?: string } };
        if (!res.ok) {
          return { valid: false, error: body.error?.message || `Play API returned ${res.status}` };
        }
        // purchaseState 0 = Purchased
        if (body.purchaseState !== 0) {
          return { valid: false, error: `Purchase not completed (state=${body.purchaseState})` };
        }
        return { valid: true };
      } else {
        const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodedPkg}/purchases/subscriptionsv2/tokens/${encodedToken}`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const body = (await res.json()) as { subscriptionState?: string; error?: { message?: string } };
        if (!res.ok) {
          return { valid: false, error: body.error?.message || `Play Subscriptions API returned ${res.status}` };
        }
        const activeStates = new Set([
          'SUBSCRIPTION_STATE_ACTIVE',
          'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
        ]);
        if (!body.subscriptionState || !activeStates.has(body.subscriptionState)) {
          return { valid: false, error: `Subscription not active (${body.subscriptionState})` };
        }
        return { valid: true };
      }
    } catch (err: any) {
      return { valid: false, error: err?.message || 'Play Publisher verification error' };
    }
  }
}

export const billingService = new BillingService();
