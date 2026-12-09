#!/usr/bin/env python3
"""Dev-only end-to-end validation harness for browser `.mcpr` recording.

This is NOT part of the runtime mod: the Rust server mod cannot render or
record. This harness instead starts a Horizon web server + web relay,
autoplays a browser client as the camera player, drives a short timelapse
through the livecam mod's HTTP API, runs the browser client's own
`studio record start|status|stop` controls, then pulls the resulting
`.mcpr` out of the browser's OPFS and structurally validates it.

Requires (in addition to the standard library): `playwright` (with its
Chromium build installed) and `websockets`.

The mod token is read from `--mod-token` / `$LIVECAM_TOKEN` and is never
printed. Example:

    LIVECAM_TOKEN=... python3 tools/validate_browser_recording.py \
        --server HOST:PORT --web-root /path/to/horizon \
        --resources /path/to/resources --out /tmp/livecamweb.mcpr
"""

import argparse
import base64
import io
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

# Optional dependencies: imported defensively so `--help` / clear errors
# work on machines without them.
try:
    from playwright.sync_api import sync_playwright
except Exception:  # pragma: no cover - depends on environment
    sync_playwright = None

try:
    from websockets.sync.client import connect as _ws_connect
except Exception:  # pragma: no cover - depends on environment
    _ws_connect = None

# Same WebGPU/SwiftShader flags used by Horizon Web, plus autoplay allowed.
CHROMIUM_ARGS = [
    "--enable-unsafe-webgpu",
    "--use-webgpu-adapter=swiftshader",
    "--ignore-gpu-blocklist",
    "--enable-unsafe-swiftshader",
    "--disable-features=Vulkan",
    "--autoplay-policy=no-user-gesture-required",
]

_SECRETS = []


class HarnessError(Exception):
    """Fatal harness failure with a user-facing message."""


def scrub(text):
    """Remove every known secret from text before it can be printed."""
    out = str(text)
    for secret in _SECRETS:
        if secret:
            out = out.replace(secret, "***")
    return out


def remember_secret(value):
    if value and value not in _SECRETS:
        _SECRETS.append(value)


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class ManagedProcess:
    def __init__(self, cmd, cwd, label):
        self.label = label
        self.log = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
        try:
            self.proc = subprocess.Popen(
                cmd,
                cwd=str(cwd) if cwd else None,
                stdout=self.log,
                stderr=subprocess.STDOUT,
                text=True,
            )
        except OSError as error:
            self.log.close()
            raise HarnessError("failed to start %s: %s" % (label, scrub(error)))
        self.cmd = cmd

    def poll(self):
        return self.proc.poll()

    def tail(self, limit=2000):
        try:
            self.log.flush()
            self.log.seek(0)
            text = self.log.read()
        except Exception:
            return ""
        return scrub(text[-limit:])

    def terminate(self):
        try:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=5)
        except Exception:
            pass
        try:
            self.log.close()
        except Exception:
            pass


def start_managed(cmd, cwd, label):
    proc = ManagedProcess(cmd, cwd, label)
    print("started %s (pid %d)" % (label, proc.proc.pid), file=sys.stderr)
    return proc


def wait_for_http(managed, url, timeout=30):
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        if managed.poll() is not None:
            raise HarnessError(
                "%s exited with code %s:\n%s"
                % (managed.label, managed.poll(), managed.tail())
            )
        try:
            with urllib.request.urlopen(url, timeout=3) as response:
                if response.status < 500:
                    return
        except urllib.error.HTTPError as error:
            if error.code < 500:  # server is answering (even a 404 root)
                return
            last_error = error
            time.sleep(0.25)
        except Exception as error:  # not up yet / connection refused
            last_error = error
            time.sleep(0.25)
    raise HarnessError(
        "timed out waiting for %s at %s (%s); output:\n%s"
        % (managed.label, url, scrub(last_error), managed.tail())
    )


