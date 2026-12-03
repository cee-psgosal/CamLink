/**
 * Read-only checks against the real camera(s). Skipped unless CAMERA_IP is set:
 *   npm run test:integration      (loads .env)
 * Runs once per camera listed in CAMERA_IP. It does NOT change time, encoder or PTZ state.
 */
import { describe, expect, it } from 'vitest';
import { OnvifCameraService } from '../server/camera/OnvifCameraService.js';
import { loadConfig } from '../server/config.js';

const enabled = Boolean(process.env.CAMERA_IP);
const cfg = enabled ? loadConfig() : undefined;

describe.skipIf(!enabled)('live cameras (read-only)', () => {
  it.each(cfg?.cameras ?? [])('$id ($host): device info, time, streams, encoders', { timeout: 30_000 }, async (c) => {
    const cam = new OnvifCameraService(c, cfg!.onvifTimeoutMs);
    await cam.connect();

    const info = await cam.getDeviceInfo();
    expect(info.model).not.toBe('');

    const time = await cam.getTime();
    expect(Math.abs(time.utc.getTime() - Date.now())).toBeLessThan(365 * 24 * 3600 * 1000);

    const streams = await cam.resolveStreams();
    expect(streams.find((s) => s.kind === 'main')?.rtspUri).toMatch(/^rtsp:\/\//);

    const encoders = await cam.getEncoders();
    expect(encoders.length).toBeGreaterThan(0);
  });
});
