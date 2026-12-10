# Optional Minecraft operator controls

The owner can set up a shot without leaving Studio. Open **Minecraft
controls**, choose a preset, then select **Apply preset**. These are
limited Minecraft actions, not a general remote console.

| Permission | Default | What it allows |
|---|---|---|
| Viewer controls | Available in Studio | Save, show/hide, open, reload, or take the external viewer full screen. Does not control the game server. |
| Camera agent token | Off | Read, move or aim the one configured spectator. No world presets or other player access. |
| `allow_world_commands` | Off | Dawn, day, sunset, night; clear, rain, thunder; pause or resume the daylight cycle. Commands affect the world and other connected players. |
| `allow_camera_player_commands` | Off | Switch only the configured camera account to spectator, when it is not running a path or timelapse. This cannot grant creative mode or affect another player. |

The last two require the **owner token** and a direct numeric loopback
connection. They can be enabled independently in
[`livecam-server.toml`](install.md#2-configure-the-camera-and-token).
Enabling one doesn't give the camera agent token more access.

```toml
allow_world_commands = true
allow_camera_player_commands = true
```

Use a disposable world for demo footage. Change either flag back to
`false` and reload the mod config to revoke it; queued requests with
the old configuration are rejected. The Studio dialog queries what is
actually enabled. It does not have a switch that can grant permissions.

## API and future tool wrappers

An owner can request the current grants with
`GET /v1/operator/minecraft`, or use a named preset such as
`POST /v1/operator/minecraft` with `{"action":"sunset"}`. Use the UI in
demos. This endpoint is a fallback for equivalent approved local tools;
it doesn't accept arbitrary Minecraft commands, shell code, RCON commands,
target selectors or a player name. It has no CORS access and must not be
forwarded through a proxy.

For agent camera movement, use the separate [camera API and CLI](camera-agent.md).
A future IPC or MCP wrapper should expose named actions, keep the grants
separate, and require approval before changing world state.
