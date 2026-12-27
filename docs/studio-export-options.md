# Flat video export options (design)

For the implemented spherical workflow, see [360° video](video-360.md).
The local helper supports native panoramas from a player, paused replay
or camera path. The options below concern ordinary flat video.

Recording a sequence through Studio saves the video the preview actually
displayed. It is fast to watch back and does not require server-side
rendering, but it cannot recover frames skipped by the live viewer, change
the camera after recording, or guarantee an exact resolution and frame
cadence. Studio records silently by default; enabling tab audio capture
includes the sound the browser shares for that tab. The browser chooses
the supported file format (normally WebM on desktop Chrome).

Two possible export paths solve different problems:

| Path | Input | What it improves | What it cannot do |
| --- | --- | --- | --- |
| Convert the captured video locally | Saved Studio take | H.264 video in MP4, with AAC only if the input has audio; easy playback/share; trim an existing take | Recover missing frames, change viewpoint, or add missing game audio |
| Render from the Horizon replay | Compatible game packet replay, matching scene timings, and captured or separately prepared audio if applicable | Explicit resolution and frame cadence; can render more slowly than real time instead of dropping frames | Reconstruct world data the client did not capture, import a browser video as a replay, or run without the native runtime |

The existing [native cinematic harness](cinematic-harness.md) uses a
compatible Horizon client and FFmpeg, plus a recorded `.mcpr` and its
timing manifest. A Studio camera project describes where to move the
camera; it does not contain chunks, actors, game events, or a replay.
Wrapping the current harness without first recording and indexing that
replay would leave the upload/download/terminal steps unresolved.

If Studio needs higher-quality export, prefer an optional local worker on
the render machine. Studio would configure a small set of output
presets, queue a job for a replay linked to the current project, show
progress, allow cancel/retry, and serve the final file back to Studio.
The app should only send typed job requests for owned artifacts, never
shell commands or arbitrary file paths. Keep browser capture and local
take playback useful when the worker is not installed.

First verify one real two-shot replay from Studio capture through render:
same selected order and cuts, expected duration and frame count, no
black first frame after a cut, no credential in output metadata, and no
manual intermediate transfers. A browser conversion could be considered
separately if the only requirement is MP4 compatibility, after checking
encoder availability and resource use on the intended devices.
