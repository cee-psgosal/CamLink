import { escapeXml, NS } from './soap.js';
import type { ImagingSettings, VideoEncoderConfiguration } from './types.js';

/** SOAP Body payloads for the ONVIF operations we use. All values are XML-escaped. */

export const getCapabilities = (): string =>
  `<tds:GetCapabilities xmlns:tds="${NS.device}"><tds:Category>All</tds:Category></tds:GetCapabilities>`;

export const getDeviceInformation = (): string => `<tds:GetDeviceInformation xmlns:tds="${NS.device}"/>`;

export const getSystemDateAndTime = (): string => `<tds:GetSystemDateAndTime xmlns:tds="${NS.device}"/>`;

/** Sets the camera clock manually to `utc`, keeping its existing time zone (if it reported one). */
export function setSystemDateAndTime(utc: Date, timeZone: string | undefined, daylightSavings: boolean): string {
  const tz = timeZone ? `<tds:TimeZone><tt:TZ>${escapeXml(timeZone)}</tt:TZ></tds:TimeZone>` : '';
  return (
    `<tds:SetSystemDateAndTime xmlns:tds="${NS.device}" xmlns:tt="${NS.schema}">` +
    '<tds:DateTimeType>Manual</tds:DateTimeType>' +
    `<tds:DaylightSavings>${daylightSavings}</tds:DaylightSavings>` +
    tz +
    '<tds:UTCDateTime>' +
    `<tt:Date><tt:Year>${utc.getUTCFullYear()}</tt:Year><tt:Month>${utc.getUTCMonth() + 1}</tt:Month><tt:Day>${utc.getUTCDate()}</tt:Day></tt:Date>` +
    `<tt:Time><tt:Hour>${utc.getUTCHours()}</tt:Hour><tt:Minute>${utc.getUTCMinutes()}</tt:Minute><tt:Second>${utc.getUTCSeconds()}</tt:Second></tt:Time>` +
    '</tds:UTCDateTime>' +
    '</tds:SetSystemDateAndTime>'
  );
}

export const getProfiles = (): string => `<trt:GetProfiles xmlns:trt="${NS.media}"/>`;

export function getStreamUri(profileToken: string): string {
  return (
    `<trt:GetStreamUri xmlns:trt="${NS.media}" xmlns:tt="${NS.schema}">` +
    '<trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>' +
    `<trt:ProfileToken>${escapeXml(profileToken)}</trt:ProfileToken>` +
    '</trt:GetStreamUri>'
  );
}

export function getSnapshotUri(profileToken: string): string {
  return `<trt:GetSnapshotUri xmlns:trt="${NS.media}"><trt:ProfileToken>${escapeXml(profileToken)}</trt:ProfileToken></trt:GetSnapshotUri>`;
}

export function getVideoEncoderConfigurationOptions(configurationToken: string, profileToken?: string): string {
  return (
    `<trt:GetVideoEncoderConfigurationOptions xmlns:trt="${NS.media}">` +
    `<trt:ConfigurationToken>${escapeXml(configurationToken)}</trt:ConfigurationToken>` +
    (profileToken ? `<trt:ProfileToken>${escapeXml(profileToken)}</trt:ProfileToken>` : '') +
    '</trt:GetVideoEncoderConfigurationOptions>'
  );
}

export const systemReboot = (): string => `<tds:SystemReboot xmlns:tds="${NS.device}"/>`;

// ---------- Imaging (ver20) ----------

export const getImagingSettings = (videoSourceToken: string): string =>
  `<timg:GetImagingSettings xmlns:timg="${NS.imaging}"><timg:VideoSourceToken>${escapeXml(videoSourceToken)}</timg:VideoSourceToken></timg:GetImagingSettings>`;

export const getImagingOptions = (videoSourceToken: string): string =>
  `<timg:GetOptions xmlns:timg="${NS.imaging}"><timg:VideoSourceToken>${escapeXml(videoSourceToken)}</timg:VideoSourceToken></timg:GetOptions>`;

/**
 * Sets only the given image controls. Element order follows tt:ImagingSettings20
 * (Brightness, ColorSaturation, Contrast, Sharpness) — strict parsers reject other orders.
 */
export function setImagingSettings(videoSourceToken: string, s: ImagingSettings): string {
  const el = (tag: string, v: number | undefined) => (v === undefined ? '' : `<tt:${tag}>${Number(v)}</tt:${tag}>`);
  return (
    `<timg:SetImagingSettings xmlns:timg="${NS.imaging}" xmlns:tt="${NS.schema}">` +
    `<timg:VideoSourceToken>${escapeXml(videoSourceToken)}</timg:VideoSourceToken>` +
    '<timg:ImagingSettings>' +
    el('Brightness', s.brightness) +
    el('ColorSaturation', s.colorSaturation) +
    el('Contrast', s.contrast) +
    el('Sharpness', s.sharpness) +
    '</timg:ImagingSettings>' +
    '<timg:ForcePersistence>true</timg:ForcePersistence>' +
    '</timg:SetImagingSettings>'
  );
}

// ---------- PTZ (ver20) ----------

