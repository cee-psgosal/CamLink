import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import type { CameraService, EncoderView } from '../server/camera/CameraService.js';
import { applyEncoderChange } from '../server/camera/encoderValidation.js';
import { CameraSupervisor } from '../server/camera/supervisor.js';
import type { MediaMtxClient } from '../server/media/mediamtx.js';
import { CameraError } from '../server/onvif/errors.js';
import { parseProfiles, parseVideoEncoderOptions } from '../server/onvif/parse.js';
import { soapBody } from '../server/onvif/xml.js';
import { fixture } from './helpers.js';

const profiles = parseProfiles(soapBody(fixture('GetProfiles.xml')));
const options = parseVideoEncoderOptions(soapBody(fixture('GetVideoEncoderConfigurationOptions.main.xml')));
const views: EncoderView[] = profiles.map((p) => ({
  kind: p.token === 'PROFILE_459789929' ? 'main' : 'sub',
  profileToken: p.token,
  profileName: p.name,
  config: p.videoEncoder!,
  options,
}));

const ptzCalls: string[] = [];
const imaging = { brightness: 50 };
const rebooted: string[] = [];

const camera = {
  id: 'cam1',
  name: 'Test cam',
  ping: () => Promise.resolve({ utc: new Date(), dateTimeType: 'NTP', daylightSavings: false, timeZone: 'IST-5:30', approximate: false }),
  connect: () => Promise.resolve(),
  resolveStreams: () =>
    Promise.resolve([
      { kind: 'main', profileToken: 'PROFILE_459789929', profileName: 'Main', resolution: { width: 2304, height: 1296 }, rtspUri: 'rtsp://192.168.137.210:5543/tok/live/channel0' },
    ]),
  authenticatedRtspUri: (u: string) => u.replace('rtsp://', 'rtsp://admin:secret@'),
  getDeviceInfo: () => Promise.reject(new CameraError('CAMERA_TIMEOUT', 'Camera did not respond')),
  getEncoders: () => Promise.resolve(views),
  updateEncoder: (token: string, change: object) => {
    const v = views.find((x) => x.config.token === token);
    if (!v) return Promise.reject(new CameraError('NOT_FOUND', 'nope'));
    return Promise.resolve().then(() => applyEncoderChange(v.config, v.options, change));
  },
  getSnapshot: () => Promise.reject(new CameraError('CAMERA_UNSUPPORTED', 'no snapshots')),
  getImaging: () => Promise.resolve({ settings: { ...imaging }, options: { brightness: { min: 0, max: 100 } } }),
  setImaging: (c: { brightness?: number }) => {
    Object.assign(imaging, c);
    return Promise.resolve({ ...imaging });
  },
  resetImaging: () => {
    imaging.brightness = 50;
    return Promise.resolve({ ...imaging });
  },
  reboot: () => {
    rebooted.push('reboot');
    return Promise.resolve();
  },
  ptzSupported: () => true,
  ptzMove: (x: number, y: number) => {
    ptzCalls.push(`move ${x},${y}`);
    return Promise.resolve();
  },
  ptzStop: () => {
    ptzCalls.push('stop');
    return Promise.resolve();
  },
  getPresets: () => Promise.reject(new CameraError('CAMERA_UNSUPPORTED', 'GetPresets is not supported by this camera')),
} as unknown as CameraService;

const relay = {
  upsertPath: () => Promise.resolve(),
  getPathStatus: (name: string) => Promise.resolve({ name, ready: true, tracks: ['H264'], bytesReceived: 1, readers: 1 }),
} as unknown as MediaMtxClient;

let app: FastifyInstance;
/** Fake MediaMTX WHEP endpoint: records requests, answers like the real one. */
let fakeRelay: Server;
const relayCalls: string[] = [];

beforeAll(async () => {
  fakeRelay = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      relayCalls.push(`${req.method} ${req.url} ${req.headers['content-type'] ?? ''} ${body}`.trim());
      if (req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/sdp', Location: '/cam1_sub/whep/abc-123' });
        res.end('v=0 answer');
      } else {
        res.writeHead(200);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => fakeRelay.listen(0, '127.0.0.1', r));
  const port = (fakeRelay.address() as AddressInfo).port;

  const sup = new CameraSupervisor(camera, relay, { info: () => undefined, warn: () => undefined }, { intervalMs: 10_000 });
  await sup.tick();
  app = await buildApp({
    supervisors: new Map([['cam1', sup]]),
    mediamtx: { webrtcUrl: `http://127.0.0.1:${port}` },
  });
});
afterAll(async () => {
  await app.close();
  await new Promise((r) => fakeRelay.close(r));
});

