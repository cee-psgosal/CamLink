import { describe, expect, it } from 'vitest';
import { OnvifClient } from '../server/onvif/client.js';
import { CameraError } from '../server/onvif/errors.js';
import { child, parseXml, text } from '../server/onvif/xml.js';
import { fakeFetch, fixture, networkError, operation } from './helpers.js';

const OK: Record<string, string> = {
  GetSystemDateAndTime: 'GetSystemDateAndTime.xml',
  GetCapabilities: 'GetCapabilities.xml',
  GetDeviceInformation: 'GetDeviceInformation.xml',
  GetProfiles: 'GetProfiles.xml',
  GetSnapshotUri: 'GetSnapshotUri.xml',
};

function makeClient(fetchImpl: typeof fetch, nowIso = '2026-11-27T09:41:07Z') {
  return new OnvifClient({
    host: '192.168.137.210',
    port: 8000,
    username: 'admin',
    password: 'pw',
    timeoutMs: 1000,
    fetch: fetchImpl,
    now: () => new Date(nowIso),
  });
}

const created = (body: string) => text(child(parseXml(body), 'Envelope', 'Header', 'Security', 'UsernameToken', 'Created'));

async function caught(p: Promise<unknown>): Promise<CameraError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CameraError) return err;
    throw err;
  }
  throw new Error('expected rejection');
}

