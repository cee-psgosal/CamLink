"""CamLink desktop viewer: 1-3 camera views side by side (native VLC decoding, full-quality H.265),
plus pan/tilt and presets for the selected camera.

Video comes from the local MediaMTX relay (rtsp://127.0.0.1:8554/camN_main|sub, no password needed);
camera list, health and pan/tilt go through the CamLink server API (http://127.0.0.1:3010).
Both are started by start.ps1, which also launches this app.

Keys: arrow keys = pan/tilt the selected camera, F11 = fullscreen, Esc = leave fullscreen / maximize.
"""

from __future__ import annotations

import json
import os
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
from tkinter import messagebox, ttk

# Let python-vlc find libvlc.dll from a standard VLC install.
for _vlc_dir in (r"C:\Program Files\VideoLAN\VLC", r"C:\Program Files (x86)\VideoLAN\VLC"):
    if os.path.isdir(_vlc_dir):
        os.add_dll_directory(_vlc_dir)
        os.environ.setdefault("PYTHON_VLC_MODULE_PATH", _vlc_dir)
        break

import vlc  # noqa: E402  (needs the DLL directory above)

API = os.environ.get("CAMLINK_API", "http://127.0.0.1:3010").rstrip("/")
RTSP = os.environ.get("CAMLINK_RTSP", "rtsp://127.0.0.1:8554").rstrip("/")

STALL_SECONDS = 8  # no new video time for this long => restart the player
MOVE_REFRESH_MS = 600  # server sends moves with a 1 s camera-side timeout; refresh well before
STATUS_COLORS = {"online": "#16a34a", "offline": "#dc2626", "auth_error": "#dc2626", "connecting": "#d97706"}
DIRS = {
    "up": (0, 1), "down": (0, -1), "left": (-1, 0), "right": (1, 0),
    "up-left": (-1, 1), "up-right": (1, 1), "down-left": (-1, -1), "down-right": (1, -1),
}
ARROWS = {"up": "▲", "down": "▼", "left": "◀", "right": "▶",
          "up-left": "◤", "up-right": "◥", "down-left": "◣", "down-right": "◢"}
KEYS = {"Up": "up", "Down": "down", "Left": "left", "Right": "right"}


# ---------------------------------------------------------------- CamLink API (localhost only)