const clampUnit = (v: number) => Math.max(-1, Math.min(1, v));
/** Generic velocity values are in [-1, 1]; keep at most 3 decimals so the XML stays short. */
const unit = (v: number) => String(Math.round(clampUnit(v) * 1000) / 1000);

/**
 * Pan/tilt at a velocity. `timeoutSeconds` makes the camera stop by itself, so a lost Stop
 * (flaky Wi-Fi) can't leave it spinning.
 */
export function continuousMove(profileToken: string, x: number, y: number, timeoutSeconds: number): string {
  return (
    `<tptz:ContinuousMove xmlns:tptz="${NS.ptz}" xmlns:tt="${NS.schema}">` +
    `<tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>` +
    `<tptz:Velocity><tt:PanTilt x="${unit(x)}" y="${unit(y)}"/></tptz:Velocity>` +
    `<tptz:Timeout>PT${Math.max(1, Math.round(timeoutSeconds))}S</tptz:Timeout>` +
    '</tptz:ContinuousMove>'
  );
}

export function ptzStop(profileToken: string): string {
  return (
    `<tptz:Stop xmlns:tptz="${NS.ptz}">` +
    `<tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>` +
    '<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom>' +
    '</tptz:Stop>'
  );
}

export const getPresets = (profileToken: string): string =>
  `<tptz:GetPresets xmlns:tptz="${NS.ptz}"><tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken></tptz:GetPresets>`;

export const gotoPreset = (profileToken: string, presetToken: string): string =>
  `<tptz:GotoPreset xmlns:tptz="${NS.ptz}"><tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>` +
  `<tptz:PresetToken>${escapeXml(presetToken)}</tptz:PresetToken></tptz:GotoPreset>`;

export const setPreset = (profileToken: string, name: string): string =>
  `<tptz:SetPreset xmlns:tptz="${NS.ptz}"><tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>` +
  `<tptz:PresetName>${escapeXml(name)}</tptz:PresetName></tptz:SetPreset>`;

export const removePreset = (profileToken: string, presetToken: string): string =>
  `<tptz:RemovePreset xmlns:tptz="${NS.ptz}"><tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken>` +
  `<tptz:PresetToken>${escapeXml(presetToken)}</tptz:PresetToken></tptz:RemovePreset>`;

export const gotoHomePosition = (profileToken: string): string =>
  `<tptz:GotoHomePosition xmlns:tptz="${NS.ptz}"><tptz:ProfileToken>${escapeXml(profileToken)}</tptz:ProfileToken></tptz:GotoHomePosition>`;

/** ONVIF requires the full configuration on Set; every field is serialized from `c`. */
export function setVideoEncoderConfiguration(c: VideoEncoderConfiguration): string {
  const h264 =
    c.encoding === 'H264'
      ? '<tt:H264>' +
        `<tt:GovLength>${c.govLength ?? c.frameRateLimit * 2}</tt:GovLength>` +
        `<tt:H264Profile>${escapeXml(c.h264Profile ?? 'Main')}</tt:H264Profile>` +
        '</tt:H264>'
      : '';
  const m = c.multicast ?? {
    addressType: 'IPv4',
    ipv4Address: '0.0.0.0',
    ipv6Address: undefined,
    port: 0,
    ttl: 0,
    autoStart: false,
  };
  const address =
    m.addressType === 'IPv6'
      ? `<tt:Type>IPv6</tt:Type><tt:IPv6Address>${escapeXml(m.ipv6Address ?? '::')}</tt:IPv6Address>`
      : `<tt:Type>IPv4</tt:Type><tt:IPv4Address>${escapeXml(m.ipv4Address ?? '0.0.0.0')}</tt:IPv4Address>`;
  return (
    `<trt:SetVideoEncoderConfiguration xmlns:trt="${NS.media}" xmlns:tt="${NS.schema}">` +
    `<trt:Configuration token="${escapeXml(c.token)}">` +
    `<tt:Name>${escapeXml(c.name)}</tt:Name>` +
    `<tt:UseCount>${c.useCount}</tt:UseCount>` +
    `<tt:Encoding>${escapeXml(c.encoding)}</tt:Encoding>` +
    `<tt:Resolution><tt:Width>${c.resolution.width}</tt:Width><tt:Height>${c.resolution.height}</tt:Height></tt:Resolution>` +
    `<tt:Quality>${c.quality}</tt:Quality>` +
    '<tt:RateControl>' +
    `<tt:FrameRateLimit>${c.frameRateLimit}</tt:FrameRateLimit>` +
    `<tt:EncodingInterval>${c.encodingInterval}</tt:EncodingInterval>` +
    `<tt:BitrateLimit>${c.bitrateLimit}</tt:BitrateLimit>` +
    '</tt:RateControl>' +
    h264 +
    `<tt:Multicast><tt:Address>${address}</tt:Address><tt:Port>${m.port}</tt:Port><tt:TTL>${m.ttl}</tt:TTL><tt:AutoStart>${m.autoStart}</tt:AutoStart></tt:Multicast>` +
    `<tt:SessionTimeout>${escapeXml(c.sessionTimeout)}</tt:SessionTimeout>` +
    '</trt:Configuration>' +
    '<trt:ForcePersistence>true</trt:ForcePersistence>' +
    '</trt:SetVideoEncoderConfiguration>'
  );
}
