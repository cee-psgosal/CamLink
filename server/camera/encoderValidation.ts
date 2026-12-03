import type { EncoderUpdateDto } from '../../shared/api-types.js';
import { CameraError } from '../onvif/errors.js';
import type { Range, VideoEncoderConfiguration, VideoEncoderOptions } from '../onvif/types.js';

function inRange(value: number, r: Range | undefined): boolean {
  return r === undefined || (value >= r.min && value <= r.max);
}

/**
 * Validates a requested change against the camera's own GetVideoEncoderConfigurationOptions
 * (no hardcoded ranges) and returns the full configuration to send.
 */
export function applyEncoderChange(
  current: VideoEncoderConfiguration,
  options: VideoEncoderOptions | undefined,
  change: EncoderUpdateDto,
): VideoEncoderConfiguration {
  if (!options) {
    throw new CameraError(
      'CAMERA_UNSUPPORTED',
      'Camera did not report encoder options, so changes cannot be validated safely',
    );
  }
  const enc = options.encodings.find((e) => e.encoding === current.encoding);
  if (!enc) {
    throw new CameraError('CAMERA_UNSUPPORTED', `Camera reports no options for ${current.encoding} encoding`);
  }

  const problems: Record<string, string> = {};
  const next: VideoEncoderConfiguration = { ...current, resolution: { ...current.resolution } };

  if (change.width !== undefined || change.height !== undefined) {
    if (change.width === undefined || change.height === undefined) {
      problems.resolution = 'width and height must be changed together';
    } else if (!enc.resolutions.some((r) => r.width === change.width && r.height === change.height)) {
      problems.resolution = `${change.width}x${change.height} is not offered; allowed: ${enc.resolutions
        .map((r) => `${r.width}x${r.height}`)
        .join(', ')}`;
    } else {
      next.resolution = { width: change.width, height: change.height };
    }
  }

  if (change.frameRateLimit !== undefined) {
    if (!inRange(change.frameRateLimit, enc.frameRateRange)) {
      problems.frameRateLimit = `must be between ${enc.frameRateRange?.min} and ${enc.frameRateRange?.max}`;
    } else {
      next.frameRateLimit = change.frameRateLimit;
    }
  }

  if (change.bitrateLimit !== undefined) {
    if (!enc.bitrateRange) {
      problems.bitrateLimit = 'camera does not report a bitrate range; refusing to guess';
    } else if (!inRange(change.bitrateLimit, enc.bitrateRange)) {
      problems.bitrateLimit = `must be between ${enc.bitrateRange.min} and ${enc.bitrateRange.max} kbit/s`;
    } else {
      next.bitrateLimit = change.bitrateLimit;
    }
  }

  // Keep GOP length inside the advertised range if fps changed (some firmware rejects GOP < fps).
  if (next.govLength !== undefined && enc.govLengthRange && !inRange(next.govLength, enc.govLengthRange)) {
    next.govLength = Math.min(Math.max(next.govLength, enc.govLengthRange.min), enc.govLengthRange.max);
  }

  if (Object.keys(problems).length > 0) {
    throw new CameraError('VALIDATION', 'Requested encoder settings are not allowed by the camera', { problems });
  }
  return next;
}
