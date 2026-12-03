import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { DeviceInfoDto, EncoderViewDto, HealthDto, TimeStatusDto } from '../../../shared/api-types';
import { api, ApiRequestError } from '../api';

function errorText(err: unknown): string {
  if (err instanceof ApiRequestError) {
    const skew = err.details?.skewSeconds;
    const problems = err.details?.problems as Record<string, string> | undefined;
    let msg = `${err.message}`;
    if (typeof skew === 'number' && err.code === 'CAMERA_AUTH') {
      msg += ` (camera ${String(err.details?.cameraTime)}, server ${String(err.details?.serverTime)})`;
    }
    if (problems) msg += ' — ' + Object.entries(problems).map(([k, v]) => `${k}: ${v}`).join('; ');
    return msg;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Loads data once (and on `reloadKey` change); exposes loading/error state. */
function useLoad<T>(load: () => Promise<T>, reloadKey: unknown) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(() => {
    load()
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(errorText(e)));
  }, [load]);
  useEffect(run, [run, reloadKey]);
  const loading = data === null && error === null;
  return { data, setData, error, loading, reload: run };
}

const ago = (iso: string | null) => {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
};

export function HealthPanel({ health }: { health: HealthDto | null }) {
  if (!health) return <section className="card"><h2>Health</h2><p className="muted">Loading…</p></section>;
  return (
    <section className="card">
      <h2>Health</h2>
      <dl>
        <dt>Camera</dt>
        <dd><span className={`dot ${health.status}`} /> {health.status.replace('_', ' ')}</dd>
        <dt>Last seen</dt>
        <dd>{ago(health.lastSeen)}</dd>
        {health.clockSkewSeconds !== null && (
          <>
            <dt>Clock skew</dt>
            <dd>{health.clockSkewSeconds} s</dd>
          </>
        )}
        <dt>Relay</dt>
        <dd>{health.relay.reachable ? 'MediaMTX OK' : <span className="bad-text">{health.relay.error ?? 'not reachable'}</span>}</dd>
        {health.streams.map((s) => (
          <div key={s.kind} className="row">
            <dt>{s.kind} stream</dt>
            <dd>
              <span className={`dot ${s.ready ? 'online' : s.readers > 0 ? 'offline' : 'idle'}`} />{' '}
              {s.ready ? `live (${s.tracks.join(', ') || '—'})` : s.readers > 0 ? 'not ready' : 'idle (starts when viewed)'}
              {s.readers > 0 && ` · ${s.readers} viewer${s.readers > 1 ? 's' : ''}`}
            </dd>
          </div>
        ))}
        {health.nextRetryAt && (
          <>
            <dt>Next retry</dt>
            <dd>{new Date(health.nextRetryAt).toLocaleTimeString()}</dd>
          </>
        )}
      </dl>
      {health.lastError && <p className="error">{health.lastError.code}: {health.lastError.message}</p>}
    </section>
  );
}

export function DeviceInfoPanel({ cameraId, reloadKey }: { cameraId: string; reloadKey: unknown }) {
  const load = useCallback(() => api.info(cameraId), [cameraId]);
  const { data, error, loading } = useLoad<DeviceInfoDto>(load, reloadKey);
  return (
    <section className="card">
      <h2>Device</h2>
      {error && <p className="error">{error}</p>}
      {loading && !data && <p className="muted">Loading…</p>}
      {data && (
        <dl>
          <dt>Manufacturer</dt><dd>{data.manufacturer}</dd>
          <dt>Model</dt><dd>{data.model}</dd>
          <dt>Firmware</dt><dd>{data.firmwareVersion}</dd>
          <dt>Serial</dt><dd>{data.serialNumber}</dd>
          <dt>Hardware</dt><dd>{data.hardwareId}</dd>
        </dl>
      )}
    </section>
  );
}

