import { useEffect, useRef, useState } from 'react';
import { playWebRtc, type PlaybackSession } from '../player';

type State =
  | { phase: 'connecting'; reconnect: boolean }
  | { phase: 'playing' }
  | { phase: 'error'; message: string; retryInSec: number };

/** No new frame for this long => the stream is considered dead and we reconnect. */
const STALL_MS = 6000;
/** Max wait for the first frame (on-demand relay paths need a few seconds to reach the camera). */
const FIRST_FRAME_MS = 20000;
const backoffSec = (attempt: number) => Math.min(10, 2 ** Math.min(attempt, 3)); // 2, 4, 8, 10…

/** Live WebRTC view that reconnects by itself when the stream stalls or drops. */
export function VideoPlayer({ whepUrl }: { whepUrl: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<State>({ phase: 'connecting', reconnect: false });
  // Bumped by the watchdog / retry timer to tear down and restart playback.
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let session: PlaybackSession | undefined;
    let cancelled = false;
    let gotFrame = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const started = performance.now();

    const restart = () => {
      if (!cancelled) setAttempt((a) => a + 1);
    };
    const failAndRetry = (message: string) => {
      if (cancelled) return;
      failures.current += 1;
      const wait = backoffSec(failures.current);
      setState({ phase: 'error', message, retryInSec: wait });
      timers.push(setTimeout(restart, wait * 1000));
    };

    const onFrame = () => {
      if (cancelled || gotFrame) return;
      gotFrame = true;
      failures.current = 0;
      setState({ phase: 'playing' });
    };
    video.addEventListener('loadeddata', onFrame);

    // Watchdog: reconnect if no first frame in time, or if frames stop advancing.
    let lastTime = -1;
    let lastChange = performance.now();
    const watchdog = setInterval(() => {
      if (cancelled || !session) return;
      const now = performance.now();
      if (!gotFrame) {
        if (now - started > FIRST_FRAME_MS) {
          session.stop();
          session = undefined;
          failAndRetry('no video from camera');
        }
        return;
      }
      if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        lastChange = now;
      } else if (now - lastChange > STALL_MS) {
        session.stop();
        session = undefined;
        setState({ phase: 'connecting', reconnect: true });
        restart();
      }
    }, 1000);

    playWebRtc(video, whepUrl)
      .then((s) => {
        if (cancelled) return s.stop();
        session = s;
        if (video.readyState >= 2) onFrame();
        void video.play().catch(() => undefined);
      })
      .catch((err: unknown) => failAndRetry(err instanceof Error ? err.message : 'playback failed'));

    return () => {
      cancelled = true;
      clearInterval(watchdog);
      timers.forEach(clearTimeout);
      video.removeEventListener('loadeddata', onFrame);
      session?.stop();
    };
  }, [whepUrl, attempt]);

  return (
    <div className="player">
      <video ref={videoRef} autoPlay muted playsInline />
      {state.phase !== 'playing' && (
        <div className="player-overlay">
          <span className={`pill ${state.phase === 'error' ? 'bad' : ''}`}>
            {state.phase === 'connecting'
              ? state.reconnect
                ? 'Stalled — reconnecting…'
                : 'Connecting…'
              : `${state.message} — retry in ${state.retryInSec} s`}
          </span>
        </div>
      )}
    </div>
  );
}