describe('HTTP API', () => {
  it('lists cameras with health and never leaks RTSP credentials or URLs', async () => {
    const res = await app.inject('/api/cameras');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: 'cam1', health: { status: 'online' } }]);
    const streams = await app.inject('/api/cameras/cam1/streams');
    expect(streams.json()).toEqual([
      {
        kind: 'main',
        profileToken: 'PROFILE_459789929',
        profileName: 'Main',
        resolution: { width: 2304, height: 1296 },
        webrtcUrl: '/media/webrtc/cam1_main/whep',
      },
    ]);
    for (const body of [res.body, streams.body]) {
      expect(body).not.toContain('secret');
      expect(body).not.toContain('rtsp://');
    }
  });

  it('WHEP: forwards offers for configured cameras and rewrites the session Location', async () => {
    relayCalls.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/media/webrtc/cam1_sub/whep',
      headers: { 'content-type': 'application/sdp' },
      payload: 'v=0 offer',
    });
    expect(res.statusCode).toBe(201);
    expect(res.body).toBe('v=0 answer');
    expect(res.headers.location).toBe('/media/webrtc/cam1_sub/whep/abc-123');
    const del = await app.inject({ method: 'DELETE', url: '/media/webrtc/cam1_sub/whep/abc-123' });
    expect(del.statusCode).toBe(204);
    expect(relayCalls).toEqual(['POST /cam1_sub/whep application/sdp v=0 offer', 'DELETE /cam1_sub/whep/abc-123']);
  });

  it('WHEP: refuses anything that is not a configured camera stream', async () => {
    relayCalls.length = 0;
    const post = (url: string) =>
      app.inject({ method: 'POST', url, headers: { 'content-type': 'application/sdp' }, payload: 'v=0' });
    expect((await post('/media/webrtc/cam9_sub/whep')).statusCode).toBe(404); // unknown camera
    expect((await post('/media/webrtc/cam1_publish/whep')).statusCode).toBe(400); // not main/sub
    expect((await post('/media/webrtc/cam1_sub/whip')).statusCode).toBe(404); // publishing endpoint
    expect((await post('/media/webrtc/..%2Fv3%2Fconfig_sub/whep')).statusCode).toBe(400);
    expect(relayCalls).toEqual([]);
  });

  it('image controls: reads, validates and applies; reboot is accepted', async () => {
    expect((await app.inject('/api/cameras/cam1/imaging')).json()).toEqual({
      settings: { brightness: 50 },
      options: { brightness: { min: 0, max: 100 } },
    });
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/cameras/cam1/imaging', payload });
    expect((await put({ brightness: 150 })).statusCode).toBe(400);
    expect((await put({ exposure: 5 })).statusCode).toBe(400);
    const ok = await put({ brightness: 65 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ settings: { brightness: 65 } });
    const reset = await app.inject({ method: 'POST', url: '/api/cameras/cam1/imaging/reset' });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({ settings: { brightness: 50 } });
    const r = await app.inject({ method: 'POST', url: '/api/cameras/cam1/reboot' });
    expect(r.statusCode).toBe(202);
    expect(rebooted).toEqual(['reboot']);
  });

  it('maps camera errors to typed HTTP errors', async () => {
    const res = await app.inject('/api/cameras/cam1/info');
    expect(res.statusCode).toBe(504);
    expect(res.json()).toEqual({ error: { code: 'CAMERA_TIMEOUT', message: 'Camera did not respond' } });
    expect((await app.inject('/api/cameras/cam1/snapshot')).statusCode).toBe(501);
    expect((await app.inject('/api/cameras/nope/health')).statusCode).toBe(404);
  });

  it('returns encoder configs with camera-reported options', async () => {
    const res = await app.inject('/api/cameras/cam1/encoders');
    const main = res.json<{ kind: string; options: { bitrateRange: unknown } }[]>().find((v) => v.kind === 'main');
    expect(main?.options.bitrateRange).toEqual({ min: 256, max: 4096 });
  });

  it('PTZ: validates move vectors and forwards move/stop', async () => {
    const post = (url: string, payload?: object) =>
      app.inject({ method: 'POST', url: `/api/cameras/cam1/ptz/${url}`, ...(payload ? { payload } : {}) });
    expect((await app.inject('/api/cameras/cam1/ptz')).json()).toEqual({ supported: true });
    expect((await post('move', { x: 2, y: 0 })).statusCode).toBe(400);
    expect((await post('move', { x: 0.5 })).statusCode).toBe(400);
    expect((await post('move', { x: 0.5, y: -0.5, z: 1 })).statusCode).toBe(400);
    expect((await post('move', { x: 0.5, y: -0.5 })).statusCode).toBe(204);
    expect((await post('stop')).statusCode).toBe(204);
    expect(ptzCalls).toEqual(['move 0.5,-0.5', 'stop']);
    expect((await app.inject('/api/cameras/cam1/ptz/presets')).statusCode).toBe(501);
    expect((await post('presets', { name: '<script>' })).statusCode).toBe(400);
  });

  it('validates encoder updates (schema and camera options)', async () => {
    const put = (body: unknown) =>
      app.inject({ method: 'PUT', url: '/api/cameras/cam1/encoders/VEC_1', payload: body as object });
    expect((await put({ frameRateLimit: 'fast' })).statusCode).toBe(400);
    expect((await put({ unknown: 1 })).statusCode).toBe(400);
    expect((await put({})).statusCode).toBe(400);
    const outOfRange = await put({ frameRateLimit: 60 });
    expect(outOfRange.statusCode).toBe(400);
    expect(outOfRange.json()).toMatchObject({ error: { code: 'VALIDATION', details: { problems: { frameRateLimit: 'must be between 1 and 25' } } } });
    const ok = await put({ width: 1280, height: 720, frameRateLimit: 12 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ resolution: { width: 1280, height: 720 }, frameRateLimit: 12 });
  });
});
