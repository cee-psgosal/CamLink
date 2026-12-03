/**
 * Records real, read-only ONVIF responses from the camera into test/fixtures/recorded/.
 * `npm test` then checks every parser against them. Review files before committing:
 * they contain the camera's serial number and RTSP path token.
 *   npm run record-fixtures
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OnvifClient } from '../server/onvif/client.js';
import * as req from '../server/onvif/requests.js';
import { parseProfiles } from '../server/onvif/parse.js';
import { soapBody } from '../server/onvif/xml.js';
import { loadConfig } from '../server/config.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const { cameras, onvifTimeoutMs } = loadConfig();
// usage: npm run record-fixtures [-- cameraNumber]   (default: camera 1)
const camera = cameras[Number(process.argv[2] ?? '1') - 1];
if (!camera) throw new Error(`No camera ${process.argv[2]} configured`);
const client = new OnvifClient({
  host: camera.host,
  port: camera.onvifPort,
  username: camera.username,
  password: camera.password,
  timeoutMs: onvifTimeoutMs,
});
const dir = join('test', 'fixtures', 'recorded');
mkdirSync(dir, { recursive: true });

async function record(file: string, service: 'device' | 'media', body: string, op: string): Promise<string | undefined> {
  try {
    const xml = await client.rawCall(service, body, op, { auth: op !== 'GetSystemDateAndTime' });
    writeFileSync(join(dir, file), xml);
    console.log(`ok    ${file}`);
    return xml;
  } catch (err) {
    console.log(`skip  ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

await client.syncClock();
await record('GetSystemDateAndTime.xml', 'device', req.getSystemDateAndTime(), 'GetSystemDateAndTime');
await record('GetCapabilities.xml', 'device', req.getCapabilities(), 'GetCapabilities');
await record('GetDeviceInformation.xml', 'device', req.getDeviceInformation(), 'GetDeviceInformation');
const profilesXml = await record('GetProfiles.xml', 'media', req.getProfiles(), 'GetProfiles');
if (profilesXml) {
  for (const p of parseProfiles(soapBody(profilesXml))) {
    await record(`GetStreamUri.${p.token}.xml`, 'media', req.getStreamUri(p.token), 'GetStreamUri');
    await record(`GetSnapshotUri.${p.token}.xml`, 'media', req.getSnapshotUri(p.token), 'GetSnapshotUri');
    if (p.videoEncoder) {
      await record(
        `GetVideoEncoderConfigurationOptions.${p.token}.xml`,
        'media',
        req.getVideoEncoderConfigurationOptions(p.videoEncoder.token, p.token),
        'GetVideoEncoderConfigurationOptions',
      );
    }
  }
}
