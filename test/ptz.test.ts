import { describe, expect, it } from 'vitest';
import { OnvifCameraService } from '../server/camera/OnvifCameraService.js';
import type { OnvifClient } from '../server/onvif/client.js';
import { parseCapabilities, parsePresets, parseProfiles } from '../server/onvif/parse.js';
import { continuousMove, ptzStop, setPreset } from '../server/onvif/requests.js';
import { buildEnvelope } from '../server/onvif/soap.js';
import { attr, child, soapBody, text } from '../server/onvif/xml.js';
import { fixture } from './helpers.js';

const env = (body: string) => buildEnvelope('<x/>').replace('<x/>', body);

describe('PTZ request bodies', () => {
  it('ContinuousMove carries velocity, clamps to [-1,1] and sets a camera-side timeout', () => {
    const b = soapBody(env(continuousMove('P1', 1.7, -0.33333, 1)));
    const m = b.ContinuousMove;
    expect(text(child(m, 'ProfileToken'))).toBe('P1');
    expect(attr(child(m, 'Velocity', 'PanTilt'), 'x')).toBe('1');
    expect(attr(child(m, 'Velocity', 'PanTilt'), 'y')).toBe('-0.333');
    expect(text(child(m, 'Timeout'))).toBe('PT1S');
  });

  it('Stop stops pan/tilt and zoom', () => {
    const s = soapBody(env(ptzStop('P1'))).Stop;
    expect(text(child(s, 'PanTilt'))).toBe('true');
    expect(text(child(s, 'Zoom'))).toBe('true');
  });

  it('SetPreset escapes the name', () => {
    expect(setPreset('P1', 'Door & <hall>')).toContain('<tptz:PresetName>Door &amp; &lt;hall&gt;</tptz:PresetName>');
  });
});

describe('PTZ parsing', () => {
  it('reads the PTZ XAddr from GetCapabilities (recorded E31Q advertises it on a stale host)', () => {
    const caps = parseCapabilities(soapBody(fixture('recorded/GetCapabilities.xml')), '');
    expect(caps.ptz).toMatch(/\/onvif\/ptz_service$/);
  });

  it('finds the PTZ configuration on recorded E31Q profiles', () => {
    const profiles = parseProfiles(soapBody(fixture('recorded/GetProfiles.xml')));
    expect(profiles.some((p) => p.ptzConfigToken)).toBe(true);
  });

  it('parses presets (names fall back to tokens)', () => {
    const xml = env(
      '<tptz:GetPresetsResponse xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">' +
        '<tptz:Preset token="1"><tt:Name>Door</tt:Name></tptz:Preset><tptz:Preset token="2"/></tptz:GetPresetsResponse>',
    );
    expect(parsePresets(soapBody(xml))).toEqual([
      { token: '1', name: 'Door' },
      { token: '2', name: '2' },
    ]);
  });

  it('parses an empty preset list', () => {
    const xml = env('<tptz:GetPresetsResponse xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"/>');
    expect(parsePresets(soapBody(xml))).toEqual([]);
  });
});

describe('PTZ command coalescing', () => {
  function service() {
    const log: string[] = [];
    let release: (() => void) | undefined;
    const profiles = parseProfiles(soapBody(fixture('recorded/GetProfiles.xml')));
    const client = {
      hasPtz: true,
      discover: () => Promise.resolve(),
      getProfiles: () => Promise.resolve(profiles),
      continuousMove: (_t: string, x: number, y: number) => {
        log.push(`move ${x},${y}`);
        // First move blocks until released, simulating a slow camera.
        return log.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
      },
      ptzStop: () => {
        log.push('stop');
        return Promise.resolve();
      },
    } as unknown as OnvifClient;
    const cfg = { id: 'cam1', name: 'x', host: 'h', onvifPort: 8000, username: 'u', password: 'p' };
    return { svc: new OnvifCameraService(cfg, 1000, client), log, release: () => release?.() };
  }

  it('sends only the latest command after a slow one, and a stop wins over queued moves', async () => {
    const { svc, log, release } = service();
    const first = svc.ptzMove(0.5, 0);
    await new Promise((r) => setTimeout(r, 0));
    void svc.ptzMove(0.5, 0);
    void svc.ptzMove(0.5, 0.5);
    const stopped = svc.ptzStop();
    release();
    await Promise.all([first, stopped]);
    expect(log).toEqual(['move 0.5,0', 'stop']);
  });

  it('targets the main profile (largest resolution) with a PTZ configuration', async () => {
    const { svc } = service();
    const seen: string[] = [];
    (svc.client as unknown as { ptzStop: (t: string) => Promise<void> }).ptzStop = (t) => {
      seen.push(t);
      return Promise.resolve();
    };
    await svc.ptzStop();
    expect(seen).toEqual(['PROFILE_473987949']);
  });
});
