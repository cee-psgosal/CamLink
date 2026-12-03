import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { z } from 'zod';
import type {
  ApiError,
  CameraSummaryDto,
  DeviceInfoDto,
  EncoderConfigDto,
  EncoderViewDto,
  ImagingDto,
  PtzInfoDto,
  PtzPresetDto,
  StreamDto,
  TimeStatusDto,
} from '../shared/api-types.js';
import type { EncoderView } from './camera/CameraService.js';
import { pathName, type CameraSupervisor } from './camera/supervisor.js';
import { CameraError, httpStatusFor } from './onvif/errors.js';
import type { CameraDateTime, VideoEncoderConfiguration } from './onvif/types.js';

export interface AppDeps {
  supervisors: Map<string, CameraSupervisor>;
  mediamtx: { webrtcUrl: string };
  /** Directory with the built web UI; served when it exists. */
  webDir?: string;
  logger?: FastifyServerOptions['logger'];
}

const idParams = z.object({ id: z.string().regex(/^[\w-]{1,64}$/) });
const encoderParams = idParams.extend({ token: z.string().min(1).max(128) });
const kindQuery = z.object({ stream: z.enum(['main', 'sub']).default('main') });
const encoderBody = z
  .object({
    width: z.number().int().positive().max(16_384),
    height: z.number().int().positive().max(16_384),
    frameRateLimit: z.number().int().positive().max(1000),
    bitrateLimit: z.number().int().positive().max(1_000_000),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'No settings to change' });
const ptzMoveBody = z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }).strict();
const presetParams = idParams.extend({ preset: z.string().min(1).max(64) });
const presetBody = z.object({ name: z.string().trim().min(1).max(32).regex(/^[\w .-]+$/, 'letters, digits, space, _ . -') }).strict();
const imagingBody = z
  .object({
    brightness: z.number().min(0).max(100),
    colorSaturation: z.number().min(0).max(100),
    contrast: z.number().min(0).max(100),
    sharpness: z.number().min(0).max(100),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'No settings to change' });
const whepParams = z.object({ path: z.string().regex(/^[\w-]{1,64}_(main|sub)$/) });
const sessionParams = z.object({ session: z.string().regex(/^[\w-]{1,128}$/) });

function timeDto(dt: CameraDateTime): TimeStatusDto {
  const server = new Date();
  return {
    cameraUtc: dt.utc.toISOString(),
    serverUtc: server.toISOString(),
    skewSeconds: Math.round((dt.utc.getTime() - server.getTime()) / 1000),
    dateTimeType: dt.dateTimeType,
    timeZone: dt.timeZone ?? null,
    daylightSavings: dt.daylightSavings,
    approximate: dt.approximate,
  };
}

function configDto(c: VideoEncoderConfiguration): EncoderConfigDto {
  return {
    token: c.token,
    name: c.name,
    encoding: c.encoding,
    resolution: c.resolution,
    frameRateLimit: c.frameRateLimit,
    bitrateLimit: c.bitrateLimit,
    quality: c.quality,
    govLength: c.govLength ?? null,
  };
}

