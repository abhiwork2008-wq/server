import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'http';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as ClientSocket } from 'socket.io-client';
import { RedisRoomStore } from './services/roomStore';
import { registerSocketHandlers, stopSnapshotTimer } from './socket/gameSocket';
import { GameMode, PlayerRole, PlayerState, RoomStatus } from './types/game.types';
import { 
  calculateHaversineDistanceMeters,
  chainCheckpointsWithMomentum,
  generateRandomGeofenceCoordinates, 
  generatePublicRoadCheckpoints,
  generatePublicRoadWaypointsFallback,
  generateRankedProgressiveCheckpoints,
  isPointInPolygon,
  shuffleArray 
} from './utils/haversine';
import RedisMock from 'ioredis-mock';

describe('Waypoint Dash (Photo Hunt) Server Logic', () => {
  const mockRedis = new RedisMock();
  const store = new RedisRoomStore(mockRedis as any);

  it('generates random geofence coordinates within bounds', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const radius = 500;
    const count = 5;
    const coords = generateRandomGeofenceCoordinates(center, radius, count);

    assert.strictEqual(coords.length, count);
    coords.forEach((c, idx) => {
      assert.strictEqual(c.order, idx + 1);
      assert.ok(c.lat >= -90 && c.lat <= 90);
      assert.ok(c.lng >= -180 && c.lng <= 180);
      assert.ok(c.id.startsWith('cp_'));
    });
  });

  it('shuffles coordinates independently per player', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const master = generateRandomGeofenceCoordinates(center, 500, 10);

    const player1Route = shuffleArray(master);
    const player2Route = shuffleArray(master);

    assert.strictEqual(player1Route.length, 10);
    assert.strictEqual(player2Route.length, 10);
    // Over 10 items, identical order is 1 in 10! = 3.6 million chance
    const isDifferentOrder = player1Route.some((cp, idx) => cp.id !== player2Route[idx].id);
    assert.ok(isDifferentOrder, 'Player routes should be shuffled independently');
  });

  it('handles room store updateGameMode for WAYPOINT_DASH', async () => {
    const roomId = 'DASH01';
    await store.saveRoom({
      roomId,
      hostId: 'host_01',
      status: RoomStatus.LOBBY,
      config: {
        roundDurationSec: 1800,
        headStartSec: 0,
        pingIntervalSec: 120,
        speedLimitMps: 6.7,
        geofenceRadiusMeters: 600,
        geofenceCenter: { lat: 18.62, lng: 73.81 },
      },
      players: new Map([
        ['sock_1', {
          socketId: 'sock_1',
          userId: 'user_1',
          displayName: 'Runner1',
          role: PlayerRole.NONE,
          state: PlayerState.ACTIVE,
        }],
        ['sock_2', {
          socketId: 'sock_2',
          userId: 'user_2',
          displayName: 'Runner2',
          role: PlayerRole.NONE,
          state: PlayerState.ACTIVE,
        }],
      ]),
      createdAt: Date.now(),
    });

    const updated = await store.updateGameMode(roomId, GameMode.WAYPOINT_DASH, 7, 'FIRST_TO_FINISH');
    assert.ok(updated);
    assert.strictEqual(updated.config.mode, GameMode.WAYPOINT_DASH);
    assert.strictEqual(updated.config.total_checkpoints, 7);
    assert.strictEqual(updated.config.win_condition, 'FIRST_TO_FINISH');

    const fetched = await store.getRoom(roomId);
    assert.strictEqual(fetched?.config.mode, GameMode.WAYPOINT_DASH);
    assert.strictEqual(fetched?.config.total_checkpoints, 7);
  });

  it('generates public road and civic place checkpoints with meaningful names', async () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const radius = 500;
    const count = 5;
    const points = await generatePublicRoadCheckpoints(center, radius, count);

    assert.strictEqual(points.length, count);
    points.forEach((pt, idx) => {
      assert.strictEqual(pt.order, idx + 1);
      assert.ok(pt.name && pt.name.length > 0, 'Should have public place/road name');
      assert.ok(pt.lat >= -90 && pt.lat <= 90);
      assert.ok(pt.lng >= -180 && pt.lng <= 180);
    });
  });

  it('preserves identical order when route randomization is disabled', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const master = generatePublicRoadWaypointsFallback(center, 500, 6);

    // If shuffle_routes === false, both players get identical order
    const p1Route = master.map((cp, idx) => ({ ...cp, order: idx + 1 }));
    const p2Route = master.map((cp, idx) => ({ ...cp, order: idx + 1 }));

    assert.deepStrictEqual(p1Route.map(r => r.id), p2Route.map(r => r.id));
  });

  it('randomizes fallback waypoint layouts across runs while keeping >= 38m spacing', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const run1 = generatePublicRoadWaypointsFallback(center, 500, 6);
    const run2 = generatePublicRoadWaypointsFallback(center, 500, 6);

    assert.strictEqual(run1.length, 6);
    assert.strictEqual(run2.length, 6);

    // Layouts should differ genuinely between runs (not a fixed pinwheel)
    const differs = run1.some(
      (cp, idx) => Math.abs(cp.lat - run2[idx].lat) > 0.0001 || Math.abs(cp.lng - run2[idx].lng) > 0.0001
    );
    assert.ok(differs, 'Fallback runs should not repeat deterministic coordinates');

    for (let i = 0; i < run1.length; i++) {
      const distCenter = calculateHaversineDistanceMeters(center, run1[i]);
      assert.ok(distCenter <= 500 * 0.85, `Expected within safe radius, got ${distCenter}`);
      for (let j = i + 1; j < run1.length; j++) {
        const sep = calculateHaversineDistanceMeters(run1[i], run1[j]);
        assert.ok(sep >= 38.0, `Expected >= 38m separation, got ${sep}`);
      }
    }
  });

  it('strictly constrains polygon-mode checkpoints inside concave polygon boundaries', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    // L-shaped concave polygon
    const lPolygon = [
      { lat: 18.6200, lng: 73.8060 },
      { lat: 18.6320, lng: 73.8060 },
      { lat: 18.6320, lng: 73.8100 },
      { lat: 18.6240, lng: 73.8100 },
      { lat: 18.6240, lng: 73.8180 },
      { lat: 18.6200, lng: 73.8180 },
    ];

    const pts = generatePublicRoadWaypointsFallback(center, 900, 8, {
      polygonPoints: lPolygon,
      startCoords: { lat: 18.6220, lng: 73.8080 },
    });

    assert.strictEqual(pts.length, 8);
    for (const pt of pts) {
      assert.ok(
        isPointInPolygon({ lat: pt.lat, lng: pt.lng }, lPolygon),
        `Checkpoint (${pt.lat}, ${pt.lng}) escaped L-shaped polygon!`
      );
    }
  });

  it('chains checkpoints with Opening Hook (#1) and preserves all targets', () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const candidates = [
      { id: 'far', order: 1, lat: 18.6330, lng: 73.8122, weight: 1.0 },   // ~778m
      { id: 'hook', order: 2, lat: 18.6273, lng: 73.8122, weight: 3.5 },  // ~145m park
      { id: 'mid1', order: 3, lat: 18.6290, lng: 73.8135, weight: 2.0 },
      { id: 'mid2', order: 4, lat: 18.6305, lng: 73.8150, weight: 1.0 },
    ];
    const chained = chainCheckpointsWithMomentum(candidates, {
      startCoords: center,
      radiusMeters: 900,
    });

    assert.strictEqual(chained.length, 4);
    assert.notStrictEqual(chained[0].id, 'far', 'Opening Hook should avoid placing the farthest point first');
  });

  it('generates 15 progressive Ranked checkpoints tailored by Daily Protocol', async () => {
    const center = { lat: 18.6260, lng: 73.8122 };
    const blitz = await generateRankedProgressiveCheckpoints(center, 1000, 15, {
      protocolCode: 'BLITZ_SURGE',
      startCoords: center,
    });
    const stride = await generateRankedProgressiveCheckpoints(center, 1000, 15, {
      protocolCode: 'STRIDE_PROTOCOL',
      startCoords: center,
    });

    assert.strictEqual(blitz.length, 15);
    assert.strictEqual(stride.length, 15);
    blitz.forEach((cp, idx) => assert.strictEqual(cp.order, idx + 1));

    const avgDist = (list: typeof blitz, from: number, to: number) => {
      const slice = list.slice(from, to);
      return slice.reduce((acc, cp) => acc + calculateHaversineDistanceMeters(center, cp), 0) / slice.length;
    };

    assert.ok(
      avgDist(stride, 0, 4) < avgDist(stride, 10, 15),
      'Ranked Tier 1 warmup should average closer than Tier 3 extraction'
    );
  });

  it('supports FREE_ROAM endless replenishment and +30s checkpoint time bonus over socket', async () => {
    const app = express();
    const httpServer = http.createServer(app);
    const ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
    const localStore = new RedisRoomStore(new RedisMock() as any);
    registerSocketHandlers(ioServer, localStore);

    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    const address = httpServer.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}`;

    const client = ClientSocket(url, { transports: ['websocket'], forceNew: true });
    await new Promise<void>((resolve, reject) => {
      client.on('connect', () => resolve());
      client.on('connect_error', reject);
    });

    try {
      // 1. FREE_ROAM room: unlimited checkpoints & time, auto-replenishes queue
      const createFreeRoam: any = await new Promise((resolve) => {
        client.emit(
          'create_room',
          {
            userId: 'free_roam_user',
            displayName: 'Roamer',
            config: {
              mode: 'WAYPOINT_DASH',
              winCondition: 'FREE_ROAM',
              isFreeRoam: true,
              isSinglePlayer: true,
              geofenceRadiusMeters: 600,
              geofenceCenter: { lat: 18.6260, lng: 73.8122 },
            },
          },
          resolve
        );
      });

      assert.strictEqual(createFreeRoam.success, true);
      const frRoomId = createFreeRoam.roomId;
      assert.strictEqual(createFreeRoam.room.config.winCondition, 'FREE_ROAM');
      assert.strictEqual(createFreeRoam.room.config.totalCheckpoints, 0);
      assert.strictEqual(createFreeRoam.room.config.roundDurationSec, 0);

      const startFreeRoam: any = await new Promise((resolve) => {
        client.emit('start_game', { roomId: frRoomId }, resolve);
      });
      assert.strictEqual(startFreeRoam.success, true);

      // Submit 7 captures in a row -> initial batch is 8, so replenishment triggers cleanly and never ends match
      for (let step = 0; step < 7; step++) {
        const roomNow = await localStore.getRoom(frRoomId);
        const sockPlayer = Array.from(roomNow!.players.values())[0];
        const target = sockPlayer.currentCheckpoint!;
        assert.ok(target, `Expected active target at step ${step + 1}`);

        const snapRes: any = await new Promise((resolve) => {
          client.emit(
            'submit_photo',
            { roomId: frRoomId, coords: { lat: target.lat, lng: target.lng } },
            resolve
          );
        });
        assert.strictEqual(snapRes.success, true);
        assert.strictEqual(snapRes.isFreeRoam, true);
        assert.strictEqual(snapRes.isFinished, false);
        assert.ok(snapRes.nextTarget, 'Free Roam must always serve a next target');
      }

      const roomAfterFr = await localStore.getRoom(frRoomId);
      assert.strictEqual(roomAfterFr?.status, RoomStatus.ACTIVE);
      const frPlayer = Array.from(roomAfterFr!.players.values())[0];
      assert.strictEqual(frPlayer.completedCheckpoints?.length, 7);
      assert.ok((frPlayer.checkpointQueue?.length ?? 0) >= 3, 'Queue should have replenished beyond initial 8');
      stopSnapshotTimer(frRoomId);

      // 2. TIME_LIMIT with +30s time bonus per checkpoint
      const createTimed: any = await new Promise((resolve) => {
        client.emit(
          'create_room',
          {
            userId: 'timed_bonus_user',
            displayName: 'Sprinter',
            config: {
              mode: 'WAYPOINT_DASH',
              winCondition: 'TIME_LIMIT',
              isSinglePlayer: true,
              roundDurationSec: 300,
              totalCheckpoints: 5,
              checkpointTimeBonusSec: 30,
              geofenceRadiusMeters: 500,
              geofenceCenter: { lat: 18.6260, lng: 73.8122 },
            },
          },
          resolve
        );
      });

      assert.strictEqual(createTimed.success, true);
      const timedRoomId = createTimed.roomId;
      assert.strictEqual(createTimed.room.config.checkpointTimeBonusSec, 30);

      await new Promise((resolve) => {
        client.emit('start_game', { roomId: timedRoomId }, resolve);
      });

      const timedRoomBefore = await localStore.getRoom(timedRoomId);
      const timedTarget = Array.from(timedRoomBefore!.players.values())[0].currentCheckpoint!;
      const snapTimed: any = await new Promise((resolve) => {
        client.emit(
          'submit_photo',
          { roomId: timedRoomId, coords: { lat: timedTarget.lat, lng: timedTarget.lng } },
          resolve
        );
      });
      assert.strictEqual(snapTimed.success, true);
      assert.strictEqual(snapTimed.timeBonusSec, 30);

      const timedRoomAfter = await localStore.getRoom(timedRoomId);
      const timedPlayer = Array.from(timedRoomAfter!.players.values())[0];
      assert.strictEqual(timedPlayer.bonusTimeSec, 30);
      stopSnapshotTimer(timedRoomId);
    } finally {
      client.disconnect();
      ioServer.close();
      httpServer.close();
    }
  });
});

