import { createHash, randomBytes } from 'node:crypto';

export const NS = {
  soap: 'http://www.w3.org/2003/05/soap-envelope',
  wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  passwordDigest: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest',
  base64Binary: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary',
  device: 'http://www.onvif.org/ver10/device/wsdl',
  media: 'http://www.onvif.org/ver10/media/wsdl',
  ptz: 'http://www.onvif.org/ver20/ptz/wsdl',
  imaging: 'http://www.onvif.org/ver20/imaging/wsdl',
  schema: 'http://www.onvif.org/ver10/schema',
} as const;

export interface Credentials {
  username: string;
  password: string;
}

export interface UsernameToken {
  username: string;
  passwordDigest: string;
  nonceB64: string;
  created: string;
}

/** WS-Security PasswordDigest = Base64(SHA1(nonce + created + password)), nonce as raw bytes. */
export function passwordDigest(nonce: Buffer, created: string, password: string): string {
  return createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(created + password, 'utf8')]))
    .digest('base64');
}

/** xs:dateTime in UTC without milliseconds — the form cameras accept most reliably. */
export function formatCreated(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function createUsernameToken(creds: Credentials, now: Date, nonce: Buffer = randomBytes(16)): UsernameToken {
  const created = formatCreated(now);
  return {
    username: creds.username,
    passwordDigest: passwordDigest(nonce, created, creds.password),
    nonceB64: nonce.toString('base64'),
    created,
  };
}

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

export function escapeXml(value: string | number | boolean): string {
  return String(value).replace(/[&<>"']/g, (c) => XML_ESCAPES[c] ?? c);
}

function securityHeader(t: UsernameToken): string {
  return (
    `<s:Header><wsse:Security s:mustUnderstand="1" xmlns:wsse="${NS.wsse}" xmlns:wsu="${NS.wsu}">` +
    '<wsse:UsernameToken>' +
    `<wsse:Username>${escapeXml(t.username)}</wsse:Username>` +
    `<wsse:Password Type="${NS.passwordDigest}">${t.passwordDigest}</wsse:Password>` +
    `<wsse:Nonce EncodingType="${NS.base64Binary}">${t.nonceB64}</wsse:Nonce>` +
    `<wsu:Created>${t.created}</wsu:Created>` +
    '</wsse:UsernameToken></wsse:Security></s:Header>'
  );
}

/** SOAP 1.2 envelope. `body` must already be well-formed XML with escaped values. */
export function buildEnvelope(body: string, token?: UsernameToken): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<s:Envelope xmlns:s="${NS.soap}">` +
    (token ? securityHeader(token) : '') +
    `<s:Body>${body}</s:Body></s:Envelope>`
  );
}
