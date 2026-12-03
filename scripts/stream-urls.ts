/**
 * Prints one camera's current RTSP URLs (resolved via ONVIF, no credentials) as JSON:
 *   {"main":"rtsp://…/channel0","sub":"rtsp://…/channel1"}
 * usage: tsx scripts/stream-urls.ts [cameraNumber=1]   (used by view.ps1)
 */
import { existsSync } from 'node:fs';
import { OnvifCameraService } from '../server/camera/OnvifCameraService.js';
import { loadConfig } from '../server/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const config = loadConfig();
const n = Number(process.argv[2] ?? '1');
const cam = config.cameras[n - 1];

if (!cam) {
  process.stderr.write(`No camera ${n} configured (CAMERA_IP lists ${config.cameras.length})\n`);
  process.exitCode = 1;
} else {
  try {
    const service = new OnvifCameraService(cam, config.onvifTimeoutMs);
    await service.connect();
    const out: Record<string, string> = {};
    for (const s of await service.resolveStreams()) out[s.kind] = s.rtspUri;
    process.stdout.write(JSON.stringify(out));
  } catch (err) {
    process.stderr.write((err instanceof Error ? err.message : String(err)) + '\n');
    process.exitCode = 1;
  }
}
