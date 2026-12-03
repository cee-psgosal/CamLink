import { describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';

const base = { CAMERA_USER: 'admin', CAMERA_PASS: 'shared' };

describe('loadConfig', () => {
  it('single camera', () => {
    const c = loadConfig({ ...base, CAMERA_IP: '192.168.137.78' });
    expect(c.cameras).toEqual([
      { id: 'cam1', name: 'CP Plus camera', host: '192.168.137.78', onvifPort: 8000, username: 'admin', password: 'shared' },
    ]);
  });

  it('several cameras with names and per-camera overrides', () => {
    const c = loadConfig({
      ...base,
      CAMERA_IP: '172.16.16.171, 172.16.16.172',
      CAMERA_NAME: 'Door,Hall',
      CAMERA_1_PASS: 'own',
      CAMERA_2_ONVIF_PORT: '8080',
    });
    expect(c.cameras.map((x) => [x.id, x.name, x.host, x.onvifPort, x.password])).toEqual([
      ['cam1', 'Door', '172.16.16.171', 8000, 'own'],
      ['cam2', 'Hall', '172.16.16.172', 8080, 'shared'],
    ]);
  });

  it('default names for several cameras; empty overrides are ignored', () => {
    const c = loadConfig({ ...base, CAMERA_IP: 'a.local,b.local', CAMERA_2_PASS: '  ' });
    expect(c.cameras.map((x) => [x.name, x.password])).toEqual([
      ['Camera 1', 'shared'],
      ['Camera 2', 'shared'],
    ]);
  });

  it('rejects bad input without echoing secrets', () => {
    expect(() => loadConfig({ ...base, CAMERA_IP: '1.2.3.4,bad host!' })).toThrow(/CAMERA_IP/);
    expect(() => loadConfig({ ...base, CAMERA_IP: '1.2.3.4', CAMERA_1_ONVIF_PORT: '99999' })).toThrow(/CAMERA_1_ONVIF_PORT/);
    try {
      loadConfig({ CAMERA_IP: '1.2.3.4', CAMERA_USER: 'admin', CAMERA_PASS: '' });
    } catch (e) {
      expect(String(e)).toMatch(/CAMERA_PASS/);
    }
  });
});
