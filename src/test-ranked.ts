import assert from 'assert';
import http from 'http';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ClientSocket } from 'socket.io-client';
import {
  RankedService,
  RANKED_DURATION_SEC,
  RANKED_RADIUS_METERS,
  RANKED_TOTAL_CHECKPOINTS,
  getDailyProtocol,
} from './services/rankedService';
import { RedisRoomStore } from './services/roomStore';
import { registerSocketHandlers, stopSnapshotTimer } from './socket/gameSocket';
import { resolveEffectiveClaimCountry } from './utils/regionGeo';
import {
  verifyPlayerSpeed,
  evaluateLegAntiCheat,
  isHazardousOsmTags,
} from './utils/haversine';

async function runRankedTests() {
  process.env.USE_REDIS_MOCK = 'true';
  const ranked = new RankedService();
  const day = '2026-12-16';
  const now = Date.parse(`${day}T10:00:00.000Z`);

  console.log('1. Verifying balanced Waypoint Ranked 20m / 1km timing, distance & rotating daily protocol...');
  const protocol = getDailyProtocol(day);
  assert.strictEqual(protocol.durationSec, 1200);
  assert.strictEqual(protocol.radiusMeters, 1000);
  assert.strictEqual(protocol.durationSec, RANKED_DURATION_SEC);
  assert.strictEqual(protocol.radiusMeters, RANKED_RADIUS_METERS);
  assert.strictEqual(protocol.totalCheckpoints, RANKED_TOTAL_CHECKPOINTS);
  assert.ok(['BLITZ_SURGE', 'STRIDE_PROTOCOL', 'APEX_TRIAL'].includes(protocol.code));

  console.log('2. Verifying 1 free entry/day lock and checkpoint-first / time-second sorting...');
  const check1 = await ranked.canStartRankedToday('runner_in_1', now);
  assert.strictEqual(check1.allowed, true);

  await ranked.markDailyAttemptStarted('runner_in_1', 'RNK001', {
    displayName: 'Aarav',
    countryCode: 'IN',
    now,
  });

  // While already started today, a second start same UTC day must be blocked
  const checkSecond = await ranked.canStartRankedToday('runner_in_1', now + 60_000);
  assert.strictEqual(checkSecond.allowed, false);

  const resIn1 = await ranked.recordRankedResult({
    userId: 'runner_in_1',
    displayName: 'Aarav',
    countryCode: 'IN',
    checkpointsCompleted: 11,
    elapsedSec: 540,
    now,
  });
  assert.strictEqual(resIn1.accepted, true);
  assert.strictEqual(resIn1.profile.streakDays, 1);

  // Duplicate same-day submission must be rejected idempotently
  const dup = await ranked.recordRankedResult({
    userId: 'runner_in_1',
    displayName: 'Aarav',
    countryCode: 'IN',
    checkpointsCompleted: 15,
    elapsedSec: 300,
    now: now + 120_000,
  });
  assert.strictEqual(dup.accepted, false);
  assert.strictEqual(dup.alreadyRecorded, true);

  // Add second India runner with SAME 11 checkpoints but FASTER time (420s < 540s) -> must rank #1
  await ranked.recordRankedResult({
    userId: 'runner_in_2',
    displayName: 'Priya',
    countryCode: 'IN',
    checkpointsCompleted: 11,
    elapsedSec: 420,
    now: now + 1000,
  });

  // Add US runner with 14 checkpoints (higher checkpoint count) -> #1 Global, #1 US
  await ranked.recordRankedResult({
    userId: 'runner_us_1',
    displayName: 'Nova',
    countryCode: 'US',
    checkpointsCompleted: 14,
    elapsedSec: 690,
    now: now + 2000,
  });

  // Add cheated runner -> disqualified cleanly and does not appear on leaderboard
  const cheated = await ranked.recordRankedResult({
    userId: 'cheater_1',
    displayName: 'Spoofer',
    countryCode: 'US',
    checkpointsCompleted: 15,
    elapsedSec: 90,
    isDisqualified: true,
    now: now + 3000,
  });
  assert.strictEqual(cheated.accepted, false);

  console.log('3. Checking Global vs National leaderboard filtering & ranks...');
  const globalBoard = await ranked.getLeaderboard({
    scope: 'global',
    period: 'daily',
    dayKey: day,
    userId: 'runner_in_1',
  });
  assert.strictEqual(globalBoard.totalPlayers, 3);
  assert.strictEqual(globalBoard.entries[0].displayName, 'Nova'); // 14 cp
  assert.strictEqual(globalBoard.entries[1].displayName, 'Priya'); // 11 cp @ 420s
  assert.strictEqual(globalBoard.entries[2].displayName, 'Aarav'); // 11 cp @ 540s
  assert.strictEqual(globalBoard.myEntry?.rank, 3);

  const indiaBoard = await ranked.getLeaderboard({
    scope: 'national',
    period: 'daily',
    countryCode: 'IN',
    dayKey: day,
    userId: 'runner_in_1',
  });
  assert.strictEqual(indiaBoard.totalPlayers, 2);
  assert.strictEqual(indiaBoard.entries[0].displayName, 'Priya');
  assert.strictEqual(indiaBoard.entries[1].displayName, 'Aarav');
  assert.strictEqual(indiaBoard.myEntry?.rank, 2);

  console.log('4. Checking next-day UTC reset & consecutive streak progression...');
  const nextDayNow = now + 86_400_000;
  const nextCheck = await ranked.canStartRankedToday('runner_in_1', nextDayNow);
  assert.strictEqual(nextCheck.allowed, true);

  const day2Res = await ranked.recordRankedResult({
    userId: 'runner_in_1',
    displayName: 'Aarav',
    countryCode: 'IN',
    checkpointsCompleted: 18,
    elapsedSec: 910,
    now: nextDayNow,
  });
  assert.strictEqual(day2Res.accepted, true);
  assert.strictEqual(day2Res.entry?.checkpointsCompleted, 18);
  assert.strictEqual(day2Res.entry?.totalCheckpoints, 0);
  assert.strictEqual(day2Res.profile.streakDays, 2);
  assert.strictEqual(day2Res.profile.seasonCheckpoints, 29);

  console.log('5. Verifying permanent account region lock (cannot change after login/first lock)...');
  const attemptSpoofStatus = await ranked.getStatus('runner_in_1', {
    displayName: 'Aarav',
    countryCode: 'US',
    now: nextDayNow,
  });
  assert.strictEqual(attemptSpoofStatus.profile.countryCode, 'IN');
  assert.strictEqual(attemptSpoofStatus.profile.regionLocked, true);

  const attemptSpoofLock = await ranked.lockRegionOnce('runner_in_1', 'JP', 'Aarav');
  assert.strictEqual(attemptSpoofLock.countryCode, 'IN');
  assert.strictEqual(attemptSpoofLock.regionLocked, true);

  const store = new RedisRoomStore();
  const claim1 = await store.claimHandle('@region_locked_user', 'dev_rl_1', 'Viper', 'DE');
  assert.strictEqual(claim1.success, true);
  assert.strictEqual(claim1.countryCode, 'DE');
  assert.strictEqual(claim1.regionLocked, true);

  // Re-claiming or updating callsign from same device must NEVER overwrite locked country
  const claim2 = await store.claimHandle('@region_locked_user', 'dev_rl_1', 'ViperTwo', 'US');
  assert.strictEqual(claim2.success, true);
  assert.strictEqual(claim2.countryCode, 'DE');
  assert.strictEqual(claim2.regionLocked, true);

  const resolvedClaim = await resolveEffectiveClaimCountry({
    existingHandleCountry: claim1.countryCode,
    clientCountryCode: 'FR',
    headers: { 'cf-ipcountry': 'US' },
  });
  assert.strictEqual(resolvedClaim, 'DE');

  console.log('6. Verifying Ranked Anti-Cheat (device lock, speed/cadence, sticky spoof, dark/dup photo, safe reroll)...');
  // 6A. Same device cannot bypass daily limit with a second userId
  const devLockCheck1 = await ranked.canStartRankedToday('alt_acct_1', now, 'device_hw_999');
  assert.strictEqual(devLockCheck1.allowed, true);
  await ranked.markDailyAttemptStarted('alt_acct_1', 'RNK_DEV_1', {
    displayName: 'AltOne',
    countryCode: 'IN',
    now,
    deviceKey: 'device_hw_999',
  });
  const devLockCheck2 = await ranked.canStartRankedToday('alt_acct_2', now + 5000, 'device_hw_999');
  assert.strictEqual(devLockCheck2.allowed, false);

  // 6B. Displacement speed cannot be masked by low client reportedSpeed
  const spoofSpeed = verifyPlayerSpeed(
    { lat: 18.6260, lng: 73.8122 },
    1000,
    { lat: 18.6285, lng: 73.8122 }, // ~278m move in 5s = 55.6 m/s
    6000,
    6.7,
    2.0 // Client tries claiming walking speed 2.0 m/s
  );
  assert.strictEqual(spoofSpeed.isOverspeed, true);
  assert.strictEqual(spoofSpeed.isTeleport, true);
  assert.ok(spoofSpeed.calculatedSpeed > 40);

  // 6C. Pedestrian step-cadence check flags motorized legs
  const legOk = evaluateLegAntiCheat({
    fromCoords: { lat: 18.6260, lng: 73.8122 },
    toCoords: { lat: 18.6274, lng: 73.8122 }, // ~155m
    elapsedSec: 50,
    hasStepTelemetry: true,
    legSteps: 185,
  });
  assert.strictEqual(legOk.ok, true);

  const legScooter = evaluateLegAntiCheat({
    fromCoords: { lat: 18.6260, lng: 73.8122 },
    toCoords: { lat: 18.6274, lng: 73.8122 }, // ~155m
    elapsedSec: 50,
    hasStepTelemetry: true,
    legSteps: 2,
  });
  assert.strictEqual(legScooter.ok, false);
  assert.strictEqual(legScooter.reason, 'LOW_STEP_CADENCE_VEHICLE_SUSPECTED');

  // 6D. Hazard OSM filters reject highways, water, rail, hospitals, schools & private access
  assert.strictEqual(isHazardousOsmTags({ highway: 'motorway' }), true);
  assert.strictEqual(isHazardousOsmTags({ waterway: 'river' }), true);
  assert.strictEqual(isHazardousOsmTags({ natural: 'water' }), true);
  assert.strictEqual(isHazardousOsmTags({ railway: 'rail' }), true);
  assert.strictEqual(isHazardousOsmTags({ amenity: 'school' }), true);
  assert.strictEqual(isHazardousOsmTags({ bridge: 'yes' }), true);
  assert.strictEqual(isHazardousOsmTags({ access: 'private' }), true);
  assert.strictEqual(isHazardousOsmTags({ leisure: 'park' }), false);

  // 6E. End-to-end Socket Ranked protections (untracked submit blocked, sticky mock flag, dark/dup photo, safe reroll)
  const app = express();
  const httpServer = http.createServer(app);
  const ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
  registerSocketHandlers(ioServer, store);
  await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
  const port = (httpServer.address() as { port: number }).port;
  const socketClient = ClientSocket(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true });
  await new Promise<void>((resolve, reject) => {
    socketClient.on('connect', () => resolve());
    socketClient.on('connect_error', reject);
  });

  try {
    const createRes: any = await new Promise((resolve) => {
      socketClient.emit(
        'create_room',
        {
          userId: 'ranked_ac_tester',
          displayName: 'AuditRunner',
          config: {
            mode: 'WAYPOINT_DASH',
            isRanked: true,
            isSinglePlayer: true,
            countryCode: 'IN',
            geofenceRadiusMeters: 1000,
            geofenceCenter: { lat: 18.6260, lng: 73.8122 },
          },
        },
        resolve
      );
    });
    assert.strictEqual(createRes.success, true);
    const acRoomId = createRes.roomId;

    await new Promise((resolve) => {
      socketClient.emit('start_game', { roomId: acRoomId }, resolve);
    });

    const roomLive = await store.getRoom(acRoomId);
    const livePlayer = Array.from(roomLive!.players.values())[0];
    assert.strictEqual(livePlayer.checkpointQueue?.length, 1); // Only 1 active checkpoint at a time (no 15 cap)
    assert.strictEqual(roomLive!.config.total_checkpoints, 0);
    const cp1 = livePlayer.currentCheckpoint!;
    assert.ok(cp1);
    assert.strictEqual(cp1.order, 1);

    // Ranked submit_photo WITHOUT prior location_update must fail (prevents fake data.coords submission)
    const unverifiedSubmit: any = await new Promise((resolve) => {
      socketClient.emit(
        'submit_photo',
        { roomId: acRoomId, coords: { lat: cp1.lat, lng: cp1.lng } },
        resolve
      );
    });
    assert.strictEqual(unverifiedSubmit.success, false);

    // 1x Unsafe Waypoint Safety Reroll succeeds, 2nd attempt rejected
    const reroll1: any = await new Promise((resolve) => {
      socketClient.emit('reroll_unsafe_waypoint', { roomId: acRoomId }, resolve);
    });
    assert.strictEqual(reroll1.success, true);
    assert.strictEqual(reroll1.rerollsLeft, 0);

    const reroll2: any = await new Promise((resolve) => {
      socketClient.emit('reroll_unsafe_waypoint', { roomId: acRoomId }, resolve);
    });
    assert.strictEqual(reroll2.success, false);

    const roomAfterReroll = await store.getRoom(acRoomId);
    const cpAfterReroll = Array.from(roomAfterReroll!.players.values())[0].currentCheckpoint!;

    // Update location near active checkpoint slowly (~2m hop from start not triggering teleport: place near start or use small test room? Wait: let's move player at plausible pace or test black/dup + sticky spoof!)
    const startRoomPlayer = Array.from(roomAfterReroll!.players.values())[0];
    // Update both queue[0] and currentCheckpoint (distinct JSON copies after Redis store)
    cpAfterReroll.lat = 18.6262;
    cpAfterReroll.lng = 73.8124;
    if (startRoomPlayer.checkpointQueue?.[0]) {
      startRoomPlayer.checkpointQueue[0].lat = 18.6262;
      startRoomPlayer.checkpointQueue[0].lng = 73.8124;
    }
    startRoomPlayer.lastCheckpointAt = Date.now() - 20_000;
    await store.saveRoom(roomAfterReroll!);

    await new Promise((resolve) => {
      socketClient.emit(
        'location_update',
        {
          roomId: acRoomId,
          coords: { lat: 18.6262, lng: 73.8124 },
          speed: 2.0,
          accuracy: 4.0,
          isMocked: false,
          stepDelta: 120,
          stepCounterActive: true,
        },
        resolve
      );
    });

    // Dark/covered lens frame must be rejected cleanly
    const darkReject: any = await new Promise((resolve) => {
      socketClient.emit(
        'submit_photo',
        {
          roomId: acRoomId,
          photoHash: 'hash_dark_1',
          meanLuma: 3.0,
          stdLuma: 1.0,
          isInAppCapture: true,
          stepDelta: 120,
          stepCounterActive: true,
        },
        resolve
      );
    });
    assert.strictEqual(darkReject.success, false);

    // Valid bright photo succeeds for CP #1 and dynamically generates ONLY CP #2
    const okCapture1: any = await new Promise((resolve) => {
      socketClient.emit(
        'submit_photo',
        {
          roomId: acRoomId,
          photoHash: 'hash_valid_unique_1',
          meanLuma: 128.0,
          stdLuma: 42.0,
          isInAppCapture: true,
          stepDelta: 120,
          stepCounterActive: true,
        },
        resolve
      );
    });
    assert.strictEqual(okCapture1.success, true);
    assert.strictEqual(okCapture1.total, 0);
    assert.strictEqual(okCapture1.remaining, -1);
    assert.strictEqual(okCapture1.completedCount, 1);
    assert.strictEqual(typeof okCapture1.rankedScore, 'number');
    assert.ok(okCapture1.rankedScore >= 100);
    assert.strictEqual(okCapture1.isFinished, false);
    assert.ok(okCapture1.nextTarget);
    assert.strictEqual(okCapture1.nextTarget.order, 2);
    assert.notStrictEqual(okCapture1.nextTarget.id, cpAfterReroll.id);

    // Move near CP #2 and try reusing exact same photoHash -> rejected!
    const roomCp2 = await store.getRoom(acRoomId);
    const pCp2 = Array.from(roomCp2!.players.values())[0];
    assert.strictEqual(pCp2.checkpointQueue?.length, 1);
    pCp2.currentCheckpoint!.lat = 18.6264;
    pCp2.currentCheckpoint!.lng = 73.8126;
    if (pCp2.checkpointQueue?.[0]) {
      pCp2.checkpointQueue[0].lat = 18.6264;
      pCp2.checkpointQueue[0].lng = 73.8126;
    }
    pCp2.lastUpdatedAt = Date.now() - 20_000;
    pCp2.lastCheckpointAt = Date.now() - 20_000;
    await store.saveRoom(roomCp2!);

    await new Promise((resolve) => {
      socketClient.emit(
        'location_update',
        {
          roomId: acRoomId,
          coords: { lat: 18.6264, lng: 73.8126 },
          speed: 2.2,
          accuracy: 4.0,
          isMocked: false,
          stepDelta: 240,
          stepCounterActive: true,
        },
        resolve
      );
    });

    const dupReject: any = await new Promise((resolve) => {
      socketClient.emit(
        'submit_photo',
        {
          roomId: acRoomId,
          photoHash: 'hash_valid_unique_1',
          meanLuma: 135.0,
          stdLuma: 38.0,
          isInAppCapture: true,
          stepDelta: 240,
          stepCounterActive: true,
        },
        resolve
      );
    });
    assert.strictEqual(dupReject.success, false);

    // Triggering mock GPS once latches disqualification permanently even after clearing isMocked!
    await new Promise((resolve) => {
      socketClient.emit(
        'location_update',
        {
          roomId: acRoomId,
          coords: { lat: 18.6264, lng: 73.8126 },
          speed: 1.5,
          isMocked: true,
        },
        resolve
      );
    });
    await new Promise((resolve) => {
      socketClient.emit(
        'location_update',
        {
          roomId: acRoomId,
          coords: { lat: 18.6264, lng: 73.8126 },
          speed: 1.5,
          isMocked: false, // Tries turning Mock Locations off
        },
        resolve
      );
    });

    const postMockSubmit: any = await new Promise((resolve) => {
      socketClient.emit(
        'submit_photo',
        {
          roomId: acRoomId,
          photoHash: 'hash_valid_unique_2',
          meanLuma: 130.0,
          stdLuma: 30.0,
          isInAppCapture: true,
          stepDelta: 240,
          stepCounterActive: true,
        },
        resolve
      );
    });
    assert.strictEqual(postMockSubmit.success, false);
    assert.strictEqual(
      Boolean(startRoomPlayer),
      true
    );
    stopSnapshotTimer(acRoomId);
  } finally {
    socketClient.disconnect();
    ioServer.close();
    httpServer.close();
  }

  console.log('All Waypoint Ranked mode server tests PASSED!');
  process.exit(0);
}

runRankedTests().catch((err) => {
  console.error('Ranked test failed:', err);
  process.exit(1);
});
