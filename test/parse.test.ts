import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CameraError } from '../server/onvif/errors.js';
import * as p from '../server/onvif/parse.js';
import { parseFault, soapBody } from '../server/onvif/xml.js';
import { FIXTURES, fixture } from './helpers.js';

const body = (name: string) => soapBody(fixture(name));

describe('response parsing', () => {
  it('GetDeviceInformation', () => {
    expect(p.parseDeviceInformation(body('GetDeviceInformation.xml'))).toEqual({
      manufacturer: 'CP PLUS',
      model: 'CP-E31Q',
      firmwareVersion: 'V1.0.0.20240101',
      serialNumber: 'TESTSERIAL0001',
      hardwareId: 'E31Q',
    });
  });

  it('GetSystemDateAndTime with UTC', () => {
    expect(p.parseSystemDateAndTime(body('GetSystemDateAndTime.xml'))).toEqual({
      utc: new Date('2026-11-27T09:41:07Z'),
      dateTimeType: 'NTP',
      daylightSavings: false,
      timeZone: 'IST-5:30',
      approximate: false,
    });
  });

  it('GetSystemDateAndTime with only LocalDateTime is flagged approximate', () => {
    const dt = p.parseSystemDateAndTime(body('GetSystemDateAndTime.localOnly.xml'));
    expect(dt.approximate).toBe(true);
    expect(dt.utc.toISOString()).toBe('1970-01-01T00:00:12.000Z');
    expect(dt.timeZone).toBeUndefined();
  });

  it('GetCapabilities returns the advertised media XAddr', () => {
    expect(p.parseCapabilities(body('GetCapabilities.xml'), 'fallback')).toEqual({
      device: 'http://192.168.137.210:8000/onvif/device_service',
      media: 'http://192.168.1.10:8000/onvif/media_service',
    });
  });

  it('GetProfiles with encoder configurations', () => {
    const profiles = p.parseProfiles(body('GetProfiles.xml'));
    expect(profiles.map((x) => x.token)).toEqual(['PROFILE_459789931', 'PROFILE_459789929']);
    const main = profiles[1]!;
    expect(main.name).toBe('MainStream');
    expect(main.videoSourceToken).toBe('VS_1');
    expect(main.videoEncoder).toEqual({
      token: 'VEC_1',
      name: 'VEC_1',
      useCount: 1,
      encoding: 'H264',
      resolution: { width: 2304, height: 1296 },
      quality: 4,
      frameRateLimit: 20,
      encodingInterval: 1,
      bitrateLimit: 2048,
      govLength: 40,
      h264Profile: 'High',
      multicast: { addressType: 'IPv4', ipv4Address: '0.0.0.0', ipv6Address: undefined, port: 0, ttl: 0, autoStart: false },
      sessionTimeout: 'PT60S',
    });
  });

  it('GetStreamUri / GetSnapshotUri (entities decoded)', () => {
    expect(p.parseStreamUri(body('GetStreamUri.main.xml'))).toBe(
      'rtsp://192.168.137.210:5543/a1b2c3d4e5f60718293a4b5c6d7e8f90/live/channel0',
    );
    expect(p.parseSnapshotUri(body('GetSnapshotUri.xml'))).toBe(
      'http://192.168.137.210:8000/onvif/snapshot?channel=0&subtype=0',
    );
  });

  it('GetVideoEncoderConfigurationOptions merges base + Extension (bitrate)', () => {
    const o = p.parseVideoEncoderOptions(body('GetVideoEncoderConfigurationOptions.main.xml'));
    expect(o.qualityRange).toEqual({ min: 1, max: 6 });
    expect(o.encodings).toHaveLength(1);
    expect(o.encodings[0]).toEqual({
      encoding: 'H264',
      resolutions: [
        { width: 2304, height: 1296 },
        { width: 1920, height: 1080 },
        { width: 1280, height: 720 },
      ],
      frameRateRange: { min: 1, max: 25 },
      encodingIntervalRange: { min: 1, max: 1 },
      govLengthRange: { min: 1, max: 100 },
      bitrateRange: { min: 256, max: 4096 },
      profiles: ['Baseline', 'Main', 'High'],
    });
  });

  it('options without Extension have no bitrate range', () => {
    const o = p.parseVideoEncoderOptions(body('GetVideoEncoderConfigurationOptions.noBitrate.xml'));
    expect(o.encodings[0]?.bitrateRange).toBeUndefined();
    expect(o.encodings[0]?.resolutions).toEqual([
      { width: 640, height: 360 },
      { width: 352, height: 288 },
    ]);
  });

  it('throws CAMERA_BAD_RESPONSE for the wrong response type', () => {
    expect(() => p.parseProfiles(body('GetDeviceInformation.xml'))).toThrow(CameraError);
  });

  it('throws for non-SOAP or malformed documents', () => {
    expect(() => soapBody('<html><body>login</body></html>')).toThrow(/not a SOAP envelope/);
    expect(() => soapBody('<a><b></a>')).toThrow(CameraError);
  });
});