export function TimePanel({ cameraId, reloadKey }: { cameraId: string; reloadKey: unknown }) {
  const load = useCallback(() => api.time(cameraId), [cameraId]);
  const { data, setData, error, loading, reload } = useLoad<TimeStatusDto>(load, reloadKey);
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const sync = async () => {
    if (data?.dateTimeType === 'NTP' && !confirm('The camera currently uses NTP. Syncing sets it to manual time from this server. Continue?')) return;
    setBusy(true);
    setSyncError(null);
    try {
      setData(await api.syncTime(cameraId));
    } catch (e) {
      setSyncError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <h2>Date &amp; time</h2>
      {error && <p className="error">{error}</p>}
      {loading && !data && <p className="muted">Loading…</p>}
      {data && (
        <dl>
          <dt>Camera (UTC)</dt><dd>{data.cameraUtc.replace('T', ' ').replace('.000Z', 'Z')}{data.approximate && ' (approx.)'}</dd>
          <dt>Server (UTC)</dt><dd>{data.serverUtc.replace('T', ' ').replace(/\.\d+Z$/, 'Z')}</dd>
          <dt>Skew</dt><dd className={Math.abs(data.skewSeconds) > 5 ? 'bad-text' : ''}>{data.skewSeconds} s</dd>
          <dt>Mode</dt><dd>{data.dateTimeType}</dd>
          <dt>Time zone</dt><dd>{data.timeZone ?? '—'}</dd>
        </dl>
      )}
      {syncError && <p className="error">{syncError}</p>}
      <div className="actions">
        <button onClick={() => void sync()} disabled={busy || !data}>{busy ? 'Syncing…' : 'Sync to server time'}</button>
        <button className="secondary" onClick={reload} disabled={busy}>Refresh</button>
      </div>
    </section>
  );
}

function EncoderForm({ cameraId, view, onSaved }: { cameraId: string; view: EncoderViewDto; onSaved: () => void }) {
  const { config, options } = view;
  const [res, setRes] = useState(`${config.resolution.width}x${config.resolution.height}`);
  const [fps, setFps] = useState(String(config.frameRateLimit));
  const [kbps, setKbps] = useState(String(config.bitrateLimit));
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const [w, h] = res.split('x').map(Number);
    const body: Record<string, number> = {};
    if (w !== config.resolution.width || h !== config.resolution.height) Object.assign(body, { width: w, height: h });
    if (Number(fps) !== config.frameRateLimit) body.frameRateLimit = Number(fps);
    if (Number(kbps) !== config.bitrateLimit) body.bitrateLimit = Number(kbps);
    if (Object.keys(body).length === 0) return setStatus({ ok: true, text: 'Nothing changed' });
    setBusy(true);
    setStatus(null);
    try {
      await api.updateEncoder(cameraId, config.token, body);
      setStatus({ ok: true, text: 'Saved — stream restarts in a few seconds' });
      onSaved();
    } catch (err) {
      setStatus({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const fr = options?.frameRateRange;
  const br = options?.bitrateRange;
  return (
    <form className="encoder" onSubmit={(e) => void submit(e)}>
      <h3>
        {view.kind ? `${view.kind} stream` : view.profileName} <span className="muted">· {config.encoding} · {view.profileToken}</span>
      </h3>
      {!options && <p className="muted">Camera does not report encoder options — editing disabled.</p>}
      <label>
        Resolution
        <select value={res} onChange={(e) => setRes(e.target.value)} disabled={!options}>
          {(options?.resolutions ?? [config.resolution]).map((r) => (
            <option key={`${r.width}x${r.height}`} value={`${r.width}x${r.height}`}>{r.width} × {r.height}</option>
          ))}
        </select>
      </label>
      <label>
        FPS {fr && <span className="muted">({fr.min}–{fr.max})</span>}
        <input type="number" value={fps} min={fr?.min} max={fr?.max} step={1} onChange={(e) => setFps(e.target.value)} disabled={!options} required />
      </label>
      <label>
        Bitrate kbit/s {br ? <span className="muted">({br.min}–{br.max})</span> : <span className="muted">(range not reported)</span>}
        <input type="number" value={kbps} min={br?.min} max={br?.max} step={1} onChange={(e) => setKbps(e.target.value)} disabled={!options || !br} required />
      </label>
      <div className="actions">
        <button type="submit" disabled={busy || !options}>{busy ? 'Saving…' : 'Apply'}</button>
      </div>
      {status && <p className={status.ok ? 'ok-text' : 'error'}>{status.text}</p>}
    </form>
  );
}

export function EncoderPanel({ cameraId, reloadKey, onSaved }: { cameraId: string; reloadKey: unknown; onSaved: () => void }) {
  const load = useCallback(() => api.encoders(cameraId), [cameraId]);
  const { data, error, loading, reload } = useLoad<EncoderViewDto[]>(load, reloadKey);
  return (
    <section className="card">
      <h2>Video encoder</h2>
      {error && <p className="error">{error}</p>}
      {loading && !data && <p className="muted">Loading…</p>}
      <div className="encoders">
        {data?.map((v) => (
          <EncoderForm
            key={`${v.config.token}:${v.config.resolution.width}:${v.config.frameRateLimit}:${v.config.bitrateLimit}`}
            cameraId={cameraId}
            view={v}
            onSaved={() => {
              reload();
              onSaved();
            }}
          />
        ))}
      </div>
    </section>
  );
}
