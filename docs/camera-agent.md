# Scoped camera control

Use the browser first for piloting, taking shots and recording. The optional
local interface is the fallback for scripts and coding agents that need to
control **only the configured spectator camera**. It uses the existing HTTP
listener, not a second service, RCON, shell access, or an arbitrary command API.

## Enable on the server machine

1. Keep the existing LiveCam listener on a numeric loopback address such as
   `127.0.0.1:8765` or `[::1]:8765`.
2. Generate a **new** secret with `openssl rand -hex 32` and put it in
   `camera_agent_token` in [the LiveCam config file](control-api.md#configuration-file-location).
   Keep it distinct from `token`; never give an agent the owner's token.
3. Set `camera_player` to your dedicated spectator account. Join with that
   account in spectator mode before issuing requests. Reload the mod config
   or restart. Blank the agent token again to revoke scoped access.

Scoped access is disabled by default. The secret must be 32–128 ASCII
letters/digits/hyphens/underscores. Both addresses on each accepted TCP
connection must be loopback; the server refuses forwarding headers with an
agent token. Do not expose the listener through a proxy, port forward, or
tunnel; a process accepting traffic on your behalf could obscure the actual
origin. The canonical web panel can use the existing owner token and does
not require enabling a scoped token. The route never grants CORS authority.

## CLI

Set `LIVECAM_CAMERA_AGENT_TOKEN` in the local process environment (for
example, from a private secret store). The CLI never falls back to
`LIVECAM_TOKEN`, takes no token on its command line, accepts only literal
loopback URLs, and will not follow redirects.

```bash
bun run tools/livecam_agent.ts pose
bun run tools/livecam_agent.ts set --x 312.1 --y 125.65 --z 602.2 --yaw 64 --pitch 14
bun run tools/livecam_agent.ts nudge --dx 0.4 --dy 0.2 --dyaw 5
bun run tools/livecam_agent.ts aim --x 309.5 --y 126 --z 603.8
```

Each result is a single JSON object on stdout. Exit codes: `0` success,
`1` server/transport failure and `2` invalid invocation. Set
`LIVECAM_BASE_URL` or pass `--base-url http://127.0.0.1:8765` if needed.
For a negative number following an option, either `--dz -1` or `--dz=-1` works.

## HTTP contract

Send `Authorization: Bearer …` on every request:

| Request | Body / result |
| --- | --- |
| `GET /v1/agent/camera/pose` | No body. Returns the configured spectator's current pose only. |
| `POST /v1/agent/camera/pose` | `{"op":"set","x":312.1,"y":125.65,"z":602.2,"yaw":64,"pitch":14}`. Omit yaw or pitch to keep that angle. |
| Same POST | `{"op":"nudge","dx":0.4,"dy":0.2,"dyaw":5}`. Deltas are world-space, relative to the current server-thread pose. The movement vector is at most eight blocks; angles wrap/clamp. |
| Same POST | `{"op":"aim","target":[309.5,126,603.8]}`. Turns toward a point from the camera eye without moving the body. |

POST uses `Content-Type: application/json`. Requests reject unknown fields,
including a player override. The pose JSON shape is:

```json
{
  "ok": true,
  "player": "CameraBot",
  "tick": 120,
  "pose": {"x":312.1,"y":125.65,"z":602.2,"yaw":64,"pitch":14},
  "eye_position":[312.1,127.27,602.2],
  "spectator":true,
  "blocked":null
}
```

`eye_position` may be `null` if unavailable, and `blocked` can be `"path"` or
`"timelapse"`. Movement returns `409 camera_busy` rather than interrupting
an active path/timelapse for this camera. An absent camera returns
`404 camera_offline`; a connected non-spectator returns
`409 camera_not_spectator`. Movements are one-shot: the caller should use
one request in flight and stay below the server tick rate. Multiple moves on
one tick return `409 camera_rate_limited`; expired moves queued through a
stall return `409 camera_input_expired`. A successful authorization is also
re-checked against the config revision when the request reaches the server
thread. Do not blindly retry ambiguous network failures, especially nudges.

The agent credential cannot list other players, choose which entity moves,
play/stop camera paths, control a timelapse, set tick rate, place blocks,
edit the world, or run commands. Reuse the owner-only API for operator work.
