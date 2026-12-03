import { describe, expect, it } from 'vitest';
import type { CameraService, ResolvedStream } from '../server/camera/CameraService.js';
import { backoffDelay, CameraSupervisor } from '../server/camera/supervisor.js';
import type { MediaMtxClient, PathStatus } from '../server/media/mediamtx.js';
import { CameraError } from '../server/onvif/errors.js';

const silent = { info: () => undefined, warn: () => undefined };

function fakes() {
  const state = {
    online: true,
    authFail: false,
    token: 'tokA',
    resolveCount: 0,
    ready: true,
    readers: 0,
    missing: false,
    upserts: [] as [string, string][],
  };
  const camera = {
    id: 'cam1',
    name: 'Test',
    ping: () => {
      if (!state.online) return Promise.reject(new CameraError('CAMERA_OFFLINE', 'unreachable'));
      if (state.authFail) return Promise.reject(new CameraError('CAMERA_AUTH', 'bad creds', { skewSeconds: 400 }));
      return Promise.resolve({ utc: new Date(), dateTimeType: 'NTP', daylightSavings: false, timeZone: undefined, approximate: false });
    },
    connect: () => Promise.resolve(),
    resolveStreams: (): Promise<ResolvedStream[]> => {
      state.resolveCount += 1;
      return Promise.resolve([
        { kind: 'main', profileToken: 'P1', profileName: 'Main', resolution: undefined, rtspUri: `rtsp://cam:5543/${state.token}/live/channel0` },
        { kind: 'sub', profileToken: 'P2', profileName: 'Sub', resolution: undefined, rtspUri: `rtsp://cam:5543/${state.token}/live/channel1` },
      ]);
    },
    authenticatedRtspUri: (u: string) => u.replace('rtsp://', 'rtsp://admin:secret@'),
  } as unknown as CameraService;
  const relay = {
    upsertPath: (name: string, source: string) => {
      state.upserts.push([name, source]);
      return Promise.resolve();
    },
    getPathStatus: (name: string): Promise<PathStatus | null> =>
      Promise.resolve(
        state.missing ? null : { name, ready: state.ready, tracks: state.ready ? ['H264'] : [], bytesReceived: 10, readers: state.readers },
      ),
  } as unknown as MediaMtxClient;
  const sup = new CameraSupervisor(camera, relay, silent, { intervalMs: 10_000, staleChecks: 2, random: () => 0.5 });
  return { sup, state };
}

describe('backoffDelay', () => {
  it('doubles up to the cap', () => {
    const mid = () => 0.5; // jitter factor 1.0
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(n, 2000, 60_000, mid))).toEqual([
      2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000,
    ]);
  });
  it('applies ±20 % jitter but never exceeds the cap', () => {
    expect(backoffDelay(1, 1000, 60_000, () => 0)).toBe(800);
    expect(backoffDelay(1, 1000, 60_000, () => 1)).toBe(1200);
    expect(backoffDelay(10, 1000, 5000, () => 1)).toBe(5000);
  });
});

describe('CameraSupervisor', () => {
  it('resolves streams and registers relay paths with credentials only on the relay side', async () => {
    const { sup, state } = fakes();
    expect(await sup.tick()).toBe(10_000);
    const h = sup.health();
    expect(h.status).toBe('online');
    expect(h.streams.map((s) => [s.path, s.ready])).toEqual([
      ['cam1_main', true],
      ['cam1_sub', true],
    ]);
    expect(state.upserts[0]).toEqual(['cam1_main', 'rtsp://admin:secret@cam:5543/tokA/live/channel0']);
    expect(JSON.stringify(h)).not.toContain('secret');
  });

  it('backs off while offline and re-resolves on reconnect', async () => {
    const { sup, state } = fakes();
    await sup.tick();
    state.online = false;
    expect(await sup.tick()).toBe(2000);
    expect(await sup.tick()).toBe(4000);
    expect(sup.health().status).toBe('offline');
    expect(sup.health().lastError?.code).toBe('CAMERA_OFFLINE');

    state.online = true;
    state.token = 'tokB'; // token changed while the camera was away (reset / password change)
    await sup.tick();
    expect(sup.health().status).toBe('online');
    expect(state.resolveCount).toBe(2);
    expect(state.upserts.at(-1)?.[1]).toContain('/tokB/');
  });

  it('surfaces auth errors (with skew) as auth_error', async () => {
    const { sup, state } = fakes();
    state.authFail = true;
    await sup.tick();
    expect(sup.health().status).toBe('auth_error');
    expect(sup.health().lastError?.details).toEqual({ skewSeconds: 400 });
  });

  it('treats an idle on-demand path (no viewers) as healthy', async () => {
    const { sup, state } = fakes();
    await sup.tick();
    state.ready = false;
    for (let i = 0; i < 5; i++) await sup.tick();
    expect(state.resolveCount).toBe(1);
  });

  it('re-registers when MediaMTX lost the paths (e.g. relay restarted)', async () => {
    const { sup, state } = fakes();
    await sup.tick();
    state.missing = true;
    await sup.tick();
    await sup.tick();
    state.missing = false;
    await sup.tick();
    expect(state.upserts).toHaveLength(4); // 2 initial + 2 re-registered
  });

  it('re-resolves URIs when viewers are waiting but the relay cannot pull', async () => {
    const { sup, state } = fakes();
    await sup.tick();
    state.ready = false;
    state.readers = 1;
    state.token = 'tokC';
    await sup.tick();
    await sup.tick(); // 2nd not-ready check -> marks for re-resolve
    await sup.tick();
    expect(state.resolveCount).toBe(2);
    expect(state.upserts.at(-1)?.[1]).toContain('/tokC/');
  });
});
