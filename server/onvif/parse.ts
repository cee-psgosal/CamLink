import { CameraError } from './errors.js';
import type {
  CameraDateTime,
  DeviceInformation,
  EncodingOptions,
  ImagingOptions,
  ImagingSettings,
  MediaProfile,
  MulticastConfiguration,
  PtzPreset,
  Range,
  Resolution,
  ServiceAddresses,
  VideoEncoderConfiguration,
  VideoEncoderOptions,
} from './types.js';
import { IMAGING_KEYS, type ImagingKey } from './types.js';
import { asArray, attr, bool, child, isNode, num, text, type XmlNode } from './xml.js';

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new CameraError('CAMERA_BAD_RESPONSE', `Camera response is missing ${what}`);
  return value;
}

function response(body: XmlNode, name: string): XmlNode {
  const r = body[name];
  // Self-closing `<X/>` parses to '' — treat as an empty element.
  if (r === '') return {};
  if (!isNode(r)) throw new CameraError('CAMERA_BAD_RESPONSE', `Expected ${name} in camera response`);
  return r;
}

function range(node: unknown): Range | undefined {
  const min = num(child(node, 'Min'));
  const max = num(child(node, 'Max'));
  return min !== undefined && max !== undefined ? { min, max } : undefined;
}

function resolution(node: unknown): Resolution | undefined {
  const width = num(child(node, 'Width'));
  const height = num(child(node, 'Height'));
  return width !== undefined && height !== undefined ? { width, height } : undefined;
}

export function parseCapabilities(body: XmlNode, deviceUrl: string): ServiceAddresses {
  const caps = child(response(body, 'GetCapabilitiesResponse'), 'Capabilities');
  return {
    device: text(child(caps, 'Device', 'XAddr')) ?? deviceUrl,
    media: text(child(caps, 'Media', 'XAddr')),
    ptz: text(child(caps, 'PTZ', 'XAddr')),
    imaging: text(child(caps, 'Imaging', 'XAddr')),
  };
}

export function parseDeviceInformation(body: XmlNode): DeviceInformation {
  const r = response(body, 'GetDeviceInformationResponse');
  return {
    manufacturer: text(r.Manufacturer) ?? '',
    model: text(r.Model) ?? '',
    firmwareVersion: text(r.FirmwareVersion) ?? '',
    serialNumber: text(r.SerialNumber) ?? '',
    hardwareId: text(r.HardwareId) ?? '',
  };
}

function dateTime(node: unknown): Date | undefined {
  const y = num(child(node, 'Date', 'Year'));
  const mo = num(child(node, 'Date', 'Month'));
  const d = num(child(node, 'Date', 'Day'));
  const h = num(child(node, 'Time', 'Hour'));
  const mi = num(child(node, 'Time', 'Minute'));
  const s = num(child(node, 'Time', 'Second'));
  if ([y, mo, d, h, mi, s].some((v) => v === undefined)) return undefined;
  return new Date(Date.UTC(y!, mo! - 1, d, h, mi, s));
}

export function parseSystemDateAndTime(body: XmlNode): CameraDateTime {
  const sdt = child(response(body, 'GetSystemDateAndTimeResponse'), 'SystemDateAndTime');
  const utc = dateTime(child(sdt, 'UTCDateTime'));
  const local = dateTime(child(sdt, 'LocalDateTime'));
  return {
    utc: required(utc ?? local, 'SystemDateAndTime/UTCDateTime'),
    dateTimeType: text(child(sdt, 'DateTimeType')) ?? 'Manual',
    daylightSavings: bool(child(sdt, 'DaylightSavings')) ?? false,
    timeZone: text(child(sdt, 'TimeZone', 'TZ')),
    approximate: utc === undefined,
  };
}

function multicast(node: unknown): MulticastConfiguration | undefined {
  if (!isNode(node)) return undefined;
  return {
    addressType: text(child(node, 'Address', 'Type')) ?? 'IPv4',
    ipv4Address: text(child(node, 'Address', 'IPv4Address')),
    ipv6Address: text(child(node, 'Address', 'IPv6Address')),
    port: num(node.Port) ?? 0,
    ttl: num(node.TTL) ?? 0,
    autoStart: bool(node.AutoStart) ?? false,
  };
}

