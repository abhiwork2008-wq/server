import assert from 'assert';
import {
  BillingService,
  STARTER_HOST_CREDITS,
  ADS_REQUIRED_PER_FREE_TOKEN,
  STANDARD_MAX_PLAYERS,
  COMMANDER_MAX_PLAYERS,
  SOLO_MAX_PLAYERS,
} from './services/billingService';

async function runBillingTests() {
  process.env.USE_REDIS_MOCK = 'true';
  const billing = new BillingService();
  const uid = `billing_test_user_${Date.now()}`;

  console.log('1. Checking Layer 1 Starter Host Grants...');
  const initial = await billing.getEntitlements(uid);
  assert.strictEqual(initial.hostCredits, STARTER_HOST_CREDITS, 'New user must start with 3 starter host credits');
  assert.strictEqual(initial.isCommander, false);
  assert.strictEqual(initial.maxPlayersLimit, STANDARD_MAX_PLAYERS);

  console.log('2. Checking Layer 1 Solo Waypoint Dash stays 100% free...');
  const soloAuth = await billing.authorizeAndConsumeRoomHost(uid, {
    isSinglePlayer: true,
    gameMode: 'WAYPOINT_DASH',
  });
  assert.strictEqual(soloAuth.allowed, true);
  assert.strictEqual(soloAuth.hostTier, 'SOLO_FREE');
  assert.strictEqual(soloAuth.maxPlayers, SOLO_MAX_PLAYERS);
  assert.strictEqual(soloAuth.creditConsumed, false);
  assert.strictEqual(soloAuth.entitlements.hostCredits, 3, 'Solo mode must not deduct host credits');

  console.log('3. Consuming 3 multiplayer starter credits and enforcing 0-credit block...');
  for (let i = 1; i <= 3; i++) {
    const mp = await billing.authorizeAndConsumeRoomHost(uid, { isSinglePlayer: false, gameMode: 'STEALTH' });
    assert.strictEqual(mp.allowed, true);
    assert.strictEqual(mp.hostTier, 'CREDIT');
    assert.strictEqual(mp.maxPlayers, STANDARD_MAX_PLAYERS);
    assert.strictEqual(mp.creditConsumed, true);
    assert.strictEqual(mp.entitlements.hostCredits, 3 - i);
  }

  const blocked = await billing.authorizeAndConsumeRoomHost(uid, { isSinglePlayer: false, gameMode: 'STEALTH' });
  assert.strictEqual(blocked.allowed, false);
  assert.strictEqual(blocked.code, 'HOST_CREDITS_REQUIRED');

  console.log('4. Checking Layer 3 Rewarded Ads: 3 ads = 1 free token once per day...');
  const ad1 = await billing.claimRewardedAdReward(uid, 'host_credit');
  assert.strictEqual(ad1.success, true);
  assert.strictEqual(ad1.tokenGranted, false);
  assert.strictEqual(ad1.entitlements.hostCredits, 0);
  assert.strictEqual(ad1.entitlements.rewardedAdsToday, 1);

  const ad2 = await billing.claimRewardedAdReward(uid, 'host_credit');
  assert.strictEqual(ad2.success, true);
  assert.strictEqual(ad2.tokenGranted, false);
  assert.strictEqual(ad2.entitlements.hostCredits, 0);
  assert.strictEqual(ad2.entitlements.rewardedAdsToday, 2);

  const ad3 = await billing.claimRewardedAdReward(uid, 'host_credit');
  assert.strictEqual(ad3.success, true);
  assert.strictEqual(ad3.tokenGranted, true);
  assert.strictEqual(ad3.entitlements.hostCredits, 1);
  assert.strictEqual(ad3.entitlements.rewardedTokenClaimedToday, true);

  const ad4 = await billing.claimRewardedAdReward(uid, 'host_credit');
  assert.strictEqual(ad4.success, false);
  assert.strictEqual(ad4.code, 'DAILY_AD_LIMIT_REACHED');
  assert.strictEqual(ad4.entitlements.rewardedAdsToday, ADS_REQUIRED_PER_FREE_TOKEN);
  assert.strictEqual(ad4.entitlements.hostCredits, 1);

  const adShare = await billing.claimRewardedAdReward(uid, 'pro_share_card');
  assert.strictEqual(adShare.success, true);
  assert.strictEqual(adShare.entitlements.proShareCardsUnlocked, true);

  console.log('5. Checking Layer 2 Play purchase verification & replay protection...');
  const pack5 = await billing.verifyAndApplyPurchase({
    userId: uid,
    productId: 'topa_host_pack_5',
    purchaseToken: 'play_token_pack5_001',
  });
  assert.strictEqual(pack5.success, true);
  assert.strictEqual(pack5.alreadyProcessed, false);
  assert.strictEqual(pack5.entitlements!.hostCredits, 6);
  assert.strictEqual(pack5.entitlements!.adFreeUnlocked, true);

  // Replay attack with same token must NOT grant extra credits
  const replay = await billing.verifyAndApplyPurchase({
    userId: uid,
    productId: 'topa_host_pack_5',
    purchaseToken: 'play_token_pack5_001',
  });
  assert.strictEqual(replay.alreadyProcessed, true);
  assert.strictEqual(replay.entitlements!.hostCredits, 6);

  console.log('6. Checking Layer 2 TOPA COMMANDER subscription (unlimited hosting, 50 players)...');
  const sub = await billing.verifyAndApplyPurchase({
    userId: uid,
    productId: 'topa_commander_monthly',
    purchaseToken: 'play_token_sub_001',
  });
  assert.strictEqual(sub.success, true);
  assert.strictEqual(sub.entitlements!.isCommander, true);
  assert.strictEqual(sub.entitlements!.commanderPlan, 'monthly');
  assert.strictEqual(sub.entitlements!.maxPlayersLimit, COMMANDER_MAX_PLAYERS);

  const cmdAuth = await billing.authorizeAndConsumeRoomHost(uid, { isSinglePlayer: false, gameMode: 'STEALTH' });
  assert.strictEqual(cmdAuth.allowed, true);
  assert.strictEqual(cmdAuth.hostTier, 'COMMANDER');
  assert.strictEqual(cmdAuth.maxPlayers, COMMANDER_MAX_PLAYERS);
  assert.strictEqual(cmdAuth.creditConsumed, false);
  assert.strictEqual(cmdAuth.entitlements.hostCredits, 6, 'Commander must not burn host credits');

  console.log('All Layer 1, 2, 3 server billing tests PASSED!');
  process.exit(0);
}

runBillingTests().catch((err) => {
  console.error('Billing test failed:', err);
  process.exit(1);
});