describe('fault parsing', () => {
  it('NotAuthorized', () => {
    expect(parseFault(body('Fault.NotAuthorized.xml'))).toEqual({
      code: 'Sender',
      subcodes: ['NotAuthorized'],
      reason: 'Sender not Authorized',
    });
  });

  it('nested subcodes', () => {
    expect(parseFault(body('Fault.ActionNotSupported.xml'))?.subcodes).toEqual(['ActionNotSupported', 'NoSnapshot']);
  });

  it('no fault in a normal response', () => {
    expect(parseFault(body('GetProfiles.xml'))).toBeUndefined();
  });
});

// Real responses captured with `npm run record-fixtures` (absent until the camera is reachable).
const recordedDir = join(FIXTURES, 'recorded');
const recorded = existsSync(recordedDir) ? readdirSync(recordedDir).filter((f) => f.endsWith('.xml') && !f.startsWith('Fault.')) : [];
const parsers: Record<string, (b: ReturnType<typeof soapBody>) => unknown> = {
  GetSystemDateAndTime: p.parseSystemDateAndTime,
  GetCapabilities: (b) => p.parseCapabilities(b, ''),
  GetDeviceInformation: p.parseDeviceInformation,
  GetProfiles: p.parseProfiles,
  GetStreamUri: p.parseStreamUri,
  GetSnapshotUri: p.parseSnapshotUri,
  GetVideoEncoderConfigurationOptions: p.parseVideoEncoderOptions,
  GetImagingSettings: p.parseImagingSettings,
  GetImagingOptions: p.parseImagingOptions,
};

const rec = (f: string) => soapBody(readFileSync(join(recordedDir, f), 'utf8'));

// Facts observed on the real E31Q (recorded 2026-11-27). Skipped when recordings are absent.
describe.skipIf(!existsSync(join(recordedDir, 'GetProfiles.xml')))('CP Plus E31Q quirks (recorded)', () => {
  it('main/sub profiles parse with H264 encoders', () => {
    const profiles = p.parseProfiles(rec('GetProfiles.xml'));
    expect(profiles.length).toBeGreaterThanOrEqual(2);
    expect(profiles.every((x) => x.videoEncoder?.encoding === 'H264')).toBe(true);
  });

  it('encoder options carry no bitrate range (no Options/Extension)', () => {
    const file = recorded.find((f) => f.startsWith('GetVideoEncoderConfigurationOptions.'))!;
    const h264 = p.parseVideoEncoderOptions(rec(file)).encodings.find((e) => e.encoding === 'H264');
    expect(h264?.resolutions.length).toBeGreaterThan(0);
    expect(h264?.frameRateRange).toBeDefined();
    expect(h264?.bitrateRange).toBeUndefined();
  });

  it('snapshot URI may advertise a stale host — client pins it', () => {
    const file = recorded.find((f) => f.startsWith('GetSnapshotUri.'))!;
    const uri = p.parseSnapshotUri(rec(file));
    expect(uri).toMatch(/^http:\/\//);
  });
});

describe.skipIf(recorded.length === 0)('recorded camera fixtures', () => {
  it.each(recorded)('%s parses', (file) => {
    const op = file.split('.')[0]!;
    const parse = parsers[op];
    expect(parse, `no parser for ${op}`).toBeDefined();
    expect(() => parse!(soapBody(readFileSync(join(recordedDir, file), 'utf8')))).not.toThrow();
  });
});
