import { CameraError } from './errors.js';
import { basicAuthorization, digestAuthorization, parseDigestChallenge } from './httpAuth.js';
import * as parse from './parse.js';
import * as req from './requests.js';
import { buildEnvelope, createUsernameToken, type Credentials } from './soap.js';
import type {
  CameraDateTime,
  DeviceInformation,
  ImagingOptions,
  ImagingSettings,
  MediaProfile,
  PtzPreset,
  VideoEncoderConfiguration,
  VideoEncoderOptions,
} from './types.js';
import { parseFault, soapBody, type SoapFault, type XmlNode } from './xml.js';

export interface OnvifClientOptions extends Credentials {
  host: string;
  port: number;
  timeoutMs: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

export type OnvifService = 'device' | 'media' | 'ptz' | 'imaging';

const AUTH_SUBCODES = new Set(['NotAuthorized', 'FailedAuthentication', 'InvalidSecurity', 'InvalidSecurityToken']);
const UNSUPPORTED_SUBCODES = new Set(['ActionNotSupported', 'NotSupported', 'NoSuchService']);
const OFFLINE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;
/** Skew above this is called out in auth errors; WS-Security tolerances are typically ±5 s. */
const SKEW_WARN_SECONDS = 5;

export function isAuthFault(status: number, fault: SoapFault | undefined): boolean {
  if (status === 401 || status === 403) return true;
  if (!fault) return false;
  if (fault.subcodes.some((s) => AUTH_SUBCODES.has(s)) || AUTH_SUBCODES.has(fault.code)) return true;
  return /not\s*authori[sz]ed|authentication|unauthori[sz]ed/i.test(fault.reason);
}

export function isUnsupportedFault(fault: SoapFault | undefined): boolean {
  if (!fault) return false;
  return (
    fault.subcodes.some((s) => UNSUPPORTED_SUBCODES.has(s)) ||
    UNSUPPORTED_SUBCODES.has(fault.code) ||
    /not\s*(been\s*)?(supported|implemented)/i.test(fault.reason)
  );
}

/** Thin, typed ONVIF (Profile S, media ver10) client over SOAP 1.2 + WS-Security UsernameToken digest. */
export class OnvifClient {
  private readonly opts: OnvifClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  /** camera clock − server clock, applied to the WS-Security `Created` timestamp. */
  private clockOffsetMs = 0;
  private mediaUrl: string | undefined;
  private ptzUrl: string | undefined;
  private imagingUrl: string | undefined;
  private discovered = false;
  /** Tail of the request queue: embedded ONVIF servers (Happytime on the E31Q) handle one request at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: OnvifClientOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  get deviceUrl(): string {
    return `http://${this.opts.host}:${this.opts.port}/onvif/device_service`;
  }

  get clockOffsetSeconds(): number {
    return Math.round(this.clockOffsetMs / 1000);
  }

  /**
   * Cameras sometimes advertise XAddrs / stream URIs with a stale or internal IP.
   * Pin every camera-provided URL to the configured host (keeping port, path and query),
   * which also stops the camera from steering our credentials to another host.
   */
  pinToHost(url: string): string {
    try {
      const u = new URL(url);
      u.hostname = this.opts.host;
      u.username = '';
      u.password = '';
      return u.toString();
    } catch {
      throw new CameraError('CAMERA_BAD_RESPONSE', 'Camera returned an invalid URL');
    }
  }

  // ---------- transport ----------

  /** Runs `fn` after every previously queued camera request has settled (concurrency 1). */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private post(url: string, envelope: string): Promise<{ status: number; body: string }> {
    return this.serialize(async () => {
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
          body: envelope,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
        return { status: res.status, body: await res.text() };
      } catch (err) {
        throw this.networkError(err);
      }
    });
  }

