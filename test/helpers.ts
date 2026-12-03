import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FIXTURES = join(import.meta.dirname, 'fixtures');

export function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

export interface Captured {
  url: string;
  body: string;
}

type Responder = (req: Captured) => { status?: number; body: string; headers?: Record<string, string> } | Error;

/** Fake fetch that records requests and answers via `respond`. */
export function fakeFetch(respond: Responder): { fetch: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const captured = { url, body: typeof init?.body === 'string' ? init.body : '' };
    calls.push(captured);
    const r = respond(captured);
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(new Response(r.body, { status: r.status ?? 200, headers: r.headers ?? {} }));
  };
  return { fetch: impl, calls };
}

/** Name of the ONVIF operation in a SOAP request body, e.g. "GetProfiles". */
export function operation(body: string): string {
  return /<s:Body><\w+:(\w+)/.exec(body)?.[1] ?? '';
}

export function networkError(code: string): Error {
  return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
}
