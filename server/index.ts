import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { OnvifCameraService } from './camera/OnvifCameraService.js';
import { CameraSupervisor } from './camera/supervisor.js';
import { loadConfig } from './config.js';
import { MediaMtxClient } from './media/mediamtx.js';

// Load .env if present (real environment variables take precedence).
if (existsSync('.env')) process.loadEnvFile('.env');

const config = loadConfig();

const relay = new MediaMtxClient(config.mediamtx.apiUrl, fetch, config.mediamtx.rtspTransport);
const supervisors = new Map<string, CameraSupervisor>();

// Runs as dist/server/index.js; the built dashboard is dist/web.
const app = await buildApp({
  supervisors,
  mediamtx: config.mediamtx,
  webDir: fileURLToPath(new URL('../web/', import.meta.url)),
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  },
});

// One ONVIF client + supervisor (health, reconnect, relay paths camN_main/camN_sub) per camera.
for (const cam of config.cameras) {
  const service = new OnvifCameraService(cam, config.onvifTimeoutMs);
  supervisors.set(cam.id, new CameraSupervisor(service, relay, app.log, { intervalMs: config.healthIntervalMs }));
}
app.log.info({ cameras: config.cameras.map((c) => ({ id: c.id, host: c.host, name: c.name })) }, 'cameras configured');

await app.listen({ host: config.server.host, port: config.server.port });
for (const s of supervisors.values()) s.start();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    for (const s of supervisors.values()) s.stop();
    void app.close().then(() => process.exit(0));
  });
}
