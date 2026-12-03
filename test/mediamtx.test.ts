import { describe, expect, it } from 'vitest';
import { MediaMtxClient } from '../server/media/mediamtx.js';

function recorder(existing: boolean) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const impl = ((url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const status = (init?.method ?? 'GET') === 'GET' && !existing ? 404 : 200;
    return Promise.resolve(new Response('{}', { status }));
  }) as typeof fetch;
  return { impl, calls };
}

describe('MediaMtxClient.upsertPath', () => {
  it('adds a missing path pulling over UDP with any-port (E31Q default)', async () => {
    const { impl, calls } = recorder(false);
    await new MediaMtxClient('http://127.0.0.1:9997/', impl).upsertPath('cam1_main', 'rtsp://u:p@cam/x');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET http://127.0.0.1:9997/v3/config/paths/get/cam1_main',
      'POST http://127.0.0.1:9997/v3/config/paths/add/cam1_main',
    ]);
    expect(calls[1]?.body).toEqual({
      source: 'rtsp://u:p@cam/x',
      rtspTransport: 'udp',
      rtspAnyPort: true,
      sourceOnDemand: true,
      sourceOnDemandStartTimeout: '15s',
      sourceOnDemandCloseAfter: '15s',
    });
  });

  it('patches an existing path; tcp disables any-port', async () => {
    const { impl, calls } = recorder(true);
    await new MediaMtxClient('http://127.0.0.1:9997', impl, 'tcp').upsertPath('cam1_sub', 'rtsp://cam/y');
    expect(calls[1]?.method).toBe('PATCH');
    expect(calls[1]?.body).toMatchObject({ rtspTransport: 'tcp', rtspAnyPort: false });
  });
});
