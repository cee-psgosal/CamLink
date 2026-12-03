import { CameraError } from '../onvif/errors.js';
import { IMAGING_KEYS, type ImagingOptions, type ImagingSettings } from '../onvif/types.js';

/**
 * Factory-default image settings. ONVIF has no "reset imaging" call; these cameras ship with every
 * control at the middle of its range (verified: brightness/contrast/sharpness 50 on 0–100), so the
 * default is the midpoint of each range the camera reports.
 */
export function defaultImaging(options: ImagingOptions): ImagingSettings {
  const out: ImagingSettings = {};
  for (const key of IMAGING_KEYS) {
    const r = options[key];
    if (r) out[key] = Math.round((r.min + r.max) / 2);
  }
  return out;
}

/**
 * Checks a requested image-control change against the camera's GetOptions ranges.
 * Controls the camera doesn't report are refused rather than sent blindly.
 */
export function validateImagingChange(change: ImagingSettings, options: ImagingOptions): ImagingSettings {
  const problems: Record<string, string> = {};
  const out: ImagingSettings = {};
  for (const key of IMAGING_KEYS) {
    const v = change[key];
    if (v === undefined) continue;
    const r = options[key];
    if (!r) problems[key] = 'not supported by this camera';
    else if (v < r.min || v > r.max) problems[key] = `must be between ${r.min} and ${r.max}`;
    else out[key] = v;
  }
  if (Object.keys(problems).length > 0) {
    throw new CameraError('VALIDATION', 'Requested image settings are not allowed by the camera', { problems });
  }
  if (Object.keys(out).length === 0) throw new CameraError('VALIDATION', 'No image settings to change');
  return out;
}