function encoderViewDto(v: EncoderView): EncoderViewDto {
  const enc = v.options?.encodings.find((e) => e.encoding === v.config.encoding);
  return {
    kind: v.kind ?? null,
    profileToken: v.profileToken,
    profileName: v.profileName,
    config: configDto(v.config),
    options: enc
      ? {
          encoding: enc.encoding,
          resolutions: enc.resolutions,
          frameRateRange: enc.frameRateRange ?? null,
          bitrateRange: enc.bitrateRange ?? null,
        }
      : null,
  };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof CameraError) {
      const body: ApiError = { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
      return reply.status(httpStatusFor(err.code)).send(body);
    }
    if (err instanceof z.ZodError) {
      const body: ApiError = {
        error: { code: 'VALIDATION', message: 'Invalid request', details: { issues: z.flattenError(err) } },
      };
      return reply.status(400).send(body);
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: 'BAD_REQUEST', message: (err as Error).message } } satisfies ApiError);
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' } } satisfies ApiError);
  });

  const supervisor = (params: unknown): CameraSupervisor => {
    const { id } = idParams.parse(params);
    const s = deps.supervisors.get(id);
    if (!s) throw new CameraError('NOT_FOUND', `Unknown camera "${id}"`);
    return s;
  };

  app.get('/api/cameras', (): CameraSummaryDto[] =>
    [...deps.supervisors.values()].map((s) => ({ id: s.camera.id, name: s.camera.name, health: s.health() })),
  );

  app.get('/api/cameras/:id/health', (req) => supervisor(req.params).health());

  app.get('/api/cameras/:id/info', async (req): Promise<DeviceInfoDto> => supervisor(req.params).camera.getDeviceInfo());

  app.get('/api/cameras/:id/time', async (req): Promise<TimeStatusDto> => timeDto(await supervisor(req.params).camera.getTime()));

  app.post('/api/cameras/:id/time/sync', async (req): Promise<TimeStatusDto> =>
    timeDto(await supervisor(req.params).camera.syncTime()),
  );

  app.get('/api/cameras/:id/streams', (req): StreamDto[] => {
    const s = supervisor(req.params);
    return s.getStreams().map((st) => {
      const path = pathName(s.camera.id, st.kind);
      return {
        kind: st.kind,
        profileToken: st.profileToken,
        profileName: st.profileName,
        resolution: st.resolution ?? null,
        webrtcUrl: `/media/webrtc/${path}/whep`,
      };
    });
  });

  app.get('/api/cameras/:id/encoders', async (req): Promise<EncoderViewDto[]> =>
    (await supervisor(req.params).camera.getEncoders()).map(encoderViewDto),
  );

  app.put('/api/cameras/:id/encoders/:token', async (req): Promise<EncoderConfigDto> => {
    const { token } = encoderParams.parse(req.params);
    const s = supervisor(req.params);
    const change = encoderBody.parse(req.body);
    const updated = await s.camera.updateEncoder(token, change);
    // Encoder changes restart the camera's RTSP session; re-resolve and re-register.
    void s.refresh().catch(() => undefined);
    return configDto(updated);
  });

  app.get('/api/cameras/:id/snapshot', async (req, reply) => {
    const { stream } = kindQuery.parse(req.query);
    const snap = await supervisor(req.params).camera.getSnapshot(stream);
    return reply.header('Cache-Control', 'no-store').type(snap.contentType).send(snap.data);
  });

  // ---------- Image controls / maintenance ----------
  app.get('/api/cameras/:id/imaging', async (req): Promise<ImagingDto> => supervisor(req.params).camera.getImaging());

  app.put('/api/cameras/:id/imaging', async (req): Promise<ImagingDto> => {
    const s = supervisor(req.params);
    const change = imagingBody.parse(req.body);
    await s.camera.setImaging(change);
    return s.camera.getImaging();
  });

  app.post('/api/cameras/:id/imaging/reset', async (req): Promise<ImagingDto> => {
    const s = supervisor(req.params);
    await s.camera.resetImaging();
    return s.camera.getImaging();
  });

  app.post('/api/cameras/:id/reboot', async (req, reply) => {
    const s = supervisor(req.params);
    await s.camera.reboot();
    // The camera drops off for ~30-60 s; the supervisor notices and reconnects (re-resolving streams).
    void s.refresh().catch(() => undefined);
    return reply.status(202).send({ status: 'rebooting' });
  });

  // ---------- PTZ ----------
  app.get('/api/cameras/:id/ptz', (req): PtzInfoDto => ({ supported: supervisor(req.params).camera.ptzSupported() }));

  app.post('/api/cameras/:id/ptz/move', async (req, reply) => {
    const { x, y } = ptzMoveBody.parse(req.body);
    await supervisor(req.params).camera.ptzMove(x, y);
    return reply.status(204).send();
  });

  app.post('/api/cameras/:id/ptz/stop', async (req, reply) => {
    await supervisor(req.params).camera.ptzStop();
    return reply.status(204).send();
  });

  app.post('/api/cameras/:id/ptz/home', async (req, reply) => {
    await supervisor(req.params).camera.ptzHome();
    return reply.status(204).send();
  });

  app.get('/api/cameras/:id/ptz/presets', async (req): Promise<PtzPresetDto[]> =>
    supervisor(req.params).camera.getPresets(),
  );

  app.post('/api/cameras/:id/ptz/presets', async (req): Promise<PtzPresetDto> => {
    const { name } = presetBody.parse(req.body);
    const token = await supervisor(req.params).camera.savePreset(name);
    return { token, name };
  });

  app.post('/api/cameras/:id/ptz/presets/:preset/goto', async (req, reply) => {
    const { preset } = presetParams.parse(req.params);
    await supervisor(req.params).camera.gotoPreset(preset);
    return reply.status(204).send();
  });

  app.delete('/api/cameras/:id/ptz/presets/:preset', async (req, reply) => {
    const { preset } = presetParams.parse(req.params);
    await supervisor(req.params).camera.removePreset(preset);
    return reply.status(204).send();
  });

  // ---------- WebRTC (WHEP) signalling, same-origin, to the local MediaMTX ----------
  // Only playback of configured camera paths is forwarded; MediaMTX itself listens on 127.0.0.1
  // and denies publishing (mediamtx.yml), so this is not a general-purpose proxy.
  const relayBase = deps.mediamtx.webrtcUrl.replace(/\/+$/, '');
  const relayPath = (params: unknown): string => {
    const { path } = whepParams.parse(params);
    const id = path.slice(0, path.lastIndexOf('_'));
    if (!deps.supervisors.has(id)) throw new CameraError('NOT_FOUND', `Unknown stream "${path}"`);
    return path;
  };
  app.addContentTypeParser('application/sdp', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.post('/media/webrtc/:path/whep', async (req, reply) => {
    const path = relayPath(req.params);
    let res: Response;
    try {
      res = await fetch(`${relayBase}/${path}/whep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: typeof req.body === 'string' ? req.body : '',
        // On-demand paths answer once the camera stream is up (sourceOnDemandStartTimeout 15 s).
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new CameraError('RELAY_UNAVAILABLE', 'Video relay (MediaMTX) is not reachable — is start.ps1 running?', undefined, {
        cause: err,
      });
    }
    const location = res.headers.get('location');
    // MediaMTX answers "/<path>/whep/<session>"; expose it under our prefix for the DELETE below.
    if (location) reply.header('Location', `/media/webrtc/${location.replace(/^\/+/, '')}`);
    return reply
      .status(res.status)
      .type(res.headers.get('content-type') ?? 'text/plain')
      .send(await res.text());
  });

  app.delete('/media/webrtc/:path/whep/:session', async (req, reply) => {
    const path = relayPath(req.params);
    const { session } = sessionParams.parse(req.params);
    await fetch(`${relayBase}/${path}/whep/${session}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(
      () => undefined,
    );
    return reply.status(204).send();
  });

  if (deps.webDir && existsSync(deps.webDir)) {
    await app.register(fastifyStatic, { root: deps.webDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/media/')) {
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } } satisfies ApiError);
    });
  }

  return app;
}
