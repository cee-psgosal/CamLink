import { useCallback, useEffect, useRef, useState } from 'react';
import type { PtzPresetDto } from '../../../shared/api-types';
import { api, ApiRequestError } from '../api';

type Dir = 'up' | 'down' | 'left' | 'right' | 'up-left' | 'up-right' | 'down-left' | 'down-right';

const VECTORS: Record<Dir, [number, number]> = {
  up: [0, 1],
  down: [0, -1],
  left: [-1, 0],
  right: [1, 0],
  'up-left': [-1, 1],
  'up-right': [1, 1],
  'down-left': [-1, -1],
  'down-right': [1, -1],
};
const KEYS: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const ARROWS: Record<Dir, string> = {
  up: '▲',
  down: '▼',
  left: '◀',
  right: '▶',
  'up-left': '◤',
  'up-right': '◥',
  'down-left': '◣',
  'down-right': '◢',
};
/** The server sends moves with a 1 s camera-side timeout; refresh well before it lapses. */
const REFRESH_MS = 600;

const message = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : String(e));

export function PtzPanel({ cameraId, online }: { cameraId: string; online: boolean }) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [speed, setSpeed] = useState(0.5);
  const [moving, setMoving] = useState<Dir | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [presets, setPresets] = useState<PtzPresetDto[] | null>(null);
  const [presetsError, setPresetsError] = useState<string | null>(null);
  const [newPreset, setNewPreset] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const movingRef = useRef<Dir | null>(null);

  useEffect(() => {
    if (!online) return;
    api
      .ptzInfo(cameraId)
      .then((i) => setSupported(i.supported))
      .catch(() => setSupported(false));
  }, [cameraId, online]);

  const loadPresets = useCallback(() => {
    api
      .presets(cameraId)
      .then((p) => {
        setPresets(p);
        setPresetsError(null);
      })
      .catch((e: unknown) => setPresetsError(message(e)));
  }, [cameraId]);

  useEffect(() => {
    if (supported) loadPresets();
  }, [supported, loadPresets]);

  const stop = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    if (movingRef.current === null) return;
    movingRef.current = null;
    setMoving(null);
    api.ptzStop(cameraId).catch((e: unknown) => setError(message(e)));
  }, [cameraId]);

  const start = useCallback(
    (dir: Dir) => {
      if (movingRef.current === dir) return;
      if (timer.current) clearInterval(timer.current);
      movingRef.current = dir;
      setMoving(dir);
      setError(null);
      const [vx, vy] = VECTORS[dir];
      const send = () => api.ptzMove(cameraId, vx * speed, vy * speed).catch((e: unknown) => setError(message(e)));
      void send();
      timer.current = setInterval(() => void send(), REFRESH_MS);
    },
    [cameraId, speed],
  );

  // Arrow keys (ignored while typing in a field).
  useEffect(() => {
    if (!supported) return;
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    const down = (e: KeyboardEvent) => {
      const dir = KEYS[e.key];
      if (!dir || typing(e)) return;
      e.preventDefault();
      if (!e.repeat) start(dir);
    };
    const up = (e: KeyboardEvent) => {
      if (KEYS[e.key] && !typing(e)) stop();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', stop);
    };
  }, [supported, start, stop]);

  // Never leave the camera moving when the panel goes away.
  useEffect(() => stop, [stop]);

  if (supported === false) return null;

  const pad = (dir: Dir) => (
    <button
      key={dir}
      className={`pad-btn ${moving === dir ? 'active' : ''}`}
      aria-label={`Move ${dir}`}
      disabled={!online || !supported}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start(dir);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onContextMenu={(e) => e.preventDefault()}
    >
      {ARROWS[dir]}
    </button>
  );

  const act = (p: Promise<void>) => p.catch((e: unknown) => setError(message(e)));

  return (
    <section className="card">
      <h2>Pan / tilt</h2>
      <div className="ptz">
        <div className="pad">
          {pad('up-left')}
          {pad('up')}
          {pad('up-right')}
          {pad('left')}
          <button
            className="pad-btn home"
            aria-label="Home position"
            title="Home position"
            disabled={!online || !supported}
            onClick={() => void act(api.ptzHome(cameraId))}
          >
            ⌂
          </button>
          {pad('right')}
          {pad('down-left')}
          {pad('down')}
          {pad('down-right')}
        </div>
        <div className="ptz-side">
          <label>
            Speed
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              <option value={0.25}>Slow</option>
              <option value={0.5}>Normal</option>
              <option value={1}>Fast</option>
            </select>
          </label>
          <p className="muted small">Hold a button or an arrow key to move; release to stop.</p>
        </div>
      </div>
      {error && <p className="error">{error}</p>}

      <h3 className="presets-title">Presets</h3>
      {presetsError && <p className="muted small">Presets unavailable: {presetsError}</p>}
      {presets && presets.length === 0 && <p className="muted small">No presets saved yet.</p>}
      {presets && presets.length > 0 && (
        <ul className="presets">
          {presets.map((p) => (
            <li key={p.token}>
              <button className="secondary" onClick={() => void act(api.gotoPreset(cameraId, p.token))} disabled={!online}>
                {p.name}
              </button>
              <button
                className="link"
                aria-label={`Delete preset ${p.name}`}
                onClick={() => void act(api.removePreset(cameraId, p.token)).then(loadPresets)}
                disabled={!online}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {!presetsError && (
        <form
          className="preset-form"
          onSubmit={(e) => {
            e.preventDefault();
            const name = newPreset.trim();
            if (!name) return;
            api
              .savePreset(cameraId, name)
              .then(() => {
                setNewPreset('');
                loadPresets();
              })
              .catch((err: unknown) => setError(message(err)));
          }}
        >
          <input value={newPreset} maxLength={32} placeholder="Name this view" onChange={(e) => setNewPreset(e.target.value)} />
          <button type="submit" disabled={!online || !newPreset.trim()}>
            Save view
          </button>
        </form>
      )}
    </section>
  );
}