def wait_for_tcp(managed, host, port, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if managed.poll() is not None:
            raise HarnessError(
                "%s exited with code %s:\n%s"
                % (managed.label, managed.poll(), managed.tail())
            )
        try:
            with socket.create_connection((host, port), timeout=2):
                return
        except OSError:
            time.sleep(0.25)
    raise HarnessError(
        "timed out waiting for %s on %s:%d; output:\n%s"
        % (managed.label, host, port, managed.tail())
    )


# ---------------------------------------------------------------------------
# livecam mod HTTP API (Bearer token; token never printed)
# ---------------------------------------------------------------------------


def mod_request(mod_base, token, method, path, body=None, timeout=20):
    data = None
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        mod_base.rstrip("/") + path, data=data, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read().decode("utf-8", "replace")
            return response.status, try_json(text, text)
    except urllib.error.HTTPError as error:
        text = error.read().decode("utf-8", "replace")
        return error.code, try_json(text, text)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise HarnessError(
            "livecam mod request %s %s failed: %s"
            % (method, path, scrub(getattr(error, "reason", error)))
        )


def try_json(text, fallback=None):
    try:
        return json.loads(text)
    except Exception:
        return fallback


# ---------------------------------------------------------------------------
# Browser-control websocket (operator side)
# ---------------------------------------------------------------------------


def _answer_payload(parsed):
    """Unwrap a JSON answer envelope if one is present."""
    if isinstance(parsed, dict):
        for key in ("reply", "result", "output", "response", "value"):
            if key in parsed:
                inner = parsed[key]
                return try_json(inner, inner) if isinstance(inner, str) else inner
    return parsed


def _matches_line(text, parsed, line):
    """True when an answer's envelope names the sent command line exactly."""
    return isinstance(parsed, dict) and parsed.get("line") == line


class ControlClient:
    """Operator websocket to the relay's camera-control endpoint.

    `control(line)` sends one bare command line and matches the answer
    back to it by the JSON envelope's `line` field exactly (the relay
    replies with envelopes like ``{"line":"status","reply":{...}}`` or
    ``{"line":"...","error":"..."}``), unwrapping the `reply` payload.
    """

    def __init__(self, url):
        if _ws_connect is None:
            raise HarnessError(
                "the 'websockets' package is required for the operator "
                "websocket; install it (pip install websockets)"
            )
        remember_secret(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get("token", [""])[0])
        self.ws = _ws_connect(url, open_timeout=15, close_timeout=5)

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass

    def control(self, line, timeout=30):
        # Drain any stale unsolicited pushes so the answer matched below
        # belongs to this line, not to an earlier broadcast.
        drain_deadline = time.time() + 0.3
        while time.time() < drain_deadline:
            try:
                self.ws.recv(timeout=0.05)
            except TimeoutError:
                break
            except Exception:
                break
        self.ws.send(line + "\n")
        deadline = time.time() + timeout
        while time.time() < deadline:
            remaining = deadline - time.time()
            try:
                message = self.ws.recv(timeout=min(0.5, remaining))
            except TimeoutError:
                continue
            except Exception as error:
                raise HarnessError(
                    "control websocket failed waiting for %r: %s"
                    % (line, scrub(error))
                )
            if isinstance(message, bytes):
                message = message.decode("utf-8", "replace")
            text = str(message)
            parsed = try_json(text)
            if _matches_line(text, parsed, line):
                return _answer_payload(parsed)
        raise HarnessError("timed out waiting for control answer to %r" % line)


# ---------------------------------------------------------------------------
# Tolerant parsing of browser `status` / `studio record ...` answers
# ---------------------------------------------------------------------------


def deep_get(obj, *keys):
    """Look up keys through nested dicts and dotted keys ('server.loaded')."""
    if isinstance(obj, dict):
        for key in keys:
            if key in obj:
                return obj[key]
        for key in keys:
            if "." in key:
                head, _, rest = key.partition(".")
                if head in obj:
                    value = deep_get(obj[head], rest)
                    if value is not None:
                        return value
        for value in obj.values():
            found = deep_get(value, *keys)
            if found is not None:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = deep_get(item, *keys)
            if found is not None:
                return found
    return None


def status_is_ready(status, name):
    if isinstance(status, str):
        status = try_json(status, None)
    if not isinstance(status, dict):
        return False
    player = deep_get(status, "player")
    if isinstance(player, dict):
        player_ok = player.get("name", name) == name
    elif isinstance(player, str):
        player_ok = player == name
    else:
        player_ok = False
    loaded = deep_get(status, "server.loaded", "loaded")
    terrain_loading = deep_get(status, "terrain_loading", "terrainLoading")
    pending = deep_get(status, "pending_chunks", "pendingChunks")
    pending_ok = pending in (None, 0, False, [], {})
    return bool(player_ok and loaded is True and not terrain_loading and pending_ok)


def position_from(obj, name):
    """Best-effort [x, y, z] for `name` from a status/players payload."""
    if isinstance(obj, str):
        obj = try_json(obj, None)
    candidates = []
    if isinstance(obj, dict):
        players = obj.get("players")
        if isinstance(players, list):
            candidates.extend(players)
        player = obj.get("player")
        if isinstance(player, (dict, list)):
            candidates.append(player)
        candidates.append(obj)
    for candidate in candidates:
        if isinstance(candidate, dict) and candidate.get("name") not in (None, name):
            continue
        pos = candidate.get("position") if isinstance(candidate, dict) else None
        if isinstance(pos, list) and len(pos) >= 3:
            try:
                return [float(pos[0]), float(pos[1]), float(pos[2])]
            except (TypeError, ValueError):
                pass
        if isinstance(pos, dict):
            try:
                return [float(pos["x"]), float(pos["y"]), float(pos["z"])]
            except (KeyError, TypeError, ValueError):
                pass
    return None


def rotation_from(obj, name):
    if isinstance(obj, str):
        obj = try_json(obj, None)
    if isinstance(obj, dict):
        pools = [obj.get("player")]
        if isinstance(obj.get("players"), list):
            pools.extend(obj["players"])
        for pool in pools:
            if isinstance(pool, dict) and pool.get("name") in (None, name):
                rot = pool.get("rotation")
                if isinstance(rot, list) and len(rot) >= 2:
                    return float(rot[0]), float(rot[1])
    return 0.0, 0.0


def extract_packet_count(answer):
    value = deep_get(answer, "packet_count", "packetCount", "packets")
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(answer, str):
        match = re.search(r"packet[_ ]?count\D*(\d+)", answer, re.IGNORECASE)
        if not match:
            match = re.search(r"\bpackets?\D*(\d+)", answer, re.IGNORECASE)
        if match:
            return int(match.group(1))
    return None


def recording_is_active(answer):
    if isinstance(answer, dict):
        for key in ("active", "recording"):
            if isinstance(answer.get(key), bool):
                return answer[key]
        state = answer.get("status") or answer.get("state")
        if isinstance(state, str):
            return state.strip().lower() in ("active", "recording", "started")
        return None
    if isinstance(answer, str):
        text = answer.lower()
        if "inactive" in text or "not recording" in text:
            return False
        if re.search(r"\bactive\b", text) or text.strip() in ("recording",):
            return True
    return None


def extract_recording_path(answer):
    """Find the `.mcpr` path in a `studio record stop` answer."""
    if isinstance(answer, dict):
        for key in ("path", "file", "mcpr", "recording"):
            value = answer.get(key)
            if isinstance(value, str) and ".mcpr" in value:
                return value
        for value in answer.values():
            found = extract_recording_path(value)
            if found:
                return found
    elif isinstance(answer, list):
        for value in answer:
            found = extract_recording_path(value)
            if found:
                return found
    elif isinstance(answer, str):
        match = re.search(r"[^\s\"']+\.mcpr", answer)
        if match:
            return match.group(0)
    return None


def answer_is_error(answer):
    if isinstance(answer, dict):
        return answer.get("ok") is False or "error" in answer
    if isinstance(answer, str):
        text = answer.strip().lower()
        return text.startswith("error") or '"ok": false' in text.replace(" ", "")
    return False


# ---------------------------------------------------------------------------
# OPFS extraction
# ---------------------------------------------------------------------------


def normalize_opfs_recording_path(path):
    """Normalize a returned recording path for walking browser OPFS.

    Absolute paths keep the historical behavior (strip the leading slash).
    Relative paths returned by `studio record stop` (e.g.
    ``recordings/livecamweb_....mcpr``) are relative to the game home, which
    OPFS stores under ``home/horizon/``, so prefix them unless already there.
    """
    if path.startswith("/"):
        return path[1:]
    if path.startswith("home/horizon/"):
        return path
    return "home/horizon/" + path


OPFS_READ_JS = """
async (path) => {
  try { globalThis.horizonFlush?.(); } catch (e) { /* best effort flush */ }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const parts = String(path).split('/').filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error('empty OPFS path');
  let dir = await navigator.storage.getDirectory();
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part);
  }
  const handle = await dir.getFileHandle(parts[parts.length - 1]);
  const file = await handle.getFile();
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < buf.length; i += chunkSize) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
"""


def read_opfs_file(page, opfs_path):
    try:
        encoded = page.evaluate(OPFS_READ_JS, opfs_path)
    except Exception as error:
        raise HarnessError(
            "failed to read %r from browser OPFS: %s"
            % (opfs_path, scrub(error))
        )
    if not encoded or not isinstance(encoded, str):
        raise HarnessError("browser OPFS read of %r returned no data" % opfs_path)
    try:
        return base64.b64decode(encoded, validate=True)
    except Exception as error:
        raise HarnessError("OPFS payload for %r is not valid base64: %s" % (opfs_path, scrub(error)))


def validate_mcpr(data):
    if not zipfile.is_zipfile(io.BytesIO(data)):
        raise HarnessError("--out is not a zip archive (.mcpr expected)")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = {name.lstrip("./"): name for name in archive.namelist()}
        for required in ("metaData.json", "recording.tmcpr"):
            if required not in names:
                raise HarnessError(
                    ".mcpr is missing %s (contents: %s)"
                    % (required, ", ".join(sorted(names)) or "<empty>")
                )
        size = archive.getinfo(names["recording.tmcpr"]).file_size
    if size <= 0:
        raise HarnessError(".mcpr recording.tmcpr is empty")


# ---------------------------------------------------------------------------
# Process launch (serve.py + horizon-web-relay), with ports chosen freely
# ---------------------------------------------------------------------------


def start_serve(web_root, resources):
    dist = web_root / "web" / "dist"
    port = free_port()
    cmd = [sys.executable, "web/serve.py", "--port", str(port), "--dist", str(dist), "--resources", str(resources)]
    managed = start_managed(cmd, web_root, "web/serve.py")
    return managed, port


def start_relay(web_root, server, camera_token):
    relay_bin = web_root / "target" / "debug" / "horizon-web-relay"
    port = free_port()
    cmd = [relay_bin, "--listen", f"127.0.0.1:{port}", "--target", server, "--no-accounts", "--no-rooms", "--no-downloads", "--camera-control", camera_token]
    managed = start_managed(cmd, web_root, "horizon-web-relay")
    return managed, port


# ---------------------------------------------------------------------------
# Main harness flow
# ---------------------------------------------------------------------------


def build_parser():
    parser = argparse.ArgumentParser(
        description="Validate livecam browser recording end-to-end (dev harness)"
    )
    parser.add_argument("--server", required=True, help="game server HOST:PORT")
    parser.add_argument("--web-root", required=True, help="Horizon web checkout root")
    parser.add_argument("--resources", required=True, help="resources directory for web/serve.py")
    parser.add_argument("--mod-base", default="http://127.0.0.1:8765", help="livecam mod base URL")
    parser.add_argument(
        "--mod-token",
        default=os.environ.get("LIVECAM_TOKEN", ""),
        help="livecam bearer token (default: $LIVECAM_TOKEN)",
    )
    parser.add_argument("--name", default="CameraBot", help="camera player name")
    parser.add_argument("--out", required=True, help="output .mcpr path")
    parser.add_argument("--join-timeout", type=float, default=240, help="seconds to wait for browser join (default: %(default)s)")
    return parser


def run(args):
    if sync_playwright is None or _ws_connect is None:
        raise HarnessError(
            "missing optional dependencies: this harness requires the "
            "'playwright' and 'websockets' Python packages "
            "(pip install playwright websockets; playwright install chromium)"
        )
    if ":" not in args.server:
        raise HarnessError("--server must be HOST:PORT, got %r" % args.server)
    remember_secret(args.mod_token)
    if not args.mod_token:
        raise HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN")

    web_root = Path(args.web_root)
    resources = Path(args.resources)
    out_path = Path(args.out)
    for label, path in (
        ("web-root/web/serve.py", web_root / "web" / "serve.py"),
        ("web-root/target/debug/horizon-web-relay", web_root / "target" / "debug" / "horizon-web-relay"),
        ("web-root/web/dist", web_root / "web" / "dist"),
        ("resources", resources),
    ):
        if not path.exists():
            raise HarnessError("required path does not exist: %s (%s)" % (label, path))
    camera_token = secrets.token_urlsafe(24)
    remember_secret(camera_token)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    screenshot_path = out_path.with_suffix(".png")

    serve = relay = None
    browser = None
    control_client = None
    result = None
    try:
        serve, serve_port = start_serve(web_root, resources)
        serve_base = "http://127.0.0.1:%d" % serve_port
        wait_for_http(serve, serve_base + "/", timeout=30)

        relay, relay_port = start_relay(web_root, args.server, camera_token)
        wait_for_tcp(relay, "127.0.0.1", relay_port, timeout=30)

        relay_ws = "ws://127.0.0.1:%d/" % relay_port
        quoted_token = urllib.parse.quote(camera_token, safe="")
        browser_control_ws = f"ws://127.0.0.1:{relay_port}/?camera=main&token={quoted_token}"
        operator_ws = f"ws://127.0.0.1:{relay_port}/?operator=main&token={quoted_token}"
        game_args = (
            "--server %s --name %s --render-distance 4 --width 640 --height 360"
            % (args.server, args.name)
        )
        page_query = urllib.parse.urlencode(
            {
                "autoplay": "1",
                "camera": "1",
                "relay": relay_ws,
                "args": game_args,
                "control": browser_control_ws,
            }
        )
        page_url = serve_base + "/?" + page_query

        page_messages = []
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chromium",
                headless=not os.environ.get("DISPLAY"),
                args=CHROMIUM_ARGS,
            )
            page = browser.new_page(viewport={"width": 640, "height": 360})
            page.on(
                "console",
                lambda msg: page_messages.append("console: %s" % msg.text),
            )
            page.on(
                "pageerror",
                lambda err: page_messages.append("pageerror: %s" % err),
            )
            try:
                page.goto(page_url, wait_until="load", timeout=120_000)

                # Operator websocket (retried briefly: the relay may need
                # a moment to accept control connections).
                last_error = None
                for _attempt in range(20):
                    try:
                        control_client = ControlClient(operator_ws)
                        break
                    except Exception as error:
                        last_error = error
                        time.sleep(1)
                if control_client is None:
                    raise HarnessError(
                        "could not connect operator websocket: %s" % scrub(last_error)
                    )

                # Wait until the browser player joined and terrain loaded.
                deadline = time.time() + args.join_timeout
                status = None
                while time.time() < deadline:
                    try:
                        status = control_client.control(
                            "status", timeout=min(15, max(1.0, deadline - time.time()))
                        )
                    except HarnessError:
                        time.sleep(1)
                        continue
                    if status_is_ready(status, args.name):
                        break
                    time.sleep(1)
                else:
                    hint = ""
                    if page_messages:
                        hint = "\nlast browser messages:\n" + "\n".join(
                            scrub(m) for m in page_messages[-20:]
                        )
                    raise HarnessError(
                        "browser player %r did not reach ready state within "
                        "%ss (need player + server.loaded and no "
                        "terrain_loading/pending_chunks)%s"
                        % (args.name, args.join_timeout, hint)
                    )

                packets = None
                timelapse_started = False
                try:
                    # Current camera position from the mod (preferred),
                    # falling back to the browser status answer.
                    _code, mod_status = mod_request(
                        args.mod_base, args.mod_token, "GET", "/v1/status"
                    )
                    position = position_from(mod_status, args.name)
                    if position is None:
                        position = position_from(status, args.name)
                    if position is None:
                        raise HarnessError(
                            "could not determine current position of %r "
                            "from mod status or browser status" % args.name
                        )
                    yaw, pitch = rotation_from(mod_status, args.name)
                    points = [
                        [position[0], position[1], position[2], yaw, pitch],
                        [position[0] + 6, position[1] + 2, position[2] + 4, yaw, pitch],
                    ]
                    code, body = mod_request(
                        args.mod_base,
                        args.mod_token,
                        "POST",
                        "/v1/timelapse/start",
                        {
                            "player": args.name,
                            "tick_rate": 40,
                            "duration_ms": 3000,
                            "points": points,
                        },
                    )
                    if code != 200:
                        raise HarnessError(
                            "POST /v1/timelapse/start returned HTTP %s: %s"
                            % (code, scrub(str(body)[:500]))
                        )
                    if not (isinstance(body, dict) and body.get("recording_note")):
                        raise HarnessError(
                            "POST /v1/timelapse/start response has no "
                            "recording_note: %s" % scrub(str(body)[:500])
                        )
                    timelapse_started = True

                    start_answer = control_client.control(
                        "studio record start livecamweb", timeout=30
                    )
                    if answer_is_error(start_answer):
                        raise HarnessError(
                            "studio record start failed: %s"
                            % scrub(str(start_answer)[:500])
                        )

                    time.sleep(4)

                    # The 3000 ms path should have finished by now. Prove
                    # the browser-connected player's body actually followed
                    # the server-side path (not just an independent bot) by
                    # checking its mod-reported position against the end
                    # point before stopping the recording.
                    expected_position = [float(points[-1][0]), float(points[-1][1]), float(points[-1][2])]
                    end_code, end_status = mod_request(
                        args.mod_base, args.mod_token, "GET", "/v1/status"
                    )
                    if end_code != 200:
                        raise HarnessError(
                            "GET /v1/status after timelapse returned HTTP %s "
                            "(expected position %r): %s"
                            % (end_code, expected_position, scrub(str(end_status)[:500]))
                        )
                    actual_position = position_from(end_status, args.name)
                    if actual_position is None:
                        raise HarnessError(
                            "could not determine position of %r from mod "
                            "status after timelapse (actual=None, expected %r)"
                            % (args.name, expected_position)
                        )
                    distance = (
                        (actual_position[0] - expected_position[0]) ** 2
                        + (actual_position[1] - expected_position[1]) ** 2
                        + (actual_position[2] - expected_position[2]) ** 2
                    ) ** 0.5
                    if distance > 0.25:
                        raise HarnessError(
                            "browser player %r position %r is not within "
                            "0.25 blocks of expected timelapse end point %r "
                            "(actual %r, expected %r, distance %.3f)"
                            % (
                                args.name,
                                actual_position,
                                expected_position,
                                actual_position,
                                expected_position,
                                distance,
                            )
                        )

                    record_status = control_client.control(
                        "studio record status", timeout=30
                    )
                    packets = extract_packet_count(record_status)
                    if recording_is_active(record_status) is not True or not packets:
                        raise HarnessError(
                            "studio recording is not active with packets "
                            "(active=%r, packet_count=%r): %s"
                            % (
                                recording_is_active(record_status),
                                packets,
                                scrub(str(record_status)[:500]),
                            )
                        )

                    stop_answer = control_client.control(
                        "studio record stop", timeout=60
                    )
                    if answer_is_error(stop_answer):
                        raise HarnessError(
                            "studio record stop failed: %s"
                            % scrub(str(stop_answer)[:500])
                        )
                    recording_path = extract_recording_path(stop_answer)
                    if not recording_path:
                        raise HarnessError(
                            "studio record stop returned no .mcpr path: %s"
                            % scrub(str(stop_answer)[:500])
                        )
                finally:
                    if timelapse_started:
                        try:
                            code, _body = mod_request(
                                args.mod_base,
                                args.mod_token,
                                "POST",
                                "/v1/timelapse/stop",
                                {"player": args.name},
                            )
                            if code != 200:
                                print(
                                    "warning: POST /v1/timelapse/stop returned HTTP %s" % code,
                                    file=sys.stderr,
                                )
                        except Exception as error:
                            print(
                                "warning: POST /v1/timelapse/stop failed: %s" % scrub(error),
                                file=sys.stderr,
                            )

                # Returned paths may carry a leading slash; relative paths
                # are game-home-relative, i.e. under home/horizon/ in OPFS.
                opfs_path = normalize_opfs_recording_path(recording_path)
                data = read_opfs_file(page, opfs_path)
                out_path.write_bytes(data)
                validate_mcpr(data)

                page.screenshot(path=str(screenshot_path))
                result = {"path": str(out_path), "bytes": len(data)}
                if packets is not None:
                    result["packets"] = packets
                result["screenshot"] = str(screenshot_path)
            except BaseException:
                # Best-effort screenshot for debugging failed runs.
                try:
                    page.screenshot(path=str(screenshot_path))
                except Exception:
                    pass
                raise
    finally:
        if control_client is not None:
            control_client.close()
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        if relay is not None:
            relay.terminate()
        if serve is not None:
            serve.terminate()
    return result


def main(argv=None):
    args = build_parser().parse_args(argv)
    remember_secret(args.mod_token)
    try:
        result = run(args)
    except HarnessError as error:
        print("error: %s" % scrub(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("error: interrupted", file=sys.stderr)
        return 1
    except Exception as error:  # never leak secrets via tracebacks/urls
        print("error: %s: %s" % (type(error).__name__, scrub(error)), file=sys.stderr)
        return 1
    if result is None:
        print("error: harness finished without a result", file=sys.stderr)
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
