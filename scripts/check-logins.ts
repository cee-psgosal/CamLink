/**
 * Checks each configured camera's ONVIF login (read-only GetDeviceInformation). Prints JSON:
 *   [{"n":1,"host":"172.16.16.171","status":"ok"|"auth"|"offline"|"error","message":"…"}]
 * Used by start.ps1 to ask only for the passwords that are rejected. Never prints credentials.
 */
import { existsSync } from 'node:fs';
import { OnvifCameraService } from '../server/camera/OnvifCameraService.js';
import { loadConfig } from '../server/config.js';
import { CameraError } from '../server/onvif/errors.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const config = loadConfig();

const results = await Promise.all(
  config.cameras.map(async (cam, i) => {
    const service = new OnvifCameraService(cam, config.onvifTimeoutMs);
    try {
      await service.connect();
      await service.getDeviceInfo();
      return { n: i + 1, host: cam.host, status: 'ok', message: '' };
    } catch (err) {
      const code = err instanceof CameraError ? err.code : '';
      const status = code === 'CAMERA_AUTH' ? 'auth' : code === 'CAMERA_OFFLINE' || code === 'CAMERA_TIMEOUT' ? 'offline' : 'error';
      return { n: i + 1, host: cam.host, status, message: err instanceof Error ? err.message : String(err) };
    }
  }),
);
process.stdout.write(JSON.stringify(results));
