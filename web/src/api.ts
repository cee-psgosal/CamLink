import type {
  ApiError,
  CameraSummaryDto,
  DeviceInfoDto,
  EncoderConfigDto,
  EncoderUpdateDto,
  EncoderViewDto,
  HealthDto,
  PtzInfoDto,
  PtzPresetDto,
  StreamDto,
  TimeStatusDto,
} from '../../shared/api-types';

export class ApiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, body: ApiError['error']) {
    super(body.message);
    this.code = body.code;
    this.status = status;
    this.details = body.details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let err: ApiError['error'] = { code: 'HTTP_' + res.status, message: res.statusText || 'Request failed' };
    try {
      err = ((await res.json()) as ApiError).error;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(res.status, err);
  }
  return (await res.json()) as T;
}

const base = (id: string) => `/api/cameras/${encodeURIComponent(id)}`;

export const api = {
  cameras: () => request<CameraSummaryDto[]>('/api/cameras'),
  health: (id: string) => request<HealthDto>(`${base(id)}/health`),
  info: (id: string) => request<DeviceInfoDto>(`${base(id)}/info`),
  time: (id: string) => request<TimeStatusDto>(`${base(id)}/time`),
  syncTime: (id: string) => request<TimeStatusDto>(`${base(id)}/time/sync`, { method: 'POST' }),
  streams: (id: string) => request<StreamDto[]>(`${base(id)}/streams`),
  encoders: (id: string) => request<EncoderViewDto[]>(`${base(id)}/encoders`),
  updateEncoder: (id: string, token: string, body: EncoderUpdateDto) =>
    request<EncoderConfigDto>(`${base(id)}/encoders/${encodeURIComponent(token)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),

  ptzInfo: (id: string) => request<PtzInfoDto>(`${base(id)}/ptz`),
  ptzMove: (id: string, x: number, y: number) => send(`${base(id)}/ptz/move`, 'POST', { x, y }),
  ptzStop: (id: string) => send(`${base(id)}/ptz/stop`, 'POST'),
  ptzHome: (id: string) => send(`${base(id)}/ptz/home`, 'POST'),
  presets: (id: string) => request<PtzPresetDto[]>(`${base(id)}/ptz/presets`),
  savePreset: (id: string, name: string) =>
    request<PtzPresetDto>(`${base(id)}/ptz/presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  gotoPreset: (id: string, token: string) => send(`${base(id)}/ptz/presets/${encodeURIComponent(token)}/goto`, 'POST'),
  removePreset: (id: string, token: string) => send(`${base(id)}/ptz/presets/${encodeURIComponent(token)}`, 'DELETE'),
};

/** For endpoints that answer 204 No Content. */
async function send(path: string, method: string, body?: unknown): Promise<void> {
  const res = await fetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    let err: ApiError['error'] = { code: 'HTTP_' + res.status, message: res.statusText || 'Request failed' };
    try {
      err = ((await res.json()) as ApiError).error;
    } catch {
      /* non-JSON error */
    }
    throw new ApiRequestError(res.status, err);
  }
}