  networkError(err: unknown): CameraError {
    if (err instanceof CameraError) return err;
    const e = err as { name?: string; code?: string; cause?: { code?: string } };
    const where = `${this.opts.host}:${this.opts.port}`;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      return new CameraError('CAMERA_TIMEOUT', `Camera at ${where} did not respond within ${this.opts.timeoutMs} ms`, undefined, { cause: err });
    }
    const code = e.cause?.code ?? e.code;
    if (code === 'UND_ERR_CONNECT_TIMEOUT') {
      return new CameraError('CAMERA_TIMEOUT', `Connecting to camera at ${where} timed out`, { code }, { cause: err });
    }
    const known = code !== undefined && OFFLINE_CODES.has(code);
    return new CameraError(
      'CAMERA_OFFLINE',
      `Camera at ${where} is unreachable${known ? ` (${code})` : ''}`,
      code ? { code } : undefined,
      { cause: err },
    );
  }

  private async serviceUrl(service: OnvifService): Promise<string> {
    if (service === 'device') return this.deviceUrl;
    if (!this.discovered) await this.discover();
    if (service === 'ptz') return this.ptzUrl ?? this.deviceUrl.replace(/device_service$/, 'ptz_service');
    if (service === 'imaging') return this.imagingUrl ?? this.deviceUrl.replace(/device_service$/, 'image_service');
    return this.mediaUrl ?? this.deviceUrl.replace(/device_service$/, 'media_service');
  }

  /**
   * Sends one SOAP request and returns the raw response text, throwing typed errors for faults.
   * Read-only Get* operations are retried once on timeout: the E31Q's embedded ONVIF server
   * (Happytime) was observed to stall for >10 s and then recover.
   */
  async rawCall(service: OnvifService, body: string, op: string, opts: { auth?: boolean } = {}): Promise<string> {
    const auth = opts.auth ?? true;
    try {
      return await this.rawCallInner(service, body, op, auth, true);
    } catch (err) {
      if (op.startsWith('Get') && err instanceof CameraError && err.code === 'CAMERA_TIMEOUT') {
        return this.rawCallInner(service, body, op, auth, true);
      }
      throw err;
    }
  }

  private async rawCallInner(
    service: OnvifService,
    body: string,
    op: string,
    auth: boolean,
    retryAuth: boolean,
  ): Promise<string> {
    const url = await this.serviceUrl(service);
    const token = auth
      ? createUsernameToken(this.opts, new Date(this.now().getTime() + this.clockOffsetMs))
      : undefined;
    const res = await this.post(url, buildEnvelope(body, token));

    const looksXml = res.body.trimStart().startsWith('<');
    const parsed = looksXml ? soapBody(res.body) : undefined;
    const fault = parsed ? parseFault(parsed) : undefined;

    if (res.status >= 200 && res.status < 300 && !fault) {
      if (!parsed) throw new CameraError('CAMERA_BAD_RESPONSE', `${op}: camera returned a non-XML response`);
      return res.body;
    }
    if (isAuthFault(res.status, fault)) {
      if (auth && retryAuth) {
        // The usual cause is clock skew — resync our offset from the camera and try once more.
        await this.syncClock().catch(() => undefined);
        return this.rawCallInner(service, body, op, auth, false);
      }
      throw await this.authError(op);
    }
    if (isUnsupportedFault(fault)) {
      throw new CameraError('CAMERA_UNSUPPORTED', `${op} is not supported by this camera`, { operation: op, fault });
    }
    if (fault) {
      throw new CameraError('CAMERA_FAULT', `${op} failed: ${fault.reason || fault.code}`, { operation: op, fault });
    }
    throw new CameraError('CAMERA_BAD_RESPONSE', `${op}: unexpected HTTP ${res.status} from camera`, {
      operation: op,
      status: res.status,
    });
  }

  async call(service: OnvifService, body: string, op: string, opts: { auth?: boolean } = {}): Promise<XmlNode> {
    return soapBody(await this.rawCall(service, body, op, opts));
  }

  /** Builds an auth error, including camera vs. server time so clock skew is visible. */
  private async authError(op: string): Promise<CameraError> {
    const serverTime = this.now();
    let cameraTime: Date | undefined;
    try {
      cameraTime = parse.parseSystemDateAndTime(
        await this.call('device', req.getSystemDateAndTime(), 'GetSystemDateAndTime', { auth: false }),
      ).utc;
    } catch {
      /* camera may require auth for this too; report what we have */
    }
    const skewSeconds = cameraTime ? Math.round((cameraTime.getTime() - serverTime.getTime()) / 1000) : undefined;
    const skewNote =
      skewSeconds !== undefined && Math.abs(skewSeconds) > SKEW_WARN_SECONDS
        ? ` Camera clock differs from server clock by ${skewSeconds} s; WS-Security digests are time-sensitive — sync the camera time.`
        : ' Check CAMERA_USER / CAMERA_PASS.';
    return new CameraError('CAMERA_AUTH', `Camera rejected credentials for ${op}.${skewNote}`, {
      operation: op,
      serverTime: serverTime.toISOString(),
      cameraTime: cameraTime?.toISOString(),
      skewSeconds,
    });
  }

  // ---------- device service ----------

  /** Reads the camera clock (unauthenticated where allowed) and updates the digest clock offset. */
  async syncClock(): Promise<CameraDateTime> {
    let body: XmlNode;
    try {
      body = await this.call('device', req.getSystemDateAndTime(), 'GetSystemDateAndTime', { auth: false });
    } catch (err) {
      if (!(err instanceof CameraError) || err.code !== 'CAMERA_AUTH') throw err;
      body = await this.call('device', req.getSystemDateAndTime(), 'GetSystemDateAndTime');
    }
    const dt = parse.parseSystemDateAndTime(body);
    // Only trust the offset when the camera gave a real UTC time (LocalDateTime has an unknown zone).
    if (!dt.approximate) this.clockOffsetMs = dt.utc.getTime() - this.now().getTime();
    return dt;
  }

  async discover(): Promise<void> {
    try {
      const caps = parse.parseCapabilities(
        await this.call('device', req.getCapabilities(), 'GetCapabilities'),
        this.deviceUrl,
      );
      this.mediaUrl = caps.media ? this.pinToHost(caps.media) : undefined;
      this.ptzUrl = caps.ptz ? this.pinToHost(caps.ptz) : undefined;
      this.imagingUrl = caps.imaging ? this.pinToHost(caps.imaging) : undefined;
      this.discovered = true;
    } catch (err) {
      if (err instanceof CameraError && err.code === 'CAMERA_UNSUPPORTED') {
        this.discovered = true;
        return;
      }
      throw err;
    }
  }

  /** True when the camera advertised a PTZ service (after discovery). */
  get hasPtz(): boolean {
    return this.ptzUrl !== undefined;
  }

  get hasImaging(): boolean {
    return this.imagingUrl !== undefined;
  }

  async getDeviceInformation(): Promise<DeviceInformation> {
    return parse.parseDeviceInformation(
      await this.call('device', req.getDeviceInformation(), 'GetDeviceInformation'),
    );
  }

  async getSystemDateAndTime(): Promise<CameraDateTime> {
    return this.syncClock();
  }

  async setSystemDateAndTimeManual(utc: Date, timeZone: string | undefined, daylightSavings: boolean): Promise<void> {
    await this.call('device', req.setSystemDateAndTime(utc, timeZone, daylightSavings), 'SetSystemDateAndTime');
  }

  // ---------- media service ----------

  async getProfiles(): Promise<MediaProfile[]> {
    return parse.parseProfiles(await this.call('media', req.getProfiles(), 'GetProfiles'));
  }

  /** Returns the camera's RTSP URI for a profile, pinned to the configured host, without credentials. */
  async getStreamUri(profileToken: string): Promise<string> {
    const uri = parse.parseStreamUri(await this.call('media', req.getStreamUri(profileToken), 'GetStreamUri'));
    if (!/^rtsps?:\/\//i.test(uri)) throw new CameraError('CAMERA_BAD_RESPONSE', 'GetStreamUri did not return an RTSP URI');
    return this.pinToHost(uri);
  }

  async getSnapshotUri(profileToken: string): Promise<string> {
    const uri = parse.parseSnapshotUri(await this.call('media', req.getSnapshotUri(profileToken), 'GetSnapshotUri'));
    if (!/^https?:\/\//i.test(uri)) throw new CameraError('CAMERA_UNSUPPORTED', 'GetSnapshotUri returned no HTTP URL');
    return this.pinToHost(uri);
  }

  async getVideoEncoderConfigurationOptions(configToken: string, profileToken?: string): Promise<VideoEncoderOptions> {
    return parse.parseVideoEncoderOptions(
      await this.call(
        'media',
        req.getVideoEncoderConfigurationOptions(configToken, profileToken),
        'GetVideoEncoderConfigurationOptions',
      ),
    );
  }

  async setVideoEncoderConfiguration(config: VideoEncoderConfiguration): Promise<void> {
    await this.call('media', req.setVideoEncoderConfiguration(config), 'SetVideoEncoderConfiguration');
  }

  async systemReboot(): Promise<void> {
    await this.call('device', req.systemReboot(), 'SystemReboot');
  }

  // ---------- Imaging service ----------

  async getImagingSettings(videoSourceToken: string): Promise<ImagingSettings> {
    return parse.parseImagingSettings(
      await this.call('imaging', req.getImagingSettings(videoSourceToken), 'GetImagingSettings'),
    );
  }

  async getImagingOptions(videoSourceToken: string): Promise<ImagingOptions> {
    return parse.parseImagingOptions(await this.call('imaging', req.getImagingOptions(videoSourceToken), 'GetOptions'));
  }

  async setImagingSettings(videoSourceToken: string, settings: ImagingSettings): Promise<void> {
    await this.call('imaging', req.setImagingSettings(videoSourceToken, settings), 'SetImagingSettings');
  }

  // ---------- PTZ service ----------

  async continuousMove(profileToken: string, x: number, y: number, timeoutSeconds: number): Promise<void> {
    await this.call('ptz', req.continuousMove(profileToken, x, y, timeoutSeconds), 'ContinuousMove');
  }

  async ptzStop(profileToken: string): Promise<void> {
    await this.call('ptz', req.ptzStop(profileToken), 'Stop');
  }

  async getPresets(profileToken: string): Promise<PtzPreset[]> {
    return parse.parsePresets(await this.call('ptz', req.getPresets(profileToken), 'GetPresets'));
  }

  async gotoPreset(profileToken: string, presetToken: string): Promise<void> {
    await this.call('ptz', req.gotoPreset(profileToken, presetToken), 'GotoPreset');
  }

  async setPreset(profileToken: string, name: string): Promise<string> {
    return parse.parseSetPreset(await this.call('ptz', req.setPreset(profileToken, name), 'SetPreset'));
  }

  async removePreset(profileToken: string, presetToken: string): Promise<void> {
    await this.call('ptz', req.removePreset(profileToken, presetToken), 'RemovePreset');
  }

  async gotoHomePosition(profileToken: string): Promise<void> {
    await this.call('ptz', req.gotoHomePosition(profileToken), 'GotoHomePosition');
  }

  // ---------- snapshot over HTTP ----------

  /** Downloads a snapshot URL (already pinned to the camera host) with Digest or Basic auth. */
  async fetchSnapshot(url: string): Promise<{ contentType: string; data: Buffer }> {
    const get = (authorization?: string): Promise<Response> =>
      this.serialize(async () => {
        try {
          return await this.fetchImpl(url, {
            headers: authorization ? { Authorization: authorization } : {},
            signal: AbortSignal.timeout(this.opts.timeoutMs),
          });
        } catch (err) {
          throw this.networkError(err);
        }
      });
    let res = await get();
    const challenge = res.headers.get('www-authenticate');
    let authed = false;
    // Happytime-based firmware (CP Plus E31Q) sends its Digest challenge with HTTP 500, not 401,
    // so answer a challenge whatever the status.
    if (res.status === 401 || (challenge && !res.ok)) {
      await res.body?.cancel();
      const digest = parseDigestChallenge(challenge ?? '');
      const path = new URL(url);
      res = await get(
        digest
          ? digestAuthorization(digest, 'GET', path.pathname + path.search, this.opts.username, this.opts.password)
          : basicAuthorization(this.opts.username, this.opts.password),
      );
      authed = true;
      if (res.status === 401) {
        await res.body?.cancel();
        throw new CameraError('CAMERA_AUTH', 'Camera rejected credentials for the snapshot URL');
      }
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status >= 500 && authed) {
        // A 5xx even with credentials that work for ONVIF: the E31Q answers every request (any
        // Digest variant, or Basic) with "500 + challenge", i.e. the firmware can't produce an image.
        throw new CameraError(
          'CAMERA_UNSUPPORTED',
          `Camera advertises ONVIF snapshots but its snapshot URL fails (HTTP ${res.status}); the firmware does not implement it`,
          { status: res.status },
        );
      }
      throw new CameraError('CAMERA_BAD_RESPONSE', `Snapshot request failed with HTTP ${res.status}`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.startsWith('image/')) {
      await res.body?.cancel();
      throw new CameraError('CAMERA_BAD_RESPONSE', `Snapshot URL returned ${contentType || 'no content type'}, not an image`);
    }
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_SNAPSHOT_BYTES) throw new CameraError('CAMERA_BAD_RESPONSE', 'Snapshot is unexpectedly large');
    return { contentType, data };
  }
}
