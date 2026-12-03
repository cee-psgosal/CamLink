import { useEffect, useRef, useState } from 'react';
import type { CameraSummaryDto, StreamDto } from '../../shared/api-types';
import { api } from './api';
import { DeviceInfoPanel, EncoderPanel, HealthPanel, TimePanel } from './components/Panels';
import { PtzPanel } from './components/PtzPanel';
import { VideoPlayer } from './components/VideoPlayer';

const SELECTED_KEY = 'camlink.selected';

function readSelected(): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
}

function saveSelected(id: string) {
  try {
    localStorage.setItem(SELECTED_KEY, id);
  } catch {
    /* storage unavailable — selection just isn't remembered */
  }
}

/** Dashboard: all cameras side by side; controls for the selected one below. */
export function App() {
  const [cameras, setCameras] = useState<CameraSummaryDto[] | null>(null);
  const [error, setError] = useState(false);
  const [picked, setPicked] = useState<string | null>(readSelected);

  useEffect(() => {
    let alive = true;
    const poll = () =>
      api
        .cameras()
        .then((c) => {
          if (!alive) return;
          setCameras(c);
          setError(false);
        })
        .catch(() => alive && setError(true));
    void poll();
    const t = setInterval(() => void poll(), 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const selected = cameras?.find((c) => c.id === picked) ?? cameras?.[0] ?? null;
  const onlineCount = cameras?.filter((c) => c.health.status === 'online').length ?? 0;
  const select = (id: string) => {
    setPicked(id);
    saveSelected(id);
  };

  return (
    <div className="app">
      <header className="topbar">
        <h1>CamLink</h1>
        {cameras && (
          <span className="muted">
            {onlineCount}/{cameras.length} online
          </span>
        )}
        {error && <span className="bad-text">Server not reachable — is start.ps1 running?</span>}
      </header>

      {!cameras && !error && <p className="muted">Loading cameras…</p>}

      {cameras && (
        <div className="wall">
          {cameras.map((c, i) => (
            <CameraTile key={c.id} cam={c} index={i + 1} selected={c.id === selected?.id} onSelect={() => select(c.id)} />
          ))}
        </div>
      )}

      {selected && (
        <section className="controls">
          <h2 className="controls-title">Controls · {selected.name}</h2>
          <div className="grid">
            <PtzPanel key={`ptz-${selected.id}`} cameraId={selected.id} online={selected.health.status === 'online'} />
            <HealthPanel health={selected.health} />
            <DeviceInfoPanel key={`info-${selected.id}`} cameraId={selected.id} reloadKey={selected.health.status} />
            <TimePanel key={`time-${selected.id}`} cameraId={selected.id} reloadKey={selected.health.status} />
          </div>
          <details className="more">
            <summary>Video encoder settings</summary>
            <EncoderPanel key={`enc-${selected.id}`} cameraId={selected.id} reloadKey={selected.health.status} onSaved={() => undefined} />
          </details>
        </section>
      )}
    </div>
  );
}

function CameraTile({
  cam,
  index,
  selected,
  onSelect,
}: {
  cam: CameraSummaryDto;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const tileRef = useRef<HTMLElement>(null);
  const [streams, setStreams] = useState<StreamDto[]>([]);
  const status = cam.health.status;
  const online = status === 'online';

  // Fetch stream endpoints whenever the camera (re)connects.
  useEffect(() => {
    if (!online) return;
    api.streams(cam.id).then(setStreams).catch(() => setStreams([]));
  }, [cam.id, online]);

  // The sub stream (H.264) plays in every browser and is light on the camera's Wi-Fi.
  // Main is H.265: watch it in full quality with  view.ps1 -Camera N.
  const stream = streams.find((s) => s.kind === 'sub') ?? streams[0];

  const fullscreen = () => {
    const el = tileRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen().catch(() => undefined);
  };

  return (
    <article ref={tileRef} className={`tile ${selected ? 'selected' : ''}`} onClick={onSelect} onDoubleClick={fullscreen}>
      <div className="tile-head">
        <span className={`dot ${status}`} />
        <strong>{cam.name}</strong>
        <span className="muted small">cam{index}</span>
        <span className="spacer" />
        <button
          className="icon"
          title="Fullscreen (or double-click the video)"
          aria-label={`Fullscreen ${cam.name}`}
          onClick={(e) => {
            e.stopPropagation();
            fullscreen();
          }}
        >
          ⛶
        </button>
      </div>
      {online && stream ? (
        <VideoPlayer whepUrl={stream.webrtcUrl} />
      ) : (
        <div className="player empty">
          <span>
            {status === 'connecting' && 'Connecting to camera…'}
            {status === 'offline' && 'Camera offline — retrying'}
            {status === 'auth_error' && 'Login rejected — check the password in .env'}
            {online && 'Preparing stream…'}
          </span>
        </div>
      )}
    </article>
  );
}
