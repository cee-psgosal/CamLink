import type { CameraStatus, HealthDto, StreamHealthDto, StreamKind } from '../../shared/api-types.js';
import type { MediaMtxClient } from '../media/mediamtx.js';
import { CameraError } from '../onvif/errors.js';
import type { CameraService, ResolvedStream } from './CameraService.js';

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface SupervisorOptions {
  intervalMs: number;
  /** First retry delay after a failure; doubles up to maxBackoffMs. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Re-resolve stream URIs after this many consecutive checks with an online camera but a not-ready relay path. */
  staleChecks?: number;
  now?: () => number;
  random?: () => number;
}

export function backoffDelay(attempt: number, base: number, max: number, random: () => number = Math.random): number {
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const jitter = 0.8 + random() * 0.4; // ±20 %
  return Math.round(Math.min(max, exp * jitter));
}

export function pathName(cameraId: string, kind: StreamKind): string {
  return `${cameraId}_${kind}`;
}

/**
 * Keeps one camera connected: probes liveness, resolves stream URIs via ONVIF on (re)connect,
 * registers them with MediaMTX, re-resolves when the relay can't pull (the RTSP token may have
 * changed), and backs off exponentially while the camera is unreachable.
 */
export class CameraSupervisor {
  readonly camera: CameraService;
  private readonly relay: MediaMtxClient;
  private readonly log: Logger;
  private readonly interval: number;
  private readonly base: number;
  private readonly max: number;
  private readonly staleChecks: number;
  private readonly now: () => number;
  private readonly random: () => number;

  private status: CameraStatus = 'connecting';
  private lastSeen: number | undefined;
  private lastError: CameraError | undefined;
  private clockSkewSeconds: number | undefined;
  private nextRetryAt: number | undefined;
  private failures = 0;
  private streams: ResolvedStream[] = [];
  private registered = false;
  private relayReachable = false;
  private relayError: string | undefined;
  private streamHealth = new Map<StreamKind, StreamHealthDto>();
  private notReadyChecks = 0;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(camera: CameraService, relay: MediaMtxClient, log: Logger, opts: SupervisorOptions) {
    this.camera = camera;
    this.relay = relay;
    this.log = log;
    this.interval = opts.intervalMs;
    this.base = opts.baseBackoffMs ?? 2000;
    this.max = opts.maxBackoffMs ?? 60_000;
    this.staleChecks = opts.staleChecks ?? 3;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextRetryAt = this.now() + delay;
    this.timer = setTimeout(() => {
      void this.tick().then((next) => this.schedule(next));
    }, delay);
    this.timer.unref?.();
  }

  /** Runs one check; returns the delay before the next one. Concurrent callers share a run. */
  async tick(): Promise<number> {
    if (!this.running) this.running = this.check().finally(() => (this.running = undefined));
    await this.running;
    return this.status === 'online' ? this.interval : backoffDelay(this.failures, this.base, this.max, this.random);
  }

  /** Forces stream URIs to be re-resolved and re-registered (e.g. after an encoder change). */
  async refresh(): Promise<void> {
    this.registered = false;
    await this.tick();
  }

  getStreams(): ResolvedStream[] {
    return this.streams;
  }

  private async check(): Promise<void> {
    try {
      const dt = await this.camera.ping();
      this.lastSeen = this.now();
      this.clockSkewSeconds = Math.round((dt.utc.getTime() - this.now()) / 1000);
      if (this.status !== 'online') {
        await this.camera.connect();
        this.registered = false;
      }
      if (!this.registered) {
        this.streams = await this.camera.resolveStreams();
      }
      if (this.status !== 'online') this.log.info({ camera: this.camera.id }, 'camera online');
      this.status = 'online';
      this.failures = 0;
      this.lastError = undefined;
    } catch (err) {
      this.failures += 1;
      this.lastError =
        err instanceof CameraError ? err : new CameraError('CAMERA_OFFLINE', 'Unexpected error while probing camera', undefined, { cause: err });
      const next: CameraStatus = this.lastError.code === 'CAMERA_AUTH' ? 'auth_error' : 'offline';
      if (this.status !== next || this.failures === 1) {
        this.log.warn({ camera: this.camera.id, code: this.lastError.code, err: this.lastError.message }, 'camera check failed');
      }
      this.status = next;
      this.registered = false;
      this.streamHealth.clear();
      return;
    }
    await this.syncRelay();
  }

  private async syncRelay(): Promise<void> {
    try {
      if (!this.registered) {
        for (const s of this.streams) {
          await this.relay.upsertPath(pathName(this.camera.id, s.kind), this.camera.authenticatedRtspUri(s.rtspUri));
        }
        this.registered = true;
        this.notReadyChecks = 0;
        this.log.info({ camera: this.camera.id, streams: this.streams.map((s) => s.kind) }, 'relay paths registered');
      }
      // Paths are on-demand, so "not ready" while nobody watches is normal. Treat a path as broken
      // only if it vanished (e.g. MediaMTX restarted) or has viewers but no stream.
      let allReady = true;
      for (const s of this.streams) {
        const name = pathName(this.camera.id, s.kind);
        const st = await this.relay.getPathStatus(name);
        allReady &&= st !== null && (st.ready || st.readers === 0);
        this.streamHealth.set(s.kind, {
          kind: s.kind,
          path: name,
          ready: st?.ready ?? false,
          readers: st?.readers ?? 0,
          bytesReceived: st?.bytesReceived ?? 0,
          tracks: st?.tracks ?? [],
        });
      }
      this.relayReachable = true;
      this.relayError = undefined;
      this.notReadyChecks = allReady ? 0 : this.notReadyChecks + 1;
      if (this.notReadyChecks >= this.staleChecks) {
        // Camera answers ONVIF but the relay can't pull: the RTSP path token may have changed.
        this.log.warn({ camera: this.camera.id }, 'relay not ready; re-resolving stream URIs');
        this.registered = false;
        this.notReadyChecks = 0;
      }
    } catch (err) {
      this.relayReachable = false;
      this.relayError = err instanceof Error ? err.message : 'MediaMTX error';
      this.registered = false;
    }
  }

  health(): HealthDto {
    return {
      id: this.camera.id,
      name: this.camera.name,
      status: this.status,
      lastSeen: this.lastSeen ? new Date(this.lastSeen).toISOString() : null,
      lastError: this.lastError
        ? {
            code: this.lastError.code,
            message: this.lastError.message,
            ...(this.lastError.details ? { details: this.lastError.details } : {}),
          }
        : null,
      clockSkewSeconds: this.clockSkewSeconds ?? null,
      nextRetryAt: this.status === 'online' || !this.nextRetryAt ? null : new Date(this.nextRetryAt).toISOString(),
      relay: { reachable: this.relayReachable, error: this.relayError ?? null },
      streams: [...this.streamHealth.values()],
    };
  }
}
