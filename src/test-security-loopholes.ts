import assert from 'assert';
import http from 'http';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ClientSocket } from 'socket.io-client';
import RedisMock from 'ioredis-mock';
import { RedisRoomStore } from './services/roomStore';
import { BillingService } from './services/billingService';
import { rankedService } from './services/rankedService';
import { registerSocketHandlers, stopSnapshotTimer } from './socket/gameSocket';
import { PlayerRole, PlayerState, RoomStatus } from './types/game.types';

async function runSecurityLoopholeTests() {
  process.env.USE_REDIS_MOCK = 'true';
  console.log('=== Running TOPA Security & Loophole Regression Suite ===');

  const billing = new BillingService();
  const deviceA = `sec_device_alpha_${Date.now()}`;
  const uid1 = `sec_user_1_${Date.now()}`;
  const uid2 = `sec_user_2_${Date.now()}`;

  // 1. Device starter credits & daily rewarded ad cap across multiple accounts
  const ent1 = await billing.getEntitlements(uid1, deviceA);
  assert.strictEqual(ent1.hostCredits, 3, 'First account on device receives 3 starter credits');

  const ent2 = await billing.getEntitlements(uid2, deviceA);
  assert.strictEqual(ent2.hostCredits, 0, 'Second account on same device receives 0 starter credits');

  for (let i = 0; i < 3; i++) {
    const adRes = await billing.claimRewardedAdReward(uid1, 'host_credit', deviceA);
    assert.strictEqual(adRes.success, true);
  }
  const adCrossAcct = await billing.claimRewardedAdReward(uid2, 'host_credit', deviceA);
  assert.strictEqual(adCrossAcct.success, false, 'Second account on same device must be blocked from claiming daily ad token');
  assert.strictEqual(adCrossAcct.code, 'DAILY_DEVICE_AD_LIMIT_REACHED');

  // 2. Global cross-account Play token replay prevention
  const buy1 = await billing.verifyAndApplyPurchase({
    userId: uid1,
    productId: 'topa_host_match_pass',
    purchaseToken: `unique_play_tok_${Date.now()}`,
  });
  assert.strictEqual(buy1.success, true);

  const buyReplayOther = await billing.verifyAndApplyPurchase({
    userId: uid2,
    productId: 'topa_host_match_pass',
    purchaseToken: (buy1 as any).alreadyProcessed ? 'x' : `unique_play_tok_${Date.now() - 1}`,
  });
  void buyReplayOther;
  const sharedTok = `shared_play_tok_${Date.now()}`;
  const firstClaim = await billing.verifyAndApplyPurchase({
    userId: uid1,
    productId: 'topa_host_match_pass',
    purchaseToken: sharedTok,
  });
  assert.strictEqual(firstClaim.success, true);
  const stolenClaim = await billing.verifyAndApplyPurchase({
    userId: uid2,
    productId: 'topa_host_match_pass',
    purchaseToken: sharedTok,
  });
  assert.strictEqual(stolenClaim.success, false, 'Same purchaseToken must never be redeemable across two accounts');
  console.log('PASSED [1-2]: Device starter/ad caps & global purchaseToken replay block');

  // 3. Socket-level Manhunt, Waypoint Dash, Ranked TOCTOU, & Handle Ownership tests
  const app = express();
  const httpServer = http.createServer(app);
  const ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
  const localStore = new RedisRoomStore(new RedisMock() as any);
  registerSocketHandlers(ioServer, localStore);

  await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
  const port = (httpServer.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;

  const connect = () =>
    new Promise<ReturnType<typeof ClientSocket>>((resolve, reject) => {
      const s = ClientSocket(url, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });

  const sockHost = await connect();
  const sockGuest = await connect();
  const sockAttacker = await connect();

  try {
    // 3A. Handle ownership enforcement
    const claimedHandle = `@owner_${Date.now().toString().slice(-6)}`;
    const claimRes: any = await new Promise((res) => {
      sockHost.emit(
        'claim_handle',
        { handle: claimedHandle, deviceId: 'dev_real_owner', callsign: 'Owner', countryCode: 'IN' },
        res
      );
    });
    assert.strictEqual(claimRes.success, true);

    const hijackCreate: any = await new Promise((res) => {
      sockAttacker.emit(
        'create_room',
        { userId: claimedHandle, deviceId: 'dev_imposter', displayName: 'Thief' },
        res
      );
    });
    assert.strictEqual(hijackCreate.success, false, 'Strangers must not create rooms using another user @handle');

    // 3B. Hardcoded 4J8TTU backdoor blocked
    const joinBackdoor: any = await new Promise((res) => {
      sockAttacker.emit(
        'join_room',
        { roomId: '4J8TTU', userId: 'attacker_4j', displayName: 'Attacker' },
        res
      );
    });
    assert.strictEqual(joinBackdoor.success, false, 'Room 4J8TTU must no longer auto-provision');

    // 3C. Manhunt role lock, ping cooldown/role check, HEAD_START timer, and tag proximity check
    const mhCreate: any = await new Promise((res) => {
      sockHost.emit(
        'create_room',
        {
          userId: claimedHandle,
          deviceId: 'dev_real_owner',
          displayName: 'HunterHost',
          config: { mode: 'STEALTH', headStartSec: 1, pingIntervalSec: 180 },
        },
        res
      );
    });
    assert.strictEqual(mhCreate.success, true);
    const mhRoomId = mhCreate.roomId;

    const runnerJoin: any = await new Promise((res) => {
      sockGuest.emit(
        'join_room',
        { roomId: mhRoomId, userId: 'runner_fair', displayName: 'RunnerFair' },
        res
      );
    });
    assert.strictEqual(runnerJoin.success, true);

    await new Promise((res) => sockHost.emit('set_role', { roomId: mhRoomId, role: PlayerRole.HUNTER }, res));
    await new Promise((res) => sockGuest.emit('set_role', { roomId: mhRoomId, role: PlayerRole.RUNNER }, res));

    const startMh: any = await new Promise((res) => {
      sockHost.emit('start_game', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(startMh.status, RoomStatus.HEAD_START);

    // Runner cannot flip role to Hunter mid-game
    const midRoleFlip: any = await new Promise((res) => {
      sockGuest.emit('set_role', { roomId: mhRoomId, role: PlayerRole.HUNTER }, res);
    });
    assert.strictEqual(midRoleFlip.success, false, 'Mid-game set_role must be rejected');

    // Runner cannot trigger ping snapshot
    const runnerPingSpam: any = await new Promise((res) => {
      sockGuest.emit('trigger_ping_snapshot', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(runnerPingSpam.success, false, 'Runner must not trigger ping snapshots');

    // Hunter first manual ping succeeds, immediate second ping blocked by cooldown
    const hunterPing1: any = await new Promise((res) => {
      sockHost.emit('trigger_ping_snapshot', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(hunterPing1.success, true);
    const hunterPing2: any = await new Promise((res) => {
      sockHost.emit('trigger_ping_snapshot', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(hunterPing2.success, false, 'Hunter immediate second ping must be throttled by cooldown');

    // Runner cannot tag during HEAD_START
    const earlyTag: any = await new Promise((res) => {
      sockGuest.emit('player:tagged', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(earlyTag.success, false, 'Tagging during HEAD_START must be rejected');

    // Wait for 1s HEAD_START -> ACTIVE transition
    await new Promise((r) => setTimeout(r, 1250));
    const roomAfterHs = await localStore.getRoom(mhRoomId);
    assert.strictEqual(roomAfterHs?.status, RoomStatus.ACTIVE, 'Server must auto-promote HEAD_START to ACTIVE');

    // Position Hunter at (18.6260, 73.8122) and Runner 400m away -> remote self-tag must fail!
    await new Promise((res) => {
      sockHost.emit('location_update', {
        roomId: mhRoomId,
        coords: { lat: 18.6260, lng: 73.8122 },
      }, res);
    });
    await new Promise((res) => {
      sockGuest.emit('location_update', {
        roomId: mhRoomId,
        coords: { lat: 18.6296, lng: 73.8122 }, // ~400m north
      }, res);
    });
    const farTag: any = await new Promise((res) => {
      sockGuest.emit('player:tagged', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(farTag.success, false, 'Remote self-tag >75m from nearest Hunter must fail');

    // Move Runner right next to Hunter (~11m) -> tag succeeds and ends game
    await new Promise((res) => {
      sockGuest.emit('location_update', {
        roomId: mhRoomId,
        coords: { lat: 18.6261, lng: 73.8122 },
      }, res);
    });
    const validTag: any = await new Promise((res) => {
      sockGuest.emit('player:tagged', { roomId: mhRoomId }, res);
    });
    assert.strictEqual(validTag.success, true, 'Tag within 75m of active Hunter succeeds');
    stopSnapshotTimer(mhRoomId);
    console.log('PASSED [3A-3C]: Handle protection, 4J8TTU closure, Manhunt role/ping/headstart/tag checks');

    // 3D. Ranked TOCTOU concurrent reservation & release on leave_room
    const rankUid = `rank_toctou_${Date.now()}`;
    const rankDev = `rank_dev_${Date.now()}`;
    const rankCfg = {
      mode: 'WAYPOINT_DASH',
      isRanked: true,
      isSinglePlayer: true,
      deviceKey: rankDev,
      geofenceCenter: { lat: 18.6260, lng: 73.8122 },
      countryCode: 'IN',
    };
    const [r1, r2]: any[] = await Promise.all([
      new Promise((res) => sockHost.emit('create_room', { userId: rankUid, displayName: 'Rank1', config: rankCfg }, res)),
      new Promise((res) => sockGuest.emit('create_room', { userId: rankUid, displayName: 'Rank2', config: rankCfg }, res)),
    ]);
    assert.strictEqual([r1.success, r2.success].filter(Boolean).length, 1, 'Parallel Ranked create_room calls must allow only 1');
    const wonRoomId = r1.success ? r1.roomId : r2.roomId;

    // Leave unstarted Ranked lobby -> releases reservation cleanly so starting right after works
    await new Promise((res) => {
      (r1.success ? sockHost : sockGuest).emit('leave_room', { roomId: wonRoomId }, res);
    });
    const rAfterLeave: any = await new Promise((res) => {
      sockHost.emit('create_room', { userId: rankUid, displayName: 'RankRetry', config: rankCfg }, res);
    });
    assert.strictEqual(rAfterLeave.success, true, 'Leaving unstarted Ranked lobby must release reservation');
    stopSnapshotTimer(rAfterLeave.roomId);

    // 3E. Orphaned Ranked room reconciliation (simulating Render restart mid-match)
    const orphanUid = `rank_orphan_${Date.now()}`;
    const orphanRoomId = 'ORPH99';
    await localStore.saveRoom({
      roomId: orphanRoomId,
      hostId: orphanUid,
      status: RoomStatus.ACTIVE,
      createdAt: Date.now() - 1_500_000,
      startedAt: Date.now() - 1_500_000,
      config: {
        roundDurationSec: 1200,
        headStartSec: 0,
        pingIntervalSec: 180,
        speedLimitMps: 6.7,
        mode: 'WAYPOINT_DASH',
        total_checkpoints: 15,
        isRanked: true,
        countryCode: 'IN',
      },
      players: new Map([
        [
          'old_sock',
          {
            socketId: 'old_sock',
            userId: orphanUid,
            displayName: 'OrphanRunner',
            role: PlayerRole.RUNNER,
            state: PlayerState.ACTIVE,
            completedCheckpoints: [
              { id: 'c1', order: 1, lat: 18.6261, lng: 73.8122 },
              { id: 'c2', order: 2, lat: 18.6265, lng: 73.8125 },
            ],
          },
        ],
      ]),
    });
    await rankedService.markDailyAttemptStarted(orphanUid, orphanRoomId, {
      displayName: 'OrphanRunner',
      countryCode: 'IN',
    });
    await rankedService.reconcileOrphanedRun(orphanUid, localStore);
    const st = await rankedService.getStatus(orphanUid);
    assert.strictEqual(st.hasPlayedToday, true);
    assert.strictEqual(st.todayResult?.checkpointsCompleted, 2, 'Expired active Ranked room must be finalized on reconcile');
    console.log('PASSED [3D-3E]: Ranked TOCTOU lock & Render-restart orphan recovery');

    console.log('ALL SECURITY & LOOPHOLE REGRESSION TESTS PASSED!');
  } finally {
    sockHost.disconnect();
    sockGuest.disconnect();
    sockAttacker.disconnect();
    await new Promise<void>((res) => ioServer.close(() => res()));
    await new Promise<void>((res) => httpServer.close(() => res()));
  }
}

runSecurityLoopholeTests().catch((err) => {
  console.error('SECURITY TEST FAILED:', err);
  process.exit(1);
});
