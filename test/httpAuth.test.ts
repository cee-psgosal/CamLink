import { describe, expect, it } from 'vitest';
import { basicAuthorization, digestAuthorization, parseDigestChallenge } from '../server/onvif/httpAuth.js';

describe('HTTP auth for snapshots', () => {
  it('parses a Digest challenge', () => {
    expect(
      parseDigestChallenge('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"'),
    ).toEqual({
      realm: 'testrealm@host.com',
      nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
      qop: 'auth,auth-int',
      opaque: '5ccc069c403ebaf9f0171e9517f40e41',
      algorithm: undefined,
    });
    expect(parseDigestChallenge('Basic realm="x"')).toBeUndefined();
  });

  it('matches the RFC 2617 §3.5 example response', () => {
    const challenge = parseDigestChallenge(
      'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    )!;
    const header = digestAuthorization(challenge, 'GET', '/dir/index.html', 'Mufasa', 'Circle Of Life', '0a4f113b');
    expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(header).toContain('qop=auth, nc=00000001, cnonce="0a4f113b"');
  });

  it('builds Basic auth', () => {
    expect(basicAuthorization('admin', 'pw')).toBe('Basic YWRtaW46cHc=');
  });
});