describe('OnvifClient', () => {
  it('pins the media XAddr to the configured camera host', async () => {
    const { fetch, calls } = fakeFetch((r) => ({ body: fixture(OK[operation(r.body)]!) }));
    await makeClient(fetch).getProfiles();
    expect(calls.map((c) => [operation(c.body), c.url])).toEqual([
      ['GetCapabilities', 'http://192.168.137.210:8000/onvif/device_service'],
      // Fixture advertises 192.168.1.10 — must be rewritten to the configured host.
      ['GetProfiles', 'http://192.168.137.210:8000/onvif/media_service'],
    ]);
  });

  it('resolves stream URIs at runtime and pins the host', async () => {
    const { fetch } = fakeFetch((r) => {
      const op = operation(r.body);
      if (op === 'GetStreamUri') {
        return { body: fixture('GetStreamUri.main.xml').replace('192.168.137.210', '10.0.0.5') };
      }
      return { body: fixture(OK[op]!) };
    });
    expect(await makeClient(fetch).getStreamUri('PROFILE_459789929')).toBe(
      'rtsp://192.168.137.210:5543/a1b2c3d4e5f60718293a4b5c6d7e8f90/live/channel0',
    );
  });

  it('applies the camera clock offset to the WS-Security Created timestamp', async () => {
    // Server clock 1 hour ahead of the camera (fixture camera time is 09:41:07Z).
    const { fetch, calls } = fakeFetch((r) => ({ body: fixture(OK[operation(r.body)]!) }));
    const client = makeClient(fetch, '2026-11-27T10:41:07Z');
    await client.syncClock();
    expect(client.clockOffsetSeconds).toBe(-3600);
    await client.getDeviceInformation();
    expect(created(calls.at(-1)!.body)).toBe('2026-11-27T09:41:07Z');
  });

  it('on auth failure resyncs the clock and retries once', async () => {
    let attempts = 0;
    const { fetch, calls } = fakeFetch((r) => {
      const op = operation(r.body);
      if (op === 'GetDeviceInformation' && attempts++ === 0) return { status: 400, body: fixture('Fault.NotAuthorized.xml') };
      return { body: fixture(OK[op]!) };
    });
    const info = await makeClient(fetch, '2026-11-27T10:41:07Z').getDeviceInformation();
    expect(info.model).toBe('CP-E31Q');
    expect(calls.map((c) => operation(c.body))).toEqual(['GetDeviceInformation', 'GetSystemDateAndTime', 'GetDeviceInformation']);
    expect(created(calls[2]!.body)).toBe('2026-11-27T09:41:07Z');
  });

  it('reports camera vs server time when auth keeps failing with skew', async () => {
    const { fetch } = fakeFetch((r) =>
      operation(r.body) === 'GetSystemDateAndTime'
        ? { body: fixture('GetSystemDateAndTime.xml') }
        : { status: 401, body: '' },
    );
    const err = await caught(makeClient(fetch, '2026-11-27T10:41:07Z').getDeviceInformation());
    expect(err.code).toBe('CAMERA_AUTH');
    expect(err.message).toMatch(/differs from server clock by -3600 s/);
    expect(err.details).toMatchObject({
      cameraTime: '2026-11-27T09:41:07.000Z',
      serverTime: '2026-11-27T10:41:07.000Z',
      skewSeconds: -3600,
    });
    expect(JSON.stringify(err.details)).not.toContain('pw');
  });

  it('auth failure without skew points at credentials', async () => {
    const { fetch } = fakeFetch((r) =>
      operation(r.body) === 'GetSystemDateAndTime'
        ? { body: fixture('GetSystemDateAndTime.xml') }
        : { status: 400, body: fixture('Fault.NotAuthorized.xml') },
    );
    const err = await caught(makeClient(fetch).getDeviceInformation());
    expect(err.code).toBe('CAMERA_AUTH');
    expect(err.message).toMatch(/CAMERA_USER/);
    expect(err.details?.skewSeconds).toBe(0);
  });

  it('maps ActionNotSupported to CAMERA_UNSUPPORTED', async () => {
    const { fetch } = fakeFetch((r) =>
      operation(r.body) === 'GetSnapshotUri'
        ? { status: 500, body: fixture('Fault.ActionNotSupported.xml') }
        : { body: fixture(OK[operation(r.body)]!) },
    );
    expect((await caught(makeClient(fetch).getSnapshotUri('P'))).code).toBe('CAMERA_UNSUPPORTED');
  });

  it('maps other faults to CAMERA_FAULT with the reason', async () => {
    const { fetch } = fakeFetch(() => ({ status: 400, body: fixture('Fault.InvalidArgVal.xml') }));
    const err = await caught(makeClient(fetch).getDeviceInformation());
    expect(err.code).toBe('CAMERA_FAULT');
    expect(err.message).toMatch(/not possible to set/);
  });

  it('maps connection refused / unreachable to CAMERA_OFFLINE', async () => {
    for (const code of ['ECONNREFUSED', 'EHOSTUNREACH']) {
      const { fetch } = fakeFetch(() => networkError(code));
      const err = await caught(makeClient(fetch).getDeviceInformation());
      expect(err.code).toBe('CAMERA_OFFLINE');
      expect(err.message).toContain(code);
    }
  });

  it('maps aborts to CAMERA_TIMEOUT', async () => {
    const { fetch } = fakeFetch(() => Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    expect((await caught(makeClient(fetch).getDeviceInformation())).code).toBe('CAMERA_TIMEOUT');
  });

  it('sends at most one request to the camera at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const impl = (async (_url: string, init?: RequestInit) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const op = operation(typeof init?.body === 'string' ? init.body : '');
      return new Response(fixture(OK[op]!));
    }) as typeof fetch;
    const client = makeClient(impl);
    await Promise.all([client.getDeviceInformation(), client.syncClock(), client.getProfiles(), client.getDeviceInformation()]);
    expect(maxInFlight).toBe(1);
  });

  it('keeps the queue going after a failed request', async () => {
    let n = 0;
    const { fetch } = fakeFetch(() => (n++ === 0 ? networkError('ECONNRESET') : { body: fixture('GetDeviceInformation.xml') }));
    const client = makeClient(fetch);
    const [a, b] = await Promise.allSettled([client.setSystemDateAndTimeManual(new Date(), undefined, false), client.getDeviceInformation()]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('fulfilled');
  });

  it('retries a read-only call once after a timeout', async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(() =>
      n++ === 0 ? Object.assign(new Error('timed out'), { name: 'TimeoutError' }) : { body: fixture('GetDeviceInformation.xml') },
    );
    expect((await makeClient(fetch).getDeviceInformation()).model).toBe('CP-E31Q');
    expect(calls).toHaveLength(2);
  });

  it('does not retry state-changing calls after a timeout', async () => {
    const { fetch, calls } = fakeFetch(() => Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    await caught(makeClient(fetch).setSystemDateAndTimeManual(new Date(), undefined, false));
    expect(calls).toHaveLength(1);
  });

  it('rejects non-SOAP 200 responses', async () => {
    const { fetch } = fakeFetch(() => ({ body: 'OK' }));
    expect((await caught(makeClient(fetch).getDeviceInformation())).code).toBe('CAMERA_BAD_RESPONSE');
  });

  it('downloads snapshots with HTTP Digest auth', async () => {
    let n = 0;
    const seen: (string | null)[] = [];
    const impl = ((_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      if (n++ === 0) {
        return Promise.resolve(
          new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Digest realm="cam", nonce="abc", qop="auth"' } }),
        );
      }
      return Promise.resolve(new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'Content-Type': 'image/jpeg' } }));
    }) as typeof fetch;
    const snap = await makeClient(impl).fetchSnapshot('http://192.168.137.210:8000/onvif/snapshot?channel=0');
    expect(snap.contentType).toBe('image/jpeg');
    expect(snap.data).toHaveLength(3);
    expect(seen[0]).toBeNull();
    expect(seen[1]).toMatch(/^Digest username="admin", realm="cam", nonce="abc", uri="\/onvif\/snapshot\?channel=0"/);
  });

  // Observed on the real E31Q: challenge arrives with HTTP 500, and the authed request still 500s.
  it('answers a Digest challenge sent with HTTP 500 and reports a firmware without snapshots', async () => {
    const seen: (string | null)[] = [];
    const impl = ((_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      seen.push(auth);
      return Promise.resolve(
        new Response(null, {
          status: 500,
          headers: auth ? {} : { 'WWW-Authenticate': 'Digest realm="happytimesoft", qop="auth", nonce="6AEB12C21A9DD3DA"' },
        }),
      );
    }) as typeof fetch;
    const err = await caught(makeClient(impl).fetchSnapshot('http://192.168.137.210:8000/snapshot/PROFILE_1'));
    expect(seen[1]).toMatch(/^Digest username="admin", realm="happytimesoft"/);
    expect(err.code).toBe('CAMERA_UNSUPPORTED');
    expect(err.message).toMatch(/firmware does not implement it/);
  });
});
