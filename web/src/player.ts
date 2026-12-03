export interface PlaybackSession {
  stop(): void;
}

function waitIceGathering(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    // On a LAN host candidates arrive almost instantly; don't wait for slow interfaces.
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function waitConnected(pc: RTCPeerConnection, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebRTC connection timed out')), ms);
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') {
        clearTimeout(timer);
        resolve();
      } else if (pc.connectionState === 'failed') {
        clearTimeout(timer);
        reject(new Error('WebRTC connection failed'));
      }
    });
  });
}

/**
 * WHEP (WebRTC-HTTP egress) playback via the CamLink server, which forwards to the local MediaMTX.
 * On-demand relay paths answer the POST once the camera stream is up, so it can take a few seconds.
 */
export async function playWebRtc(video: HTMLVideoElement, whepUrl: string): Promise<PlaybackSession> {
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  const stream = new MediaStream();
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    stream.addTrack(e.track);
    video.srcObject = stream;
  };
  let sessionUrl: string | null = null;
  const stop = () => {
    pc.close();
    video.srcObject = null;
    if (sessionUrl) void fetch(sessionUrl, { method: 'DELETE' }).catch(() => undefined);
  };
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await waitIceGathering(pc, 700);
    const res = await fetch(whepUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription!.sdp,
    });
    if (!res.ok) throw new Error(res.status === 404 ? 'stream not available yet' : `relay answered HTTP ${res.status}`);
    sessionUrl = res.headers.get('Location');
    const connected = waitConnected(pc, 5000);
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    await connected;
    return { stop };
  } catch (err) {
    stop();
    throw err;
  }
}
