import { describe, expect, it } from 'vitest';
import { classifyProfiles } from '../server/camera/OnvifCameraService.js';
import { applyEncoderChange } from '../server/camera/encoderValidation.js';
import { CameraError } from '../server/onvif/errors.js';
import { parseProfiles, parseVideoEncoderOptions } from '../server/onvif/parse.js';
import { soapBody } from '../server/onvif/xml.js';
import { fixture } from './helpers.js';

const profiles = parseProfiles(soapBody(fixture('GetProfiles.xml')));
const main = profiles.find((p) => p.token === 'PROFILE_459789929')!.videoEncoder!;
const options = parseVideoEncoderOptions(soapBody(fixture('GetVideoEncoderConfigurationOptions.main.xml')));
const noBitrate = parseVideoEncoderOptions(soapBody(fixture('GetVideoEncoderConfigurationOptions.noBitrate.xml')));

function validationProblems(fn: () => unknown): Record<string, string> {
  try {
    fn();
  } catch (err) {
    if (err instanceof CameraError && err.code === 'VALIDATION') return err.details?.problems as Record<string, string>;
    throw err;
  }
  throw new Error('expected validation error');
}

describe('classifyProfiles', () => {
  it('picks main/sub by resolution, not by order', () => {
    expect(Object.fromEntries(classifyProfiles(profiles))).toEqual({
      PROFILE_459789929: 'main',
      PROFILE_459789931: 'sub',
    });
  });
});

describe('applyEncoderChange', () => {
  it('applies allowed resolution, fps and bitrate', () => {
    const next = applyEncoderChange(main, options, { width: 1920, height: 1080, frameRateLimit: 15, bitrateLimit: 1024 });
    expect(next).toEqual({ ...main, resolution: { width: 1920, height: 1080 }, frameRateLimit: 15, bitrateLimit: 1024 });
    expect(main.resolution).toEqual({ width: 2304, height: 1296 }); // input not mutated
  });

  it('rejects a resolution the camera does not offer', () => {
    expect(validationProblems(() => applyEncoderChange(main, options, { width: 3840, height: 2160 })).resolution).toMatch(
      /not offered; allowed: 2304x1296, 1920x1080, 1280x720/,
    );
  });

  it('requires width and height together', () => {
    expect(validationProblems(() => applyEncoderChange(main, options, { width: 1920 })).resolution).toMatch(/together/);
  });

  it('enforces the camera-reported fps and bitrate ranges', () => {
    const problems = validationProblems(() => applyEncoderChange(main, options, { frameRateLimit: 30, bitrateLimit: 8000 }));
    expect(problems.frameRateLimit).toBe('must be between 1 and 25');
    expect(problems.bitrateLimit).toBe('must be between 256 and 4096 kbit/s');
  });

  it('refuses bitrate changes when the camera reports no range', () => {
    expect(validationProblems(() => applyEncoderChange(main, noBitrate, { bitrateLimit: 1000 })).bitrateLimit).toMatch(
      /refusing to guess/,
    );
  });

  it('refuses changes when options are unavailable', () => {
    expect(() => applyEncoderChange(main, undefined, { frameRateLimit: 10 })).toThrow(/cannot be validated/);
  });
});
