import { describe, expect, it } from 'vitest';
import { setSystemDateAndTime, setVideoEncoderConfiguration, getStreamUri } from '../server/onvif/requests.js';
import { buildEnvelope, createUsernameToken, escapeXml, formatCreated, passwordDigest } from '../server/onvif/soap.js';
import { parseVideoEncoderConfiguration, parseProfiles } from '../server/onvif/parse.js';
import { child, parseXml, soapBody, text } from '../server/onvif/xml.js';
import { fixture } from './helpers.js';

describe('WS-Security PasswordDigest', () => {
  it('matches the ONVIF Core spec example vector', () => {
    const nonce = Buffer.from('LKqI6G/AikKCQrN0zqZFlg==', 'base64');
    expect(passwordDigest(nonce, '2010-09-16T07:50:45Z', 'userpassword')).toBe('tuOSpGlFlIXsozq4HFNeeGeFLEI=');
  });

  it('formats Created as UTC without milliseconds', () => {
    expect(formatCreated(new Date('2026-11-27T09:41:07.123Z'))).toBe('2026-11-27T09:41:07Z');
  });

  it('builds a token from credentials, time and nonce', () => {
    const nonce = Buffer.alloc(16, 7);
    const t = createUsernameToken({ username: 'admin', password: 'pw' }, new Date('2026-01-02T03:04:05Z'), nonce);
    expect(t).toEqual({
      username: 'admin',
      created: '2026-01-02T03:04:05Z',
      nonceB64: nonce.toString('base64'),
      passwordDigest: passwordDigest(nonce, '2026-01-02T03:04:05Z', 'pw'),
    });
  });

  it('generates a fresh random nonce each time', () => {
    const c = { username: 'a', password: 'b' };
    const now = new Date();
    expect(createUsernameToken(c, now).nonceB64).not.toBe(createUsernameToken(c, now).nonceB64);
  });
});

describe('buildEnvelope', () => {
  const token = createUsernameToken({ username: 'ad<min>', password: 'secret' }, new Date('2026-01-02T03:04:05Z'));
  const xml = buildEnvelope('<tds:GetDeviceInformation xmlns:tds="http://www.onvif.org/ver10/device/wsdl"/>', token);

  it('is well-formed SOAP 1.2 with a UsernameToken header', () => {
    const doc = parseXml(xml);
    const ut = child(doc, 'Envelope', 'Header', 'Security', 'UsernameToken');
    expect(text(child(ut, 'Username'))).toBe('ad<min>');
    expect(text(child(ut, 'Password'))).toBe(token.passwordDigest);
    expect(text(child(ut, 'Nonce'))).toBe(token.nonceB64);
    expect(text(child(ut, 'Created'))).toBe('2026-01-02T03:04:05Z');
    expect(xml).toContain('#PasswordDigest"');
    expect(xml).toContain('s:mustUnderstand="1"');
    expect(soapBody(xml)).toHaveProperty('GetDeviceInformation');
  });

  it('never contains the plaintext password', () => {
    expect(xml).not.toContain('secret');
  });

  it('omits the security header for unauthenticated calls', () => {
    expect(buildEnvelope('<x/>')).not.toContain('Security');
  });
});

describe('request bodies', () => {
  it('escapes XML in values', () => {
    expect(escapeXml(`a<b>&"c'`)).toBe('a&lt;b&gt;&amp;&quot;c&apos;');
    expect(getStreamUri('P&1')).toContain('<trt:ProfileToken>P&amp;1</trt:ProfileToken>');
  });

  it('SetSystemDateAndTime carries UTC fields and keeps the time zone', () => {
    const body = soapBody(buildEnvelope(setSystemDateAndTime(new Date('2026-11-27T09:41:07Z'), 'IST-5:30', false)));
    const s = body.SetSystemDateAndTime;
    expect(text(child(s, 'DateTimeType'))).toBe('Manual');
    expect(text(child(s, 'TimeZone', 'TZ'))).toBe('IST-5:30');
    expect(text(child(s, 'UTCDateTime', 'Date', 'Year'))).toBe('2026');
    expect(text(child(s, 'UTCDateTime', 'Date', 'Month'))).toBe('11');
    expect(text(child(s, 'UTCDateTime', 'Time', 'Hour'))).toBe('9');
    expect(text(child(s, 'UTCDateTime', 'Time', 'Second'))).toBe('7');
  });

  it('SetSystemDateAndTime omits TimeZone when unknown', () => {
    expect(setSystemDateAndTime(new Date(), undefined, false)).not.toContain('TimeZone');
  });

  it('SetVideoEncoderConfiguration round-trips through the parser', () => {
    const [main] = parseProfiles(soapBody(fixture('GetProfiles.xml'))).filter((p) => p.token === 'PROFILE_459789929');
    const original = main!.videoEncoder!;
    const changed = { ...original, resolution: { width: 1920, height: 1080 }, bitrateLimit: 1536 };
    const body = soapBody(buildEnvelope(setVideoEncoderConfiguration(changed)));
    const set = body.SetVideoEncoderConfiguration;
    expect(parseVideoEncoderConfiguration(child(set, 'Configuration'))).toEqual(changed);
    expect(text(child(set, 'ForcePersistence'))).toBe('true');
  });
});
