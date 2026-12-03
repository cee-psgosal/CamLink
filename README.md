# CamLink

A desktop app for CP Plus ezyKam+ Wi-Fi cameras (CP-E31Q / CP-E41Q). It shows 2–3 live views side by side,
with native full-quality H.265 decoding, plus pan/tilt, image controls and camera settings over ONVIF.

```
cameras ──RTSP (UDP)──▶ MediaMTX ──RTSP──▶ desktop app (Python + VLC)   ◀── default
   ▲                       │        └──WebRTC──▶ web dashboard (start.ps1 -Browser)
   └──ONVIF (SOAP)── CamLink server (Fastify, :3010) ── API used by both
```

## Run

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1            # desktop app
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Browser   # web dashboard instead
```

On first run it asks for the camera login and writes `.env`. It then checks each camera and its login,
builds the server, downloads MediaMTX into `tools\` (SHA-256 verified), creates `app\.venv` (installs only
`python-vlc`), starts everything and opens the app. **Closing the app window stops everything.**
Logs are written to `logs\`. The desktop app needs **64-bit VLC 3.0** and Python 3.

**Desktop app:**
- Each camera has a tile with **HD** (2560×1440 H.265) or **SD** (640×360), **🔇/🔊** to listen to its microphone, and **⛶** or double-click to maximize. F11 toggles fullscreen and Esc exits it.
- Click a tile to select it. The side panel then shows for that camera:
  - **Pan/tilt:** hold a button or an arrow key; speed; home; presets.
  - **Image:** brightness, contrast and sharpness, using the camera's own ranges.
  - **Sync time** and **Reboot**.
- **Talking to the camera is not possible over ONVIF** on this firmware: there are no audio outputs and no RTSP backchannel. Use the ezyKam+ app for two-way talk.

**Web dashboard** (`-Browser`): sub-stream tiles via WebRTC, with the same controls below them.

**Full-quality main stream (H.265, which browsers can't play):**
```powershell
powershell -ExecutionPolicy Bypass -File .\view.ps1 -Camera 2          # ffplay; -Player vlc, -Stream sub
```

## Configuration (`.env`, see `.env.example`)

| Variable | Meaning |
|---|---|
| `CAMERA_IP` | One IP, or several comma-separated: `172.16.16.171,172.16.16.172` (they become cam1, cam2, …) |
| `CAMERA_USER` / `CAMERA_PASS` | Shared login. Per-camera overrides: `CAMERA_2_PASS`, `CAMERA_2_USER`, `CAMERA_2_ONVIF_PORT` |
| `CAMERA_NAME` | Display names, comma-separated, e.g. `Door,Hall` |
| `CAMERA_ONVIF_PORT` | ONVIF port (8000 on these cameras) |
| `HOST` / `PORT` | Dashboard address (default `127.0.0.1:3010`). The API has no login of its own, so keep it on localhost. |
| `RTSP_TRANSPORT` | How the relay pulls video: `udp` (default; these cameras stall on TCP), `tcp`, `automatic` |
| `MEDIAMTX_API_URL` / `MEDIAMTX_WEBRTC_URL` | Local relay addresses (defaults are fine) |

## Development

```powershell
npm install
npm run build        # server + scripts (tsc) and dashboard (vite) into dist/
npm start            # needs MediaMTX running (start.ps1 does both)
npm run check        # typecheck + lint + unit tests
npm run test:integration   # read-only checks against the real cameras in .env
npm run rtsp-url     # print each camera's RTSP URLs (no password) for VLC
```

Runtime dependencies are `fastify`, `@fastify/static`, `fast-xml-parser` and `zod`. React and Vite are used only
to build the dashboard.

## Notes on these cameras (verified)

- **Wi-Fi only for video/ONVIF.** The RJ45 port links and gets an address, but serves only the Tuya cloud port (6668).
  The cameras are 2.4 GHz only.
- RTSP is on **5543**, and the path token changes after a reset or password change. CamLink always asks the camera over ONVIF, so nothing is hardcoded.
- **Main is H.265** even though ONVIF says H.264. **RTSP-over-TCP stalls**, so the relay uses UDP (with `rtspAnyPort`).
- A camera serves about 2 RTSP sessions. Streams are pulled **only while watched**.
- ONVIF snapshots return HTTP 500 (firmware), and no bitrate range is reported. Bitrate stays read-only.
- Clocks may report local time as UTC. CamLink compensates in the login digest, and **Sync to server time** fixes it.
- Lag or dropouts usually come from Wi-Fi. If the PC runs a hotspot for a camera while its own Wi-Fi is also connected
  elsewhere, the single radio has to hop between bands. Prefer putting the cameras and the PC on the same 2.4 GHz-capable network.

## Security

- Credentials live only in `.env` (git-ignored). They are never sent to the browser or written to logs.
- MediaMTX listens on **127.0.0.1** only (API, WebRTC signalling, RTSP re-stream). Publishing is denied, and the
  server forwards WebRTC signalling only for configured `camN_main` / `camN_sub` paths.
- Camera-supplied URLs (service addresses, stream and snapshot URLs) are pinned to the configured camera IP.