def api(method: str, path: str, body: dict | None = None, timeout: float = 6):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error", {}).get("message", "")
        except Exception:  # noqa: BLE001
            msg = ""
        raise RuntimeError(msg or f"HTTP {e.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise RuntimeError("CamLink server not reachable") from e


def in_background(fn, on_error=None):
    """Run a blocking API call off the UI thread."""

    def run():
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            if on_error:
                on_error(str(e))

    threading.Thread(target=run, daemon=True).start()


# ---------------------------------------------------------------- one camera tile

class Tile:
    def __init__(self, app: "App", cam: dict, vlc_instance: vlc.Instance):
        self.app = app
        self.id = cam["id"]
        self.name = cam["name"]
        self.status = cam["health"]["status"]
        self.quality = "main"  # HD by default: the reason for a native app
        self.want_play = False
        self.last_time = -1
        self.last_change = time.monotonic()
        self.fail_count = 0
        self.retry_at = 0.0

        self.frame = tk.Frame(app.wall, bg="#222", highlightthickness=2, highlightbackground="#333")
        # Slim header (≈20 px) so the video gets nearly all of the tile.
        head = self.head = tk.Frame(self.frame, bg="#111")
        head.pack(fill="x")
        small = ("Segoe UI", 8)
        btn = dict(relief="flat", fg="#fff", font=small, bd=0, padx=4, pady=0, highlightthickness=0)
        self.dot = tk.Label(head, text="●", fg=STATUS_COLORS.get(self.status, "#888"), bg="#111", font=small)
        self.dot.pack(side="left", padx=(6, 3))
        tk.Label(head, text=self.name, fg="#fff", bg="#111", font=("Segoe UI", 9, "bold")).pack(side="left")
        self.state_lbl = tk.Label(head, text="", fg="#aab", bg="#111", font=small)
        self.state_lbl.pack(side="left", padx=6)
        tk.Button(head, text="⛶", bg="#333", command=lambda: app.toggle_maximize(self), **btn).pack(side="right", padx=(2, 4), pady=1)
        self.audio_btn = tk.Button(head, text="🔇", bg="#333", command=lambda: app.toggle_audio(self), **btn)
        self.audio_btn.pack(side="right", padx=2, pady=1)
        self.q_btn = tk.Button(head, text="HD", bg="#2563eb", command=self.toggle_quality, **btn)
        self.q_btn.pack(side="right", padx=2, pady=1)

        self.video = tk.Frame(self.frame, bg="black")
        self.video.pack(fill="both", expand=True)
        for w in (self.frame, self.video):
            w.bind("<Button-1>", lambda _e: app.select(self))
            w.bind("<Double-Button-1>", lambda _e: app.toggle_maximize(self))

        self.player = vlc_instance.media_player_new()
        self.player.audio_set_mute(True)
        # Let Tk receive clicks/keys on the video area (for select / double-click / arrows).
        self.player.video_set_mouse_input(False)
        self.player.video_set_key_input(False)

    # -- playback
    def url(self) -> str:
        return f"{RTSP}/{self.id}_{self.quality}"

    def start(self):
        self.want_play = True
        media = self.player.get_instance().media_new(self.url())
        # Relay re-stream is local TCP; keep the buffer small for low latency.
        media.add_option(":rtsp-tcp")
        media.add_option(":network-caching=300")
        if self.app.audio_tile is self and self.app.level_boost.get():
            # Compressor + volume normaliser: quiet voices up, sudden loud sounds down.
            # (VLC only takes audio filters when a stream starts.)
            media.add_option(":audio-filter=compressor:normvol")
            media.add_option(":norm-max-level=4.0")
        self.player.set_media(media)
        self.player.set_hwnd(self.video.winfo_id())
        self.player.play()
        self.last_time = -1
        self.last_change = time.monotonic()
        self.set_state("connecting…")

    def stop(self, state_text: str = ""):
        self.want_play = False
        self.player.stop()
        self.set_state(state_text)

    def restart_later(self, reason: str):
        self.player.stop()
        self.fail_count += 1
        wait = min(10, 2 ** min(self.fail_count, 3))
        self.retry_at = time.monotonic() + wait
        self.set_state(f"{reason} — retry in {wait}s")

    def toggle_quality(self):
        self.quality = "sub" if self.quality == "main" else "main"
        self.q_btn.config(text="HD" if self.quality == "main" else "SD", bg="#2563eb" if self.quality == "main" else "#555")
        if self.status == "online":
            self.player.stop()
            self.fail_count = 0
            self.start()

    def set_state(self, text: str):
        self.state_lbl.config(text=text)

    def set_audio(self, on: bool):
        """Listen to the camera's microphone (G.711). Talking back isn't possible over ONVIF on these cameras."""
        self.player.audio_set_mute(not on)
        if on:
            self.app.apply_audio_fx(self)
        else:
            self.player.set_equalizer(None)
        self.audio_btn.config(text="🔊" if on else "🔇", bg="#16a34a" if on else "#333")

    def update_health(self, cam: dict):
        self.status = cam["health"]["status"]
        self.dot.config(fg=STATUS_COLORS.get(self.status, "#888"))
        if self.status == "online" and not self.want_play:
            self.fail_count = 0
            self.start()
        elif self.status != "online" and self.want_play:
            err = (cam["health"].get("lastError") or {}).get("message", "")
            self.stop("login rejected — check .env" if self.status == "auth_error" else "camera offline")
            if err and self.status == "auth_error":
                self.app.set_message(f"{self.name}: {err}")

    def watchdog(self):
        """Called every second: restart on error/end, or when video time stops advancing."""
        if not self.want_play:
            return
        now = time.monotonic()
        if self.retry_at:
            if now >= self.retry_at:
                self.retry_at = 0.0
                self.start()
            return
        state = self.player.get_state()
        if state in (vlc.State.Error, vlc.State.Ended, vlc.State.Stopped):
            self.restart_later("stream ended")
            return
        t = self.player.get_time()
        if state == vlc.State.Playing and t > 0:
            if t != self.last_time:
                if self.last_time <= 0:
                    w, h = self.player.video_get_size(0)
                    self.set_state(f"live {w}×{h}" if w else "live")
                    self.fail_count = 0
                    if self.app.audio_tile is self:
                        self.app.apply_audio_fx(self)  # re-apply volume/EQ after a (re)start
                self.last_time = t
                self.last_change = now
            elif now - self.last_change > STALL_SECONDS:
                self.restart_later("stalled")
        elif now - self.last_change > 20:
            self.restart_later("no video")


# ---------------------------------------------------------------- main window

class App:
    def __init__(self, root: tk.Tk):
        self.root = root
        root.title("CamLink")
        root.geometry("1400x800")
        try:
            root.state("zoomed")  # start maximized: bigger videos
        except tk.TclError:
            pass
        root.configure(bg="#181c22")
        self.vlc = vlc.Instance("--quiet", "--no-video-title-show", "--avcodec-hw=any")
        self.tiles: list[Tile] = []
        self.selected: Tile | None = None
        self.maximized: Tile | None = None
        self.moving: str | None = None
        self.move_job: str | None = None
        self.speed = tk.DoubleVar(value=0.5)
        # Listening: one audible tile, with optional enhancement.
        self.audio_tile: Tile | None = None
        self.audio_volume = tk.DoubleVar(value=150)
        self.voice_eq = tk.BooleanVar(value=True)
        self.level_boost = tk.BooleanVar(value=False)

        style = ttk.Style()
        style.theme_use("clam")

        self.mode = "spotlight"  # selected camera big, others stacked beside it; "grid" = equal tiles

        # Slim top bar (≈24 px).
        top = tk.Frame(root, bg="#181c22")
        top.pack(fill="x", padx=4, pady=(2, 2))
        small = ("Segoe UI", 9)
        bar_btn = dict(relief="flat", bg="#2a313b", fg="#e6e9ee", font=("Segoe UI", 8), bd=0, padx=8, pady=1)
        tk.Label(top, text="CamLink", fg="#fff", bg="#181c22", font=("Segoe UI", 10, "bold")).pack(side="left", padx=(4, 0))
        self.summary = tk.Label(top, text="connecting to CamLink server…", fg="#8b95a5", bg="#181c22", font=small)
        self.summary.pack(side="left", padx=10)
        self.toggle_btn = tk.Button(top, text="Hide controls (C)", command=self.toggle_controls, **bar_btn)
        self.toggle_btn.pack(side="right", padx=(4, 4))
        self.mode_btn = tk.Button(top, text="Grid layout (L)", command=self.toggle_mode, **bar_btn)
        self.mode_btn.pack(side="right", padx=4)
        self.msg = tk.Label(top, text="", fg="#f59e0b", bg="#181c22", font=small)
        self.msg.pack(side="right", padx=8)

        # Controls live in a compact strip at the bottom so the (landscape) videos get the full width.
        self.controls = tk.Frame(root, bg="#20252d")
        self.controls.pack(side="bottom", fill="x", padx=4, pady=(0, 4))
        self.build_controls()
        self.wall = tk.Frame(root, bg="#181c22")
        self.wall.pack(side="top", fill="both", expand=True, padx=4, pady=(0, 4))
        self.wall.bind("<Configure>", lambda _e: self.layout())

        root.bind("<F11>", lambda _e: root.attributes("-fullscreen", not root.attributes("-fullscreen")))
        root.bind("<KeyPress-c>", lambda e: None if self.typing(e) else self.toggle_controls())
        root.bind("<KeyPress-l>", lambda e: None if self.typing(e) else self.toggle_mode())
        root.bind("<Escape>", self.on_escape)
        root.bind("<KeyPress>", self.on_key_down)
        root.bind("<KeyRelease>", self.on_key_up)
        root.bind("<FocusOut>", lambda _e: self.ptz_stop())
        root.protocol("WM_DELETE_WINDOW", self.close)

        self.load_cameras()
        self.tick()

    # -- bottom control strip (selected camera): one column per section, left to right
    def build_controls(self):
        bg, fg, dim = "#20252d", "#e6e9ee", "#8b95a5"
        lbl = dict(bg=bg, fg=fg, font=("Segoe UI", 10))

        def section(title: str, width: int | None = None) -> tk.Frame:
            col = tk.Frame(self.controls, bg=bg, width=width or 0)
            col.pack(side="left", fill="y", padx=(10, 6), pady=4)
            tk.Label(col, text=title, bg=bg, fg=dim, font=("Segoe UI", 7, "bold")).pack(anchor="w", pady=(0, 2))
            return col

        def divider():
            tk.Frame(self.controls, bg="#2a313b", width=1).pack(side="left", fill="y", pady=4)

        # Selected camera
        s = section("SELECTED CAMERA")
        self.sel_name = tk.Label(s, text="No camera selected", **{**lbl, "font": ("Segoe UI", 11, "bold")})
        self.sel_name.pack(anchor="w")
        self.sel_info = tk.Label(s, text="", justify="left", wraplength=210, **{**lbl, "fg": dim, "font": ("Segoe UI", 9)})
        self.sel_info.pack(anchor="w")
        divider()

        # Pan / tilt
        p = section("PAN / TILT  (hold, or arrow keys)")
        row = tk.Frame(p, bg=bg)
        row.pack(anchor="w")
        pad = tk.Frame(row, bg=bg)
        pad.pack(side="left")
        layout = [["up-left", "up", "up-right"], ["left", "home", "right"], ["down-left", "down", "down-right"]]
        for r, line in enumerate(layout):
            for c, d in enumerate(line):
                if d == "home":
                    b = tk.Button(pad, text="⌂", width=3, font=("Segoe UI", 8), pady=0, command=self.ptz_home)
                else:
                    b = tk.Button(pad, text=ARROWS[d], width=3, font=("Segoe UI", 8), pady=0)
                    b.bind("<ButtonPress-1>", lambda _e, d=d: self.ptz_start(d))
                    b.bind("<ButtonRelease-1>", lambda _e: self.ptz_stop())
                b.grid(row=r, column=c, padx=1, pady=1)
        sp = tk.Frame(row, bg=bg)
        sp.pack(side="left", padx=(10, 0), anchor="n")
        tk.Label(sp, text="Speed", bg=bg, fg=dim, font=("Segoe UI", 8)).pack(anchor="w")
        for text, val in (("Slow", 0.25), ("Normal", 0.5), ("Fast", 1.0)):
            tk.Radiobutton(sp, text=text, value=val, variable=self.speed, bg=bg, fg=fg, selectcolor="#2563eb",
                           activebackground=bg, font=("Segoe UI", 8), pady=0).pack(anchor="w")
        divider()

        # Presets
        pr = section("PRESETS")
        r1 = tk.Frame(pr, bg=bg)
        r1.pack(anchor="w")
        self.preset_box = ttk.Combobox(r1, state="readonly", width=16)
        self.preset_box.pack(side="left")
        tk.Button(r1, text="Go", width=4, command=self.preset_go).pack(side="left", padx=(4, 0))
        r2 = tk.Frame(pr, bg=bg)
        r2.pack(anchor="w", pady=(6, 0))
        self.preset_name = ttk.Entry(r2, width=18)
        self.preset_name.pack(side="left")
        tk.Button(r2, text="Save", width=4, command=self.preset_save).pack(side="left", padx=(4, 0))
        self.presets: list[dict] = []
        divider()

        # Image
        im = section("IMAGE")
        self.image_box = tk.Frame(im, bg=bg, width=260)
        self.image_box.pack(anchor="w", fill="x")
        self.image_vars: dict[str, tk.DoubleVar] = {}
        divider()

        # Audio enhancement (applies to the camera with 🔊 on)
        au = section("AUDIO  (camera with 🔊)")
        vr = tk.Frame(au, bg=bg)
        vr.pack(anchor="w")
        tk.Label(vr, text="Volume", width=7, anchor="w", bg=bg, fg=fg, font=("Segoe UI", 9)).pack(side="left")
        ttk.Scale(vr, from_=0, to=200, variable=self.audio_volume, length=120,
                  command=self.on_audio_settings).pack(side="left")
        self.volume_lbl = tk.Label(vr, text=f"{int(self.audio_volume.get())} %", width=5, bg=bg, fg=dim, font=("Segoe UI", 8))
        self.volume_lbl.pack(side="left")
        chk = dict(bg=bg, fg=fg, selectcolor="#2563eb", activebackground=bg, font=("Segoe UI", 9), anchor="w", pady=0)
        tk.Checkbutton(au, text="Voice clarity (cut hum/hiss)", variable=self.voice_eq,
                       command=self.on_audio_settings, **chk).pack(anchor="w")
        tk.Checkbutton(au, text="Level boost (quiet voices up)", variable=self.level_boost,
                       command=self.on_level_boost, **chk).pack(anchor="w")
        divider()

        # Camera actions + help
        ca = section("CAMERA")
        tk.Button(ca, text="Sync time to this PC", command=self.sync_time).pack(fill="x")
        tk.Button(ca, text="Reboot camera…", command=self.reboot).pack(fill="x", pady=(4, 0))
        tk.Label(ca, text="Click a video to select · ⛶/double-click maximize\nL layout · C controls · F11 fullscreen",
                 justify="left", bg=bg, fg=dim, font=("Segoe UI", 7)).pack(anchor="w", pady=(4, 0))

    def toggle_mode(self):
        self.mode = "grid" if self.mode == "spotlight" else "spotlight"
        self.mode_btn.config(text="Grid layout (L)" if self.mode == "spotlight" else "Spotlight layout (L)")
        self.layout()

    def toggle_controls(self):
        if self.controls.winfo_ismapped():
            self.controls.pack_forget()
            self.toggle_btn.config(text="Show controls (C)")
        else:
            self.controls.pack(side="bottom", fill="x", padx=4, pady=(0, 4), before=self.wall)
            self.toggle_btn.config(text="Hide controls (C)")

    @staticmethod
    def typing(e) -> bool:
        return isinstance(e.widget, (tk.Entry, ttk.Entry, ttk.Combobox))

    # -- cameras
    def load_cameras(self):
        def fetch():
            cams = api("GET", "/api/cameras")
            self.root.after(0, lambda: self.create_tiles(cams))

        def retry(err: str):
            self.root.after(0, lambda: self.summary.config(text=f"{err} — retrying…"))
            self.root.after(2000, self.load_cameras)

        in_background(fetch, retry)

    def create_tiles(self, cams: list[dict]):
        for cam in cams:
            self.tiles.append(Tile(self, cam, self.vlc))
        self.layout()
        if self.tiles:
            self.select(self.tiles[0])
        self.root.after(300, self.refresh_health)

    GAP = 4
    BORDER = 4  # 2 px highlight on each side

    def place_tile(self, t: Tile, x: float, y: float, vid_w: float):
        """Place a tile whose video area is exactly vid_w × vid_w·9/16."""
        head = t.head.winfo_reqheight()
        vid_w = max(int(vid_w), 120)
        t.frame.place(x=int(x), y=int(y), width=vid_w + self.BORDER, height=int(vid_w * 9 / 16) + head + self.BORDER)

    def layout(self):
        """Exact 16:9 videos. Spotlight: selected camera large + others stacked at the right.
        Grid: equal tiles, choosing the column count that makes them largest."""
        shown = [self.maximized] if self.maximized else self.tiles
        for t in self.tiles:
            if t not in shown:
                t.frame.place_forget()
        if not shown:
            return
        W, H = self.wall.winfo_width(), self.wall.winfo_height()
        if W < 50 or H < 50:
            return
        if self.mode == "spotlight" and len(shown) > 1 and self.selected in shown:
            self.layout_spotlight(shown, W, H)
        else:
            self.layout_grid(shown, W, H)

    def layout_spotlight(self, shown: list[Tile], W: int, H: int):
        gap, border = self.GAP, self.BORDER
        main = self.selected
        others = [t for t in shown if t is not main]
        head = max(t.head.winfo_reqheight() for t in shown)
        k = len(others)
        # Small views: as tall as stacking allows, but keep at least ~22 % of the width for them.
        stack_h = (H - gap * (k - 1)) / k
        s_stack = (stack_h - head - border) * 16 / 9
        main_max = (H - head - border) * 16 / 9
        s_room = W - gap - (main_max + border) - border
        s = min(s_stack, max(s_room, W * 0.22))
        m = min(W - (s + border) - gap - border, main_max)
        main_h = m * 9 / 16 + head + border
        total_w = (m + border) + gap + (s + border)
        x0 = max(0, (W - total_w) / 2)
        self.place_tile(main, x0, max(0, (H - main_h) / 2), m)
        small_h = s * 9 / 16 + head + border
        col_h = k * small_h + gap * (k - 1)
        y = max(0, (H - col_h) / 2)
        for t in others:
            self.place_tile(t, x0 + m + border + gap, y, s)
            y += small_h + gap

    def layout_grid(self, shown: list[Tile], W: int, H: int):
        gap, border = self.GAP, self.BORDER
        head = max(t.head.winfo_reqheight() for t in shown)
        n = len(shown)
        best = None
        for cols in range(1, n + 1):
            rows = -(-n // cols)
            vid_w = min((W - gap * (cols - 1)) / cols - border,
                        ((H - gap * (rows - 1)) / rows - head - border) * 16 / 9)
            if best is None or vid_w > best[0]:
                best = (vid_w, cols, rows)
        vid_w, cols, rows = best
        vid_w = max(int(vid_w), 160)
        tile_w = vid_w + border
        tile_h = int(vid_w * 9 / 16) + head + border
        total_h = rows * tile_h + gap * (rows - 1)
        y0 = max(0, (H - total_h) // 2)
        for i, t in enumerate(shown):
            r, c = divmod(i, cols)
            in_row = min(cols, n - r * cols)  # centre a shorter last row
            row_w = in_row * tile_w + gap * (in_row - 1)
            x0 = max(0, (W - row_w) // 2)
            t.frame.place(x=x0 + c * (tile_w + gap), y=y0 + r * (tile_h + gap), width=tile_w, height=tile_h)

    def refresh_health(self):
        def fetch():
            cams = api("GET", "/api/cameras")
            self.root.after(0, lambda: self.apply_health(cams))

        in_background(fetch, lambda err: self.root.after(0, lambda: self.summary.config(text=err)))
        self.root.after(3000, self.refresh_health)

    def apply_health(self, cams: list[dict]):
        by_id = {c["id"]: c for c in cams}
        online = sum(1 for c in cams if c["health"]["status"] == "online")
        self.summary.config(text=f"{online}/{len(cams)} cameras online")
        for t in self.tiles:
            if t.id in by_id:
                t.update_health(by_id[t.id])
        if self.selected and self.selected.id in by_id:
            h = by_id[self.selected.id]["health"]
            info = f"Status: {h['status']}"
            if h.get("clockSkewSeconds") is not None:
                info += f" · clock skew {h['clockSkewSeconds']} s"
            if h.get("lastError"):
                info += f"\n{h['lastError']['message']}"
            self.sel_info.config(text=info)

    def tick(self):
        for t in self.tiles:
            try:
                t.watchdog()
            except Exception as e:  # noqa: BLE001
                t.set_state(f"error: {e}")
        self.root.after(1000, self.tick)

    def select(self, tile: Tile):
        if self.selected is tile:
            return
        self.ptz_stop()
        if self.selected:
            self.selected.frame.config(highlightbackground="#333")
        self.selected = tile
        tile.frame.config(highlightbackground="#2563eb")
        self.sel_name.config(text=tile.name)
        self.sel_info.config(text=f"Status: {tile.status}")
        if self.mode == "spotlight":
            self.layout()  # the selected camera becomes the big view
        self.load_presets()
        self.load_imaging()

    def toggle_maximize(self, tile: Tile):
        self.select(tile)
        self.maximized = None if self.maximized is tile else tile
        self.layout()

    def on_escape(self, _e=None):
        if self.root.attributes("-fullscreen"):
            self.root.attributes("-fullscreen", False)
        elif self.maximized:
            self.maximized = None
            self.layout()

    def set_message(self, text: str):
        self.msg.config(text=text)
        if text:
            self.root.after(8000, lambda: self.msg.cget("text") == text and self.msg.config(text=""))

    # -- pan / tilt
    def ptz_start(self, d: str):
        if not self.selected or self.moving == d:
            return
        self.ptz_cancel_job()
        self.moving = d
        cam = self.selected.id
        vx, vy = DIRS[d]
        s = self.speed.get()

        def send():
            if self.moving != d:
                return
            in_background(lambda: api("POST", f"/api/cameras/{cam}/ptz/move", {"x": vx * s, "y": vy * s}),
                          lambda err: self.root.after(0, lambda: self.set_message(f"Pan/tilt: {err}")))
            self.move_job = self.root.after(MOVE_REFRESH_MS, send)

        send()

    def ptz_cancel_job(self):
        if self.move_job:
            self.root.after_cancel(self.move_job)
            self.move_job = None

    def ptz_stop(self):
        self.ptz_cancel_job()
        if self.moving is None or not self.selected:
            self.moving = None
            return
        self.moving = None
        cam = self.selected.id
        in_background(lambda: api("POST", f"/api/cameras/{cam}/ptz/stop"),
                      lambda err: self.root.after(0, lambda: self.set_message(f"Stop: {err}")))

    def ptz_home(self):
        if self.selected:
            cam = self.selected.id
            in_background(lambda: api("POST", f"/api/cameras/{cam}/ptz/home"),
                          lambda err: self.root.after(0, lambda: self.set_message(f"Home: {err}")))

    def on_key_down(self, e):
        if isinstance(e.widget, (tk.Entry, ttk.Entry, ttk.Combobox)):
            return
        d = KEYS.get(e.keysym)
        if d:
            self.ptz_start(d)  # Windows auto-repeat sends repeated KeyPress; ptz_start ignores repeats

    def on_key_up(self, e):
        if KEYS.get(e.keysym) and not isinstance(e.widget, (tk.Entry, ttk.Entry, ttk.Combobox)):
            self.ptz_stop()

    # -- presets / time
    def load_presets(self):
        if not self.selected:
            return
        cam = self.selected.id

        def fetch():
            presets = api("GET", f"/api/cameras/{cam}/ptz/presets") or []

            def show():
                if self.selected and self.selected.id == cam:
                    self.presets = presets
                    self.preset_box.config(values=[p["name"] for p in presets])
                    self.preset_box.set(presets[0]["name"] if presets else "")

            self.root.after(0, show)

        in_background(fetch, lambda _err: self.root.after(0, lambda: self.preset_box.config(values=[])))

    def preset_go(self):
        i = self.preset_box.current()
        if self.selected and i >= 0:
            cam, token = self.selected.id, self.presets[i]["token"]
            in_background(lambda: api("POST", f"/api/cameras/{cam}/ptz/presets/{token}/goto"),
                          lambda err: self.root.after(0, lambda: self.set_message(f"Preset: {err}")))

    def preset_save(self):
        name = self.preset_name.get().strip()
        if not (self.selected and name):
            return
        cam = self.selected.id

        def save():
            api("POST", f"/api/cameras/{cam}/ptz/presets", {"name": name})
            self.root.after(0, lambda: (self.preset_name.delete(0, "end"), self.load_presets(), self.set_message(f"Saved preset “{name}”")))

        in_background(save, lambda err: self.root.after(0, lambda: self.set_message(f"Save preset: {err}")))

    # -- audio / image / reboot
    def toggle_audio(self, tile: Tile):
        """One camera audible at a time."""
        turn_on = self.audio_tile is not tile
        previous = self.audio_tile
        self.audio_tile = tile if turn_on else None
        for t in self.tiles:
            t.set_audio(t is self.audio_tile)
        # Level boost lives in the stream's filter chain: (re)start whichever tile gains or loses it.
        if self.level_boost.get():
            for t in {previous, self.audio_tile} - {None}:
                self.restart_tile(t)

    def restart_tile(self, t: Tile):
        if t.status == "online":
            t.player.stop()
            t.fail_count = 0
            t.retry_at = 0.0
            t.start()

    # Voice clarity EQ for VLC's ISO bands 31, 62, 125, 250, 500, 1k, 2k, 4k, 8k, 16k Hz:
    # cut hum/rumble below 250 Hz and hiss above 8 kHz, lift the 1–4 kHz speech range.
    VOICE_EQ = (3.0, [-12, -12, -8, -3, 1, 4, 6, 4, -3, -12])

    def voice_equalizer(self) -> vlc.AudioEqualizer:
        if not hasattr(self, "_voice_eq"):
            eq = vlc.AudioEqualizer()
            preamp, gains = self.VOICE_EQ
            eq.set_preamp(preamp)
            for i in range(min(len(gains), vlc.libvlc_audio_equalizer_get_band_count())):
                eq.set_amp_at_index(float(gains[i]), i)
            self._voice_eq = eq
        return self._voice_eq

    def apply_audio_fx(self, tile: Tile):
        """Volume (0–200 %) and voice EQ apply instantly to the audible tile."""
        tile.player.audio_set_volume(int(self.audio_volume.get()))
        tile.player.set_equalizer(self.voice_equalizer() if self.voice_eq.get() else None)

    def on_audio_settings(self, *_):
        self.volume_lbl.config(text=f"{int(self.audio_volume.get())} %")
        if self.audio_tile:
            self.apply_audio_fx(self.audio_tile)

    def on_level_boost(self):
        if self.audio_tile:
            self.restart_tile(self.audio_tile)
            self.set_message("Level boost " + ("on" if self.level_boost.get() else "off") + " — reconnecting that camera")

    IMAGE_LABELS = {"brightness": "Brightness", "colorSaturation": "Saturation", "contrast": "Contrast", "sharpness": "Sharpness"}

    def load_imaging(self):
        for w in self.image_box.winfo_children():
            w.destroy()
        self.image_vars = {}
        if not self.selected:
            return
        cam = self.selected.id
        tk.Label(self.image_box, text="loading…", bg="#20252d", fg="#8b95a5", font=("Segoe UI", 8)).pack(anchor="w")

        def fetch():
            data = api("GET", f"/api/cameras/{cam}/imaging")
            self.root.after(0, lambda: self.show_imaging(cam, data))

        def fail(err: str):
            def show():
                for w in self.image_box.winfo_children():
                    w.destroy()
                tk.Label(self.image_box, text=f"unavailable: {err}", bg="#20252d", fg="#8b95a5",
                         font=("Segoe UI", 8), wraplength=220, justify="left").pack(anchor="w")

            self.root.after(0, show)

        in_background(fetch, fail)

    def show_imaging(self, cam: str, data: dict):
        if not self.selected or self.selected.id != cam:
            return
        for w in self.image_box.winfo_children():
            w.destroy()
        options, settings = data.get("options", {}), data.get("settings", {})
        if not options:
            tk.Label(self.image_box, text="no image controls reported", bg="#20252d", fg="#8b95a5", font=("Segoe UI", 8)).pack(anchor="w")
        for key, rng in options.items():
            row = tk.Frame(self.image_box, bg="#20252d")
            row.pack(fill="x", pady=1)
            tk.Label(row, text=self.IMAGE_LABELS.get(key, key), width=10, anchor="w", bg="#20252d", fg="#e6e9ee",
                     font=("Segoe UI", 9)).pack(side="left")
            var = tk.DoubleVar(value=settings.get(key, (rng["min"] + rng["max"]) / 2))
            self.image_vars[key] = var
            value_lbl = tk.Label(row, width=4, bg="#20252d", fg="#8b95a5", font=("Segoe UI", 8))
            scale = ttk.Scale(row, from_=rng["min"], to=rng["max"], variable=var, length=150,
                              command=lambda v, lab=value_lbl: lab.config(text=f"{float(v):.0f}"))
            scale.pack(side="left", fill="x", expand=True)
            value_lbl.pack(side="left")
            value_lbl.config(text=f"{var.get():.0f}")
            scale.bind("<ButtonRelease-1>", lambda _e, k=key: self.apply_imaging(k))
        if options:
            tk.Button(self.image_box, text="Reset to default", command=self.reset_imaging).pack(fill="x", pady=(6, 0))

    def apply_imaging(self, key: str):
        if not self.selected or key not in self.image_vars:
            return
        cam, value = self.selected.id, round(self.image_vars[key].get())
        in_background(lambda: api("PUT", f"/api/cameras/{cam}/imaging", {key: value}),
                      lambda err: self.root.after(0, lambda: self.set_message(f"{self.IMAGE_LABELS.get(key, key)}: {err}")))

    def reset_imaging(self):
        """Factory defaults: every image control back to the middle of its range (50 on these cameras)."""
        if not self.selected:
            return
        cam, name = self.selected.id, self.selected.name

        def go():
            data = api("POST", f"/api/cameras/{cam}/imaging/reset")
            self.root.after(0, lambda: (self.show_imaging(cam, data), self.set_message(f"{name}: image settings reset to default")))

        in_background(go, lambda err: self.root.after(0, lambda: self.set_message(f"Reset image: {err}")))

    def reboot(self):
        if not self.selected:
            return
        cam, name = self.selected.id, self.selected.name
        if not messagebox.askyesno("Reboot camera", f"Reboot {name}?\nIt will be offline for about a minute."):
            return

        def go():
            api("POST", f"/api/cameras/{cam}/reboot", timeout=10)
            self.root.after(0, lambda: self.set_message(f"{name} is rebooting…"))

        in_background(go, lambda err: self.root.after(0, lambda: self.set_message(f"Reboot: {err}")))

    def sync_time(self):
        if not self.selected:
            return
        cam, name = self.selected.id, self.selected.name

        def sync():
            r = api("POST", f"/api/cameras/{cam}/time/sync", timeout=15)
            self.root.after(0, lambda: self.set_message(f"{name}: clock synced (skew now {r['skewSeconds']} s)"))

        in_background(sync, lambda err: self.root.after(0, lambda: self.set_message(f"Time sync: {err}")))

    def close(self):
        self.ptz_stop()
        for t in self.tiles:
            t.want_play = False
            t.player.stop()
            t.player.release()
        self.vlc.release()
        self.root.destroy()


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()
