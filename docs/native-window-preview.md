# Preview a native Horizon window

This optional Linux tool feeds one native Horizon game window into Studio
without repeatedly taking screenshots through the client control API. It uses
FFmpeg's window-only X11 capture, a loopback-only WebSocket, and a browser
canvas. When decoding falls behind, it favors the newest frame.

You need an isolated local X11/Xwayland display containing the Horizon game,
and the ID of the actual game window. Do not select your desktop or use this
on a display with sensitive windows. The usual Horizon Web viewer does not
need this helper. This tool sends video only; it does not log you in, start
a world, move the camera, or replace the LiveCam mod or Horizon Web relay.

```bash
bun run tools/native_window_preview.ts \
  --display :2 --window-id 0x400002 \
  --studio-origin http://127.0.0.1:8765 --fps 30
```

Replace the example display number and window ID. Copy the URL printed by the
tool into **Connect viewer** in Studio. Keep the URL private; Studio does not
save it across reloads or include it in a Project JSON. Close the tool with Ctrl+C when done. Its URL
changes when restarted; the default Studio origin matches the mod's default
loopback address, and a different local origin must be specified exactly.

The capture rate is a target, not the game's FPS or a guarantee of smooth
motion. The native client must render new frames, and the game control server
sets how often camera poses actually change. For examples and troubleshooting,
see [the Studio guide](studio.md#diagnose-choppy-motion).
