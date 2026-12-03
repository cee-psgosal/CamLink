import { describe, expect, it } from 'vitest';
import { defaultImaging, validateImagingChange } from '../server/camera/imagingValidation.js';
import { isUnsupportedFault } from '../server/onvif/client.js';
import { CameraError } from '../server/onvif/errors.js';
import { parseImagingOptions, parseImagingSettings } from '../server/onvif/parse.js';
import { setImagingSettings, systemReboot } from '../server/onvif/requests.js';
import { buildEnvelope } from '../server/onvif/soap.js';
import { child, parseFault, soapBody, text } from '../server/onvif/xml.js';
import { fixture } from './helpers.js';

// Recorded from the real CP Plus camera at 172.16.16.172 (2026-11-30).
describe('imaging parsing (recorded)', () => {
  it('reads current settings', () => {
    expect(parseImagingSettings(soapBody(fixture('recorded/GetImagingSettings.xml')))).toEqual({
      brightness: 50,
      contrast: 50,
      sharpness: 50,
    });
  });

  it('reads allowed ranges; unsupported controls are absent', () => {
    const o = parseImagingOptions(soapBody(fixture('recorded/GetImagingOptions.xml')));
    expect(o).toEqual({
      brightness: { min: 0, max: 100 },
      contrast: { min: 0, max: 100 },
      sharpness: { min: 0, max: 100 },
    });
    expect(o.colorSaturation).toBeUndefined();
  });

  it('two-way audio: the camera has no audio outputs (ONVIF backchannel unsupported)', () => {
    const fault = parseFault(soapBody(fixture('recorded/Fault.GetAudioOutputs.xml')));
    expect(fault?.subcodes).toContain('ActionNotSupported');
    expect(isUnsupportedFault(fault)).toBe(true);
  });
});

describe('imaging requests', () => {
  it('SetImagingSettings sends only given controls, in schema order, persisted', () => {
    const xml = setImagingSettings('V_SRC_1', { sharpness: 60, brightness: 40 });
    expect(xml.indexOf('<tt:Brightness>40')).toBeLessThan(xml.indexOf('<tt:Sharpness>60'));
    expect(xml).not.toContain('Contrast');
    const s = soapBody(buildEnvelope(xml)).SetImagingSettings;
    expect(text(child(s, 'VideoSourceToken'))).toBe('V_SRC_1');
    expect(text(child(s, 'ForcePersistence'))).toBe('true');
  });

  it('SystemReboot body', () => {
    expect(soapBody(buildEnvelope(systemReboot()))).toHaveProperty('SystemReboot');
  });
});

describe('defaultImaging', () => {
  it('is the midpoint of each range the camera reports (50 on these cameras)', () => {
    const recorded = parseImagingOptions(soapBody(fixture('recorded/GetImagingOptions.xml')));
    expect(defaultImaging(recorded)).toEqual({ brightness: 50, contrast: 50, sharpness: 50 });
  });

  it('rounds and skips controls the camera lacks', () => {
    expect(defaultImaging({ brightness: { min: 0, max: 255 }, sharpness: { min: -1, max: 1 } })).toEqual({
      brightness: 128,
      sharpness: 0,
    });
    expect(defaultImaging({})).toEqual({});
  });
});

describe('validateImagingChange', () => {
  const options = { brightness: { min: 0, max: 100 }, contrast: { min: 0, max: 100 } };

  it('passes values inside the camera ranges', () => {
    expect(validateImagingChange({ brightness: 70, contrast: 0 }, options)).toEqual({ brightness: 70, contrast: 0 });
  });

  it('rejects out-of-range values and controls the camera lacks', () => {
    try {
      validateImagingChange({ brightness: 120, colorSaturation: 50 }, options);
      throw new Error('expected rejection');
    } catch (e) {
      expect(e).toBeInstanceOf(CameraError);
      expect((e as CameraError).details?.problems).toEqual({
        brightness: 'must be between 0 and 100',
        colorSaturation: 'not supported by this camera',
      });
    }
  });

  it('rejects an empty change', () => {
    expect(() => validateImagingChange({}, options)).toThrow(/No image settings/);
  });
});
