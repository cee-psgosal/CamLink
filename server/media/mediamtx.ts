import { CameraError } from '../onvif/errors.js';

export interface PathStatus {
  name: string;
  ready: boolean;
  tracks: string[];
  bytesReceived: number;
  readers: number;
}

interface ApiPath {
  name?: string;
  ready?: boolean;
  tracks?: string[];
  bytesReceived?: number;
  readers?: unknown[];
}

/**
 * Minimal MediaMTX control-API (v3) client. Paths are configured at runtime with the
 * ONVIF-resolved RTSP URL, so nothing camera-specific lives in mediamtx.yml.
 * The path `source` contains credentials: it is sent only to this local API and never logged.
 */
export type RtspTransport = 'udp' | 'tcp' | 'automatic';

export class MediaMtxClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly transport: RtspTransport;

  /**
   * `transport` defaults to UDP: the CP Plus E31Q's RTSP server ("minirtsp") sends a burst over
   * RTSP-interleaved TCP and then stalls, while UDP streams continuously.
   */
  constructor(apiUrl: string, fetchImpl: typeof fetch = fetch, transport: RtspTransport = 'udp') {
    this.base = apiUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.transport = transport;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? null : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      throw new CameraError('RELAY_UNAVAILABLE', `MediaMTX API at ${this.base} is unreachable — is the relay running?`, undefined, {
        cause: err,
      });
    }
  }

  private async expectOk(res: Response, what: string): Promise<void> {
    if (res.ok) {
      await res.body?.cancel();
      return;
    }
    // MediaMTX errors are short JSON ({"error": "..."}); only surface the message, never the request.
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j.error) msg += `: ${j.error}`;
    } catch {
      /* ignore */
    }
    throw new CameraError('RELAY_UNAVAILABLE', `MediaMTX ${what} failed (${msg})`);
  }

  /**
   * Creates or updates a path that pulls `source` over RTSP **on demand** — only while someone
   * watches it. The E31Q serves ~2 RTSP sessions and its Wi-Fi drops packets under load, so
   * pulling main + sub permanently starved the stream being watched.
   */
  async upsertPath(name: string, source: string): Promise<void> {
    const conf = {
      source,
      rtspTransport: this.transport,
      // The E31Q omits server_port in its SETUP reply; accept RTP from any camera port.
      rtspAnyPort: this.transport !== 'tcp',
      sourceOnDemand: true,
      sourceOnDemandStartTimeout: '15s',
      sourceOnDemandCloseAfter: '15s',
    };
    const encoded = encodeURIComponent(name);
    const existing = await this.request('GET', `/v3/config/paths/get/${encoded}`);
    await existing.body?.cancel();
    if (existing.ok) {
      await this.expectOk(await this.request('PATCH', `/v3/config/paths/patch/${encoded}`, conf), `update of path ${name}`);
    } else if (existing.status === 404) {
      await this.expectOk(await this.request('POST', `/v3/config/paths/add/${encoded}`, conf), `creation of path ${name}`);
    } else {
      await this.expectOk(existing, `lookup of path ${name}`);
    }
  }

  async getPathStatus(name: string): Promise<PathStatus | null> {
    const res = await this.request('GET', `/v3/paths/get/${encodeURIComponent(name)}`);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await this.expectOk(res, `status of path ${name}`);
    }
    const p = (await res.json()) as ApiPath;
    return {
      name: p.name ?? name,
      ready: p.ready ?? false,
      tracks: p.tracks ?? [],
      bytesReceived: p.bytesReceived ?? 0,
      readers: p.readers?.length ?? 0,
    };
  }
}
