export type CameraErrorCode =
  | 'CAMERA_OFFLINE'
  | 'CAMERA_TIMEOUT'
  | 'CAMERA_AUTH'
  | 'CAMERA_FAULT'
  | 'CAMERA_UNSUPPORTED'
  | 'CAMERA_BAD_RESPONSE'
  | 'RELAY_UNAVAILABLE'
  | 'VALIDATION'
  | 'NOT_FOUND';

/**
 * Typed error for everything that can go wrong talking to a camera.
 * `details` is sent to the frontend, so it must never contain credentials.
 */
export class CameraError extends Error {
  readonly code: CameraErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: CameraErrorCode, message: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CameraError';
    this.code = code;
    this.details = details;
  }
}

export function isCameraError(err: unknown): err is CameraError {
  return err instanceof CameraError;
}

const STATUS: Record<CameraErrorCode, number> = {
  CAMERA_OFFLINE: 503,
  CAMERA_TIMEOUT: 504,
  CAMERA_AUTH: 502,
  CAMERA_FAULT: 502,
  CAMERA_UNSUPPORTED: 501,
  CAMERA_BAD_RESPONSE: 502,
  RELAY_UNAVAILABLE: 503,
  VALIDATION: 400,
  NOT_FOUND: 404,
};

export function httpStatusFor(code: CameraErrorCode): number {
  return STATUS[code];
}
