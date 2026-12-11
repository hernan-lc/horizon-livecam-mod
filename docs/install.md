# Install LiveCam on a dedicated server

Use a disposable Horizon 26.3 server/world first. You need the Horizon
launcher and server tools, an installed launcher base, and the prebuilt
dedicated-server SDK matching the Horizon revision pinned in
[`horizon-mod.toml`](../horizon-mod.toml). The launcher builds the native
mod, not the game. The generated Studio assets are already checked in;
Bun and Vite are needed only to rebuild those assets or run the tooling.

## 1. Build and point the server at the result

Run this from the mod checkout. Replace the paths with absolute paths;
the export directory must not already exist. Set `HORIZON_TAG` to the
installed Horizon release/nightly tag that matches the mod's pinned build.

```bash
SERVER=/absolute/path/to/test-server
EXPORT=/absolute/path/to/new-livecam-export
HORIZON_TAG=your-installed-compatible-tag

horizon-launcher native-build . --server-output "$EXPORT" \
  --version "$HORIZON_TAG" --trust-native-code
horizon-server --dir "$SERVER" config set "engine.path=$EXPORT/horizon-engine"
horizon-server --dir "$SERVER" config set properties.pause-when-empty-seconds=0
horizon-server --dir "$SERVER" run
```

On Windows, use the exported `horizon-engine.exe` path. If you manage the
server through the supervisor, restart it instead of starting a second
copy. Native mods run with the server's privileges; use
`--trust-native-code` only for code you trust.

If the launcher can't find the pinned SDK, confirm both the installed
build and the manifest revision. A source checkout or an older working
single-player client doesn't supply the prebuilt dedicated-server SDK.
Do not remove the pin or assume the latest nightly is compatible. See
[Horizon’s server export guide](https://github.com/horizon-rust/horizon/blob/11cd4438f756aa5ed1fb90802dfde0cf7a9e38be/docs/modding/src/how-to/native-mods/12-standalone-server-export.md).

## 2. Configure the camera and token

On first start, LiveCam registers
`SERVER/config/livecam-server.toml`. If
`SERVER/world/serverconfig/livecam-server.toml` exists, that file wins.

```toml
bind = "127.0.0.1:8765"
token = "change-me"
camera_player = "CameraBot"
cors_origin = ""
path_teleport_interval_ticks = 1
allow_world_commands = false
allow_camera_player_commands = false
```

Replace `change-me` with a random secret of at least 16 characters
(for example, generate one with `openssl rand -hex 24`). Set
`camera_player` to the account you will actually connect, then restart.
The listener stays off until the token is valid. The pause setting in
step 1 keeps commands running after the camera disconnects, so you can
stop a timelapse and reset the tick rate.

## 3. Check the connection

Open [http://127.0.0.1:8765/](http://127.0.0.1:8765/) on the server
machine. Enter the token under **Connection**, then choose **Connect /
refresh**. Expect **Server online** and the spectator account in the
scene library after it joins. You can also run a read-only CLI check from
the checkout after `bun install --frozen-lockfile`:

```bash
# Set LIVECAM_TOKEN in your local environment first; don't commit it.
bun run tools/livecam_ctl.ts status
```

If the page doesn't load, check that the native mod is running, the
correct TOML was read, and the token isn't still the placeholder.
A `401` means the listener is running but the request wasn't authenticated.
See the [Studio guide](studio.md) for common setup and playback problems.

## Local-only access

Keep the listener on `127.0.0.1`: it is plain HTTP, and the bearer
token grants control of the camera, players, and tick rate. Don't
expose it to the internet. Leave `cors_origin` empty for Studio;
a separately hosted control page would need an exact origin match
(scheme, host, and port). The page itself never contains the token or
writes it to browser storage. Rotate the token if it's exposed.
