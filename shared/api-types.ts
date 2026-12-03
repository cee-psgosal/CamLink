/** DTOs shared by the API server and the web UI. No credentials or RTSP URLs ever appear here. */

export type StreamKind = 'main' | 'sub';

export interface ApiError {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

export interface DeviceInfoDto {
  manufacturer: string;
  model: string;
  firmwareVersion: string;
  serialNumber: string;
  hardwareId: string;
}

export interface TimeStatusDto {
  cameraUtc: string;
  serverUtc: string;
  /** camera − server, seconds */
  skewSeconds: number;
  dateTimeType: string;
  timeZone: string | null;
  daylightSavings: boolean;
  approximate: boolean;
}

export interface RangeDto {
  min: number;
  max: number;
}

export interface ResolutionDto {
  width: number;
  height: number;
}

export interface EncoderConfigDto {
  token: string;
  name: string;
  encoding: string;
  resolution: ResolutionDto;
  frameRateLimit: number;
  bitrateLimit: number;
  quality: number;
  govLength: number | null;
}

export interface EncoderOptionsDto {
  encoding: string;
  resolutions: ResolutionDto[];
  frameRateRange: RangeDto | null;
  bitrateRange: RangeDto | null;
}

export interface EncoderViewDto {
  kind: StreamKind | null;
  profileToken: string;
  profileName: string;
  config: EncoderConfigDto;
  options: EncoderOptionsDto | null;
}

export interface EncoderUpdateDto {
  width?: number;
  height?: number;
  frameRateLimit?: number;
  bitrateLimit?: number;
}

export interface StreamDto {
  kind: StreamKind;
  profileToken: string;
  profileName: string;
  resolution: ResolutionDto | null;
  /** Same-origin WHEP endpoint (forwarded to the local MediaMTX). */
  webrtcUrl: string;
}

export type CameraStatus = 'connecting' | 'online' | 'offline' | 'auth_error';

export interface StreamHealthDto {
  kind: StreamKind;
  path: string;
  ready: boolean;
  readers: number;
  bytesReceived: number;
  tracks: string[];
}

export interface HealthDto {
  id: string;
  name: string;
  status: CameraStatus;
  lastSeen: string | null;
  lastError: { code: string; message: string; details?: Record<string, unknown> } | null;
  clockSkewSeconds: number | null;
  nextRetryAt: string | null;
  relay: { reachable: boolean; error: string | null };
  streams: StreamHealthDto[];
}

export type ImagingKeyDto = 'brightness' | 'colorSaturation' | 'contrast' | 'sharpness';

/** Current image controls and the camera's allowed range for each; absent keys aren't supported. */
export interface ImagingDto {
  settings: Partial<Record<ImagingKeyDto, number>>;
  options: Partial<Record<ImagingKeyDto, RangeDto>>;
}

export interface PtzPresetDto {
  token: string;
  name: string;
}

export interface PtzInfoDto {
  supported: boolean;
}

export interface CameraSummaryDto {
  id: string;
  name: string;
  health: HealthDto;
}
