import type { EncoderUpdateDto, StreamKind } from '../../shared/api-types.js';
import type { CameraConfig } from '../config.js';
import { OnvifClient } from '../onvif/client.js';
import { CameraError } from '../onvif/errors.js';
import type {
  CameraDateTime,
  DeviceInformation,
  ImagingOptions,
  ImagingSettings,
  MediaProfile,
  PtzPreset,
  VideoEncoderConfiguration,
} from '../onvif/types.js';
import { defaultImaging, validateImagingChange } from './imagingValidation.js';
import type { CameraService, EncoderView, ResolvedStream, Snapshot } from './CameraService.js';
import { applyEncoderChange } from './encoderValidation.js';

/** Orders video profiles by pixel count: largest = main, next = sub. */
export function classifyProfiles(profiles: MediaProfile[]): Map<string, StreamKind> {
  const video = profiles
    .filter((p) => p.videoEncoder)
    .sort((a, b) => area(b) - area(a));
  const kinds = new Map<string, StreamKind>();
  if (video[0]) kinds.set(video[0].token, 'main');
  if (video[1]) kinds.set(video[1].token, 'sub');
  return kinds;
}

function area(p: MediaProfile): number {
  const r = p.videoEncoder?.resolution;
  return r ? r.width * r.height : 0;
}

export class OnvifCameraService implements CameraService {
  readonly id: string;
  readonly name: string;
  private readonly cfg: CameraConfig;
  readonly client: OnvifClient;
  /** Cached snapshot support per profile: URL, or null when unsupported. */
  private snapshotUris = new Map<string, string | null>();
  private lastKinds = new Map<string, StreamKind>();
  private ptzProfile: string | undefined;
  private ptzInFlight: Promise<void> | undefined;
  private ptzPending: { x: number; y: number } | 'stop' | undefined;

  constructor(cfg: CameraConfig, timeoutMs: number, client?: OnvifClient) {
    this.id = cfg.id;
    this.name = cfg.name;
    this.cfg = cfg;
    this.client =
      client ??
      new OnvifClient({
        host: cfg.host,
        port: cfg.onvifPort,
        username: cfg.username,
        password: cfg.password,
        timeoutMs,
      });
  }

  ping(): Promise<CameraDateTime> {
    return this.client.syncClock();
  }

  async connect(): Promise<void> {
    await this.client.syncClock();
    await this.client.discover();
    this.snapshotUris.clear();
    this.ptzProfile = undefined;
    this.videoSource = undefined;
  }

  // ---------- Imaging / maintenance ----------

  private videoSource: string | undefined;

  private async videoSourceToken(): Promise<string> {
    if (this.videoSource) return this.videoSource;
    const token = (await this.client.getProfiles()).find((p) => p.videoSourceToken)?.videoSourceToken;
    if (!token) throw new CameraError('CAMERA_UNSUPPORTED', 'Camera reports no video source');
    this.videoSource = token;
    return token;
  }

  async getImaging(): Promise<{ settings: ImagingSettings; options: ImagingOptions }> {
    const vs = await this.videoSourceToken();
    const settings = await this.client.getImagingSettings(vs);
    const options = await this.client.getImagingOptions(vs);
    return { settings, options };
  }

  async setImaging(change: ImagingSettings): Promise<ImagingSettings> {
    const vs = await this.videoSourceToken();
    const valid = validateImagingChange(change, await this.client.getImagingOptions(vs));
    await this.client.setImagingSettings(vs, valid);
    return this.client.getImagingSettings(vs);
  }

  async resetImaging(): Promise<ImagingSettings> {
    const vs = await this.videoSourceToken();
    const defaults = defaultImaging(await this.client.getImagingOptions(vs));
    if (Object.keys(defaults).length === 0) throw new CameraError('CAMERA_UNSUPPORTED', 'Camera reports no image controls');
    await this.client.setImagingSettings(vs, defaults);
    return this.client.getImagingSettings(vs);
  }

  async reboot(): Promise<void> {
    await this.client.systemReboot();
  }

  // ---------- PTZ ----------

  ptzSupported(): boolean {
    return this.client.hasPtz;
  }

  /** PTZ commands target a profile with a PTZ configuration (prefer main). */
  private async ptzToken(): Promise<string> {
    if (this.ptzProfile) return this.ptzProfile;
    if (!this.client.hasPtz) await this.client.discover();
    if (!this.client.hasPtz) throw new CameraError('CAMERA_UNSUPPORTED', 'Camera has no PTZ service');
    const profiles = await this.client.getProfiles();
    const kinds = classifyProfiles(profiles);
    const withPtz = profiles.filter((p) => p.ptzConfigToken);
    const pick = withPtz.find((p) => kinds.get(p.token) === 'main') ?? withPtz[0];
    if (!pick) throw new CameraError('CAMERA_UNSUPPORTED', 'No media profile has a PTZ configuration');
    this.ptzProfile = pick.token;
    return pick.token;
  }

  /**
   * The camera handles one request at a time, so PTZ commands are coalesced: while one is in
   * flight only the most recent wanted command waits. A stop replaces any pending move.
   */
  private ptzSend(cmd: { x: number; y: number } | 'stop'): Promise<void> {
    this.ptzPending = cmd;
    this.ptzInFlight ??= this.ptzDrain().finally(() => (this.ptzInFlight = undefined));
    return this.ptzInFlight;
  }

