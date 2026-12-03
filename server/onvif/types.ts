export interface DeviceInformation {
  manufacturer: string;
  model: string;
  firmwareVersion: string;
  serialNumber: string;
  hardwareId: string;
}

export interface CameraDateTime {
  /** Camera clock in UTC. */
  utc: Date;
  /** "Manual" | "NTP" */
  dateTimeType: string;
  daylightSavings: boolean;
  /** POSIX TZ string, e.g. "IST-5:30". */
  timeZone: string | undefined;
  /** True when the camera only reported LocalDateTime and UTC had to be assumed equal to it. */
  approximate: boolean;
}

export interface Resolution {
  width: number;
  height: number;
}

export interface Range {
  min: number;
  max: number;
}

export interface MulticastConfiguration {
  addressType: string;
  ipv4Address: string | undefined;
  ipv6Address: string | undefined;
  port: number;
  ttl: number;
  autoStart: boolean;
}

export interface VideoEncoderConfiguration {
  token: string;
  name: string;
  useCount: number;
  encoding: string;
  resolution: Resolution;
  quality: number;
  frameRateLimit: number;
  encodingInterval: number;
  /** kbit/s */
  bitrateLimit: number;
  govLength: number | undefined;
  h264Profile: string | undefined;
  multicast: MulticastConfiguration | undefined;
  sessionTimeout: string;
}

export interface MediaProfile {
  token: string;
  name: string;
  videoSourceToken: string | undefined;
  videoEncoder: VideoEncoderConfiguration | undefined;
  /** Token of the PTZ configuration attached to this profile, if any. */
  ptzConfigToken: string | undefined;
}

export interface EncodingOptions {
  encoding: string;
  resolutions: Resolution[];
  frameRateRange: Range | undefined;
  encodingIntervalRange: Range | undefined;
  govLengthRange: Range | undefined;
  /** kbit/s; only present when the camera reports it (Options/Extension). */
  bitrateRange: Range | undefined;
  profiles: string[];
}

export interface VideoEncoderOptions {
  qualityRange: Range | undefined;
  encodings: EncodingOptions[];
}

export interface ServiceAddresses {
  device: string;
  media: string | undefined;
  ptz: string | undefined;
  imaging: string | undefined;
}

/** Image controls this project handles; each may be absent on a given camera. */
export const IMAGING_KEYS = ['brightness', 'colorSaturation', 'contrast', 'sharpness'] as const;
export type ImagingKey = (typeof IMAGING_KEYS)[number];
export type ImagingSettings = Partial<Record<ImagingKey, number>>;
export type ImagingOptions = Partial<Record<ImagingKey, Range>>;

export interface PtzPreset {
  token: string;
  name: string;
}
