import type { EncoderUpdateDto, StreamKind } from '../../shared/api-types.js';
import type {
  CameraDateTime,
  DeviceInformation,
  ImagingOptions,
  ImagingSettings,
  PtzPreset,
  Resolution,
  VideoEncoderConfiguration,
  VideoEncoderOptions,
} from '../onvif/types.js';

export interface ResolvedStream {
  kind: StreamKind;
  profileToken: string;
  profileName: string;
  resolution: Resolution | undefined;
  /** RTSP URI as returned by the camera — no credentials. Server-side only. */
  rtspUri: string;
}

export interface EncoderView {
  kind: StreamKind | undefined;
  profileToken: string;
  profileName: string;
  config: VideoEncoderConfiguration;
  /** Undefined when the camera does not answer GetVideoEncoderConfigurationOptions. */
  options: VideoEncoderOptions | undefined;
}

export interface Snapshot {
  contentType: string;
  data: Buffer;
}

/**
 * Brand-agnostic camera control surface. The ONVIF implementation is the first one;
 * other brands/protocols can implement this without touching routes or the UI.
 */
export interface CameraService {
  readonly id: string;
  readonly name: string;

  /** Cheap liveness probe; resolves with the camera clock. */
  ping(): Promise<CameraDateTime>;
  /** (Re)discovers services. Safe to call repeatedly. */
  connect(): Promise<void>;

  getDeviceInfo(): Promise<DeviceInformation>;
  getTime(): Promise<CameraDateTime>;
  /** Sets the camera clock to the server's current UTC time. */
  syncTime(): Promise<CameraDateTime>;

  /** Resolves current stream URIs at runtime (never cached across reconnects). */
  resolveStreams(): Promise<ResolvedStream[]>;
  /** Adds credentials to an RTSP URI, for handing to the local relay only. */
  authenticatedRtspUri(uri: string): string;

  getEncoders(): Promise<EncoderView[]>;
  updateEncoder(configToken: string, change: EncoderUpdateDto): Promise<VideoEncoderConfiguration>;

  getSnapshot(kind: StreamKind): Promise<Snapshot>;

  /** Image controls (brightness, contrast, …) with the camera's own allowed ranges. */
  getImaging(): Promise<{ settings: ImagingSettings; options: ImagingOptions }>;
  /** Validates against the camera's ranges, applies, and returns the settings the camera now reports. */
  setImaging(change: ImagingSettings): Promise<ImagingSettings>;
  /** Restores the factory-default image settings (midpoint of each supported range). */
  resetImaging(): Promise<ImagingSettings>;
  reboot(): Promise<void>;

  /** Pan/tilt capability; undefined until connect() has run. */
  ptzSupported(): boolean;
  /** Velocities in [-1, 1] (x: right +, y: up +). The camera stops by itself after ~1 s unless refreshed. */
  ptzMove(x: number, y: number): Promise<void>;
  ptzStop(): Promise<void>;
  ptzHome(): Promise<void>;
  getPresets(): Promise<PtzPreset[]>;
  gotoPreset(token: string): Promise<void>;
  savePreset(name: string): Promise<string>;
  removePreset(token: string): Promise<void>;
}