  private async ptzDrain(): Promise<void> {
    const token = await this.ptzToken();
    let lastError: unknown;
    while (this.ptzPending) {
      const cmd = this.ptzPending;
      this.ptzPending = undefined;
      try {
        if (cmd === 'stop') await this.client.ptzStop(token);
        else await this.client.continuousMove(token, cmd.x, cmd.y, 1);
        lastError = undefined;
      } catch (err) {
        lastError = err; // keep draining: a queued stop must still be attempted
      }
    }
    if (lastError) throw lastError instanceof Error ? lastError : new Error('PTZ command failed');
  }

  ptzMove(x: number, y: number): Promise<void> {
    return this.ptzSend({ x, y });
  }

  ptzStop(): Promise<void> {
    return this.ptzSend('stop');
  }

  async ptzHome(): Promise<void> {
    await this.client.gotoHomePosition(await this.ptzToken());
  }

  async getPresets(): Promise<PtzPreset[]> {
    return this.client.getPresets(await this.ptzToken());
  }

  async gotoPreset(token: string): Promise<void> {
    await this.client.gotoPreset(await this.ptzToken(), token);
  }

  async savePreset(name: string): Promise<string> {
    return this.client.setPreset(await this.ptzToken(), name);
  }

  async removePreset(token: string): Promise<void> {
    await this.client.removePreset(await this.ptzToken(), token);
  }

  getDeviceInfo(): Promise<DeviceInformation> {
    return this.client.getDeviceInformation();
  }

  getTime(): Promise<CameraDateTime> {
    return this.client.getSystemDateAndTime();
  }

  async syncTime(): Promise<CameraDateTime> {
    const before = await this.client.getSystemDateAndTime();
    await this.client.setSystemDateAndTimeManual(new Date(), before.timeZone, before.daylightSavings);
    // Re-read so the caller sees what the camera actually applied (and the digest offset resets).
    return this.client.syncClock();
  }

  async resolveStreams(): Promise<ResolvedStream[]> {
    const profiles = await this.client.getProfiles();
    const kinds = classifyProfiles(profiles);
    this.lastKinds = kinds;
    const streams: ResolvedStream[] = [];
    for (const p of profiles) {
      const kind = kinds.get(p.token);
      if (!kind) continue;
      streams.push({
        kind,
        profileToken: p.token,
        profileName: p.name,
        resolution: p.videoEncoder?.resolution,
        rtspUri: await this.client.getStreamUri(p.token),
      });
    }
    if (streams.length === 0) throw new CameraError('CAMERA_UNSUPPORTED', 'Camera exposes no video profiles');
    return streams;
  }

  authenticatedRtspUri(uri: string): string {
    const u = new URL(uri);
    u.username = encodeURIComponent(this.cfg.username);
    u.password = encodeURIComponent(this.cfg.password);
    return u.toString();
  }

  async getEncoders(): Promise<EncoderView[]> {
    const profiles = await this.client.getProfiles();
    const kinds = classifyProfiles(profiles);
    const views: EncoderView[] = [];
    for (const p of profiles) {
      if (!p.videoEncoder) continue;
      let options;
      try {
        options = await this.client.getVideoEncoderConfigurationOptions(p.videoEncoder.token, p.token);
      } catch (err) {
        if (!(err instanceof CameraError) || (err.code !== 'CAMERA_UNSUPPORTED' && err.code !== 'CAMERA_FAULT')) throw err;
      }
      views.push({
        kind: kinds.get(p.token),
        profileToken: p.token,
        profileName: p.name,
        config: p.videoEncoder,
        options,
      });
    }
    return views;
  }

  async updateEncoder(configToken: string, change: EncoderUpdateDto): Promise<VideoEncoderConfiguration> {
    const views = await this.getEncoders();
    const view = views.find((v) => v.config.token === configToken);
    if (!view) throw new CameraError('NOT_FOUND', `No video encoder configuration "${configToken}"`);
    const next = applyEncoderChange(view.config, view.options, change);
    await this.client.setVideoEncoderConfiguration(next);
    const after = (await this.client.getProfiles()).find((p) => p.videoEncoder?.token === configToken)?.videoEncoder;
    return after ?? next;
  }

  async getSnapshot(kind: StreamKind): Promise<Snapshot> {
    let token = [...this.lastKinds].find(([, k]) => k === kind)?.[0];
    if (!token) {
      const kinds = classifyProfiles(await this.client.getProfiles());
      this.lastKinds = kinds;
      token = [...kinds].find(([, k]) => k === kind)?.[0];
    }
    if (!token) throw new CameraError('NOT_FOUND', `Camera has no ${kind} stream`);

    let uri = this.snapshotUris.get(token);
    if (uri === undefined) {
      try {
        uri = await this.client.getSnapshotUri(token);
      } catch (err) {
        if (err instanceof CameraError && (err.code === 'CAMERA_UNSUPPORTED' || err.code === 'CAMERA_FAULT')) {
          uri = null;
        } else {
          throw err;
        }
      }
      this.snapshotUris.set(token, uri);
    }
    if (uri === null) throw new CameraError('CAMERA_UNSUPPORTED', 'Camera does not support ONVIF snapshots');
    try {
      return await this.client.fetchSnapshot(uri);
    } catch (err) {
      // Don't keep hitting a snapshot URL the firmware can't serve (on the E31Q those requests
      // coincide with ONVIF stalls). Cleared on the next connect().
      if (err instanceof CameraError && err.code === 'CAMERA_UNSUPPORTED') this.snapshotUris.set(token, null);
      throw err;
    }
  }
}