export function parseVideoEncoderConfiguration(node: unknown): VideoEncoderConfiguration {
  return {
    token: required(attr(node, 'token'), 'VideoEncoderConfiguration@token'),
    name: text(child(node, 'Name')) ?? '',
    useCount: num(child(node, 'UseCount')) ?? 0,
    encoding: text(child(node, 'Encoding')) ?? 'H264',
    resolution: required(resolution(child(node, 'Resolution')), 'VideoEncoderConfiguration/Resolution'),
    quality: num(child(node, 'Quality')) ?? 0,
    frameRateLimit: num(child(node, 'RateControl', 'FrameRateLimit')) ?? 0,
    encodingInterval: num(child(node, 'RateControl', 'EncodingInterval')) ?? 1,
    bitrateLimit: num(child(node, 'RateControl', 'BitrateLimit')) ?? 0,
    govLength: num(child(node, 'H264', 'GovLength')),
    h264Profile: text(child(node, 'H264', 'H264Profile')),
    multicast: multicast(child(node, 'Multicast')),
    sessionTimeout: text(child(node, 'SessionTimeout')) ?? 'PT60S',
  };
}

export function parseProfiles(body: XmlNode): MediaProfile[] {
  return asArray(response(body, 'GetProfilesResponse').Profiles).map((p) => {
    const vec = child(p, 'VideoEncoderConfiguration');
    return {
      token: required(attr(p, 'token'), 'Profiles@token'),
      name: text(child(p, 'Name')) ?? '',
      videoSourceToken: text(child(p, 'VideoSourceConfiguration', 'SourceToken')),
      videoEncoder: isNode(vec) ? parseVideoEncoderConfiguration(vec) : undefined,
      ptzConfigToken: attr(child(p, 'PTZConfiguration'), 'token'),
    };
  });
}

export function parsePresets(body: XmlNode): PtzPreset[] {
  return asArray(response(body, 'GetPresetsResponse').Preset)
    .map((p) => ({ token: attr(p, 'token') ?? '', name: text(child(p, 'Name')) ?? '' }))
    .filter((p) => p.token !== '')
    .map((p) => ({ ...p, name: p.name || p.token }));
}

/** XML element name for each imaging key (tt:ImagingSettings20 / tt:ImagingOptions20). */
const IMAGING_TAGS: Record<ImagingKey, string> = {
  brightness: 'Brightness',
  colorSaturation: 'ColorSaturation',
  contrast: 'Contrast',
  sharpness: 'Sharpness',
};

export function parseImagingSettings(body: XmlNode): ImagingSettings {
  const s = child(response(body, 'GetImagingSettingsResponse'), 'ImagingSettings');
  const out: ImagingSettings = {};
  for (const key of IMAGING_KEYS) {
    const v = num(child(s, IMAGING_TAGS[key]));
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export function parseImagingOptions(body: XmlNode): ImagingOptions {
  const o = child(response(body, 'GetOptionsResponse'), 'ImagingOptions');
  const out: ImagingOptions = {};
  for (const key of IMAGING_KEYS) {
    const r = range(child(o, IMAGING_TAGS[key]));
    if (r) out[key] = r;
  }
  return out;
}

export function parseSetPreset(body: XmlNode): string {
  return required(text(response(body, 'SetPresetResponse').PresetToken), 'SetPresetResponse/PresetToken');
}

export function parseStreamUri(body: XmlNode): string {
  return required(text(child(response(body, 'GetStreamUriResponse'), 'MediaUri', 'Uri')), 'MediaUri/Uri').trim();
}

export function parseSnapshotUri(body: XmlNode): string {
  return required(text(child(response(body, 'GetSnapshotUriResponse'), 'MediaUri', 'Uri')), 'MediaUri/Uri').trim();
}

const ENCODINGS = ['JPEG', 'MPEG4', 'H264'] as const;

/**
 * Base options carry resolutions + frame-rate ranges; the bitrate range only lives in
 * Options/Extension/<Encoding>. Both are merged per encoding.
 */
export function parseVideoEncoderOptions(body: XmlNode): VideoEncoderOptions {
  const opts = child(response(body, 'GetVideoEncoderConfigurationOptionsResponse'), 'Options');
  const encodings: EncodingOptions[] = [];
  for (const enc of ENCODINGS) {
    const base = child(opts, enc);
    const ext = child(opts, 'Extension', enc);
    if (!isNode(base) && !isNode(ext)) continue;
    const pick = (name: string): unknown => child(base, name) ?? child(ext, name);
    const resolutions = asArray(pick('ResolutionsAvailable'))
      .map(resolution)
      .filter((r): r is Resolution => r !== undefined);
    const profilesTag = enc === 'H264' ? 'H264ProfilesSupported' : 'Mpeg4ProfilesSupported';
    encodings.push({
      encoding: enc,
      resolutions,
      frameRateRange: range(pick('FrameRateRange')),
      encodingIntervalRange: range(pick('EncodingIntervalRange')),
      govLengthRange: range(pick('GovLengthRange')),
      bitrateRange: range(child(ext, 'BitrateRange')),
      profiles: asArray(pick(profilesTag))
        .map((v) => text(v))
        .filter((v): v is string => v !== undefined),
    });
  }
  return { qualityRange: range(child(opts, 'QualityRange')), encodings };
}
