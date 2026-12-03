import { XMLParser } from 'fast-xml-parser';
import { CameraError } from './errors.js';

export type XmlNode = Record<string, unknown>;

/** Elements that may repeat and must always parse as arrays. */
const ARRAY_TAGS = new Set([
  'Profiles',
  'Configurations',
  'ResolutionsAvailable',
  'H264ProfilesSupported',
  'Mpeg4ProfilesSupported',
  'Preset',
]);

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false,
  isArray: (name) => ARRAY_TAGS.has(name),
});

export function parseXml(xml: string): XmlNode {
  try {
    return parser.parse(xml) as XmlNode;
  } catch (err) {
    throw new CameraError('CAMERA_BAD_RESPONSE', 'Camera returned malformed XML', undefined, { cause: err });
  }
}

export function isNode(v: unknown): v is XmlNode {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Walk a path of element names; returns undefined if any step is missing. Arrays step into their first item. */
export function child(node: unknown, ...path: string[]): unknown {
  let cur: unknown = node;
  for (const key of path) {
    if (Array.isArray(cur)) cur = cur[0];
    if (!isNode(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Text content of an element (`<a attr="x">text</a>` parses to { '#text': 'text', '@_attr': 'x' }). */
export function text(v: unknown): string | undefined {
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (isNode(v) && v['#text'] !== undefined) return text(v['#text']);
  return undefined;
}

export function num(v: unknown): number | undefined {
  const t = text(v);
  if (t === undefined || t.trim() === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function bool(v: unknown): boolean | undefined {
  const t = text(v)?.trim().toLowerCase();
  if (t === 'true' || t === '1') return true;
  if (t === 'false' || t === '0') return false;
  return undefined;
}

export function attr(node: unknown, name: string): string | undefined {
  const n: unknown = Array.isArray(node) ? node[0] : node;
  return isNode(n) ? text(n[`@_${name}`]) : undefined;
}

export function asArray(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? (v as unknown[]) : [v];
}

/** Strip a QName prefix: "ter:NotAuthorized" -> "NotAuthorized". */
export function localName(qname: string): string {
  const i = qname.indexOf(':');
  return i === -1 ? qname : qname.slice(i + 1);
}

/** Returns the parsed SOAP Body, or throws if the document is not a SOAP envelope. */
export function soapBody(xml: string): XmlNode {
  const body = child(parseXml(xml), 'Envelope', 'Body');
  if (!isNode(body)) throw new CameraError('CAMERA_BAD_RESPONSE', 'Camera response is not a SOAP envelope');
  return body;
}

export interface SoapFault {
  code: string;
  subcodes: string[];
  reason: string;
}

export function parseFault(body: XmlNode): SoapFault | undefined {
  const fault = body.Fault;
  if (!isNode(fault)) return undefined;
  const subcodes: string[] = [];
  let sub = child(fault, 'Code', 'Subcode');
  while (isNode(sub)) {
    const v = text(sub.Value);
    if (v) subcodes.push(localName(v));
    sub = sub.Subcode;
  }
  // SOAP 1.1-style faults (faultcode/faultstring) still show up on some firmware.
  const code = text(child(fault, 'Code', 'Value')) ?? text(fault.faultcode) ?? '';
  const reason = text(child(fault, 'Reason', 'Text')) ?? text(fault.faultstring) ?? '';
  return { code: localName(code), subcodes, reason };
}
