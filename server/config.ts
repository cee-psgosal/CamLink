import { z } from 'zod';

const envSchema = z.object({
  /** One IP, or a comma-separated list for several cameras (cam1, cam2, … in that order). */
  CAMERA_IP: z.string().trim().min(1),
  CAMERA_ONVIF_PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  CAMERA_USER: z.string().min(1),
  CAMERA_PASS: z.string().min(1),
  /** Display name; with several cameras, a comma-separated list (missing entries get "Camera N"). */
  CAMERA_NAME: z.string().trim().optional(),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3010),
  MEDIAMTX_API_URL: z.url().default('http://127.0.0.1:9997'),
  MEDIAMTX_WEBRTC_URL: z.url().default('http://127.0.0.1:8889'),
  RTSP_TRANSPORT: z.enum(['udp', 'tcp', 'automatic']).default('udp'),
  ONVIF_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(5000),
  HEALTH_INTERVAL_MS: z.coerce.number().int().min(1000).max(600_000).default(10_000),
});

export interface CameraConfig {
  id: string;
  name: string;
  host: string;
  onvifPort: number;
  username: string;
  password: string;
}

export interface AppConfig {
  cameras: CameraConfig[];
  server: { host: string; port: number };
  mediamtx: { apiUrl: string; webrtcUrl: string; rtspTransport: 'udp' | 'tcp' | 'automatic' };
  onvifTimeoutMs: number;
  healthIntervalMs: number;
}

const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;

/**
 * Parses env vars. Error messages name the offending variables but never echo their values.
 *
 * Several cameras: CAMERA_IP=ip1,ip2. Shared CAMERA_USER / CAMERA_PASS / CAMERA_ONVIF_PORT apply to all;
 * per-camera overrides use the 1-based index: CAMERA_2_PASS, CAMERA_2_USER, CAMERA_2_ONVIF_PORT, CAMERA_2_NAME.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const vars = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new Error(`Invalid or missing environment variables: ${vars.join(', ')} (see .env.example)`);
  }
  const e = parsed.data;
  const hosts = e.CAMERA_IP.split(',').map((h) => h.trim()).filter(Boolean);
  if (hosts.length === 0 || hosts.some((h) => !HOST_RE.test(h))) {
    throw new Error('Invalid environment variables: CAMERA_IP (expected an IP/hostname or a comma-separated list)');
  }
  const names = (e.CAMERA_NAME ?? '').split(',').map((n) => n.trim());

  const cameras = hosts.map((host, i): CameraConfig => {
    const n = i + 1;
    const own = (key: string) => {
      const v = env[`CAMERA_${n}_${key}`];
      return v !== undefined && v.trim() !== '' ? v : undefined;
    };
    const port = Number(own('ONVIF_PORT') ?? e.CAMERA_ONVIF_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid environment variables: CAMERA_${n}_ONVIF_PORT`);
    }
    return {
      id: `cam${n}`,
      name: own('NAME') ?? (names[i] || (hosts.length === 1 ? 'CP Plus camera' : `Camera ${n}`)),
      host,
      onvifPort: port,
      username: own('USER') ?? e.CAMERA_USER,
      password: own('PASS') ?? e.CAMERA_PASS,
    };
  });

  return {
    cameras,
    server: { host: e.HOST, port: e.PORT },
    mediamtx: {
      apiUrl: e.MEDIAMTX_API_URL,
      webrtcUrl: e.MEDIAMTX_WEBRTC_URL,
      rtspTransport: e.RTSP_TRANSPORT,
    },
    onvifTimeoutMs: e.ONVIF_TIMEOUT_MS,
    healthIntervalMs: e.HEALTH_INTERVAL_MS,
  };
}
