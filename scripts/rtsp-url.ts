/**
 * Prints each camera's current RTSP URLs (resolved via ONVIF) for debugging in VLC.
 * The password is NOT printed; VLC will prompt for it.
 *   npm run rtsp-url
 */
import { existsSync } from 'node:fs';
import { OnvifCameraService } from '../server/camera/OnvifCameraService.js';
import { loadConfig } from '../server/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const config = loadConfig();

for (const cam of config.cameras) {
  console.log(`\n${cam.id} - ${cam.name} (${cam.host})`);
  const service = new OnvifCameraService(cam, config.onvifTimeoutMs);
  try {
    await service.connect();
    for (const s of await service.resolveStreams()) {
      const u = new URL(s.rtspUri);
      u.username = encodeURIComponent(cam.username);
      const res = s.resolution ? `${s.resolution.width}x${s.resolution.height}` : '?';
      console.log(`  ${s.kind.padEnd(4)} ${s.profileToken} (${res})\n       ${u.toString()}`);
    }
  } catch (err) {
    console.log(`  error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
console.log('\nVLC: Media > Open Network Stream, paste a URL, enter the password when asked.');
console.log('These cameras stall on RTSP-over-TCP: keep "RTP over RTSP (TCP)" OFF in VLC (Input/Codecs).');
