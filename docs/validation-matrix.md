# Validation matrix — multi-biome cinematic plan

**Status: PLAN — NOT YET EXECUTED.** Every row below starts as `NOT RUN`.
Do not report a row as passed until it has been executed with the
prerequisites and artifacts described here. Prior project evidence is
narrower than this matrix: a single village timelapse was validated
end-to-end in earlier work, and `tools/validate_browser_recording.py` can
smoke-test a short `.mcpr` recording. Neither counts as a pass for any row
below; they only show the harness pattern works.

Execute rows with [`cinematic-production.md`](cinematic-production.md)
(placement, moves, reset discipline, artifacts) and
[`control-api.md`](control-api.md) (exact endpoint shapes). This file adds
no endpoints or flags; client/relay steps are the external Horizon Web
setup, and shader/GPU behavior belongs to that client, not this mod.

## Global prerequisites (every row)

- Dedicated test world; `pause-when-empty-seconds=0` set (see
  [`cinematic-production.md`](cinematic-production.md#1-prepare-the-server-world-and-config)).
- `livecam-server.toml` token ≥16 chars, listener on loopback,
  `camera_player` account known; browser/client joined **as that account**
  and visible in `GET /v1/players` unless a row says otherwise.
- Scouted coordinates per scene (body `x,y,z,yaw,pitch`, view-center /
  chunk-area targets). Coordinates in rows are placeholders.
- Reset after every take: stop capture → `POST /v1/timelapse/stop` →
  clear chunk areas if set → verify `current_tick_rate: 20` and
  `active_path: null` in `/v1/status`.
- Artifacts per row: scene card, status JSON before/after (no token),
  capture file (`.mcpr`/video) + size, screenshot of settled frame,
  server log tail, verdict + failure signature if any.

## Matrix

| ID | Scene | Purpose | Setup | Action | Expected evidence | Failure signature | Likely fix / component | Status |
|---|---|---|---|---|---|---|---|---|
| VM-00 | Control-plane health | Prove listener, auth, ticking server before any shoot | Server running, token set, pause=0 | `GET /v1/status` twice a few seconds apart | `ok`, `server_active`, tick advances, listener enabled, rate 20 | Tick frozen / timeouts; 401; listener disabled | Config/server (`livecam-server.toml`, pause setting) | NOT RUN |
| VM-01 | Body join + spectator | Prove real-body requirement and spectator set | Browser joined as `camera_player` | Check `/v1/players`; open timelapse (fixed form) at scouted vantage | Body listed, spectator after timelapse-start, body at requested coords | `404` player not found; body missing from players | Connection/client join; name/config mismatch | NOT RUN |
| VM-10 | Village/plains, day, orbit | Establishing coverage: structures + scale, orbiting move | Village scouted; villagers/golem present; chunk area on village | Timelapse-start with sampled orbit path, moderate tick rate; `.mcpr` capture | Smooth orbit in replay/capture; village populated throughout; end coords = last point | Villagers/golem absent (body too far / area not ticking); orbit clips roofs | Placement/staging (`cinematic-production.md` §3); path points (operator) | NOT RUN |
| VM-11 | Forest, passive herd, lateral path | Animal visibility under canopy; tracking while moving | Clearing herd scouted; body near herd path | Lateral path keeping body within herd neighborhood; `.mcpr` | Herd stays tracked/visible for whole move; no terrain pop-in mid-take | Animals vanish mid-path (body left neighborhood); trunks block subject | Body placement / chunk-area (operator); staging | NOT RUN |
| VM-12 | Desert, day, long lateral | Flat-biome framing at distance; yaw landmarks | Landmark-relative coords scouted (few natural refs) | Long lateral path at modest tick rate; OBS or `.mcpr` | Subject trackable across frame; yaw holds landmark | Subject lost (no landmarks); harsh exposure washes detail | Scout markers/coords (operator); client exposure (external) | NOT RUN |
| VM-13 | Snow/ice, fixed timelapse | Low-contrast subject readability; world speedup on static camera | Contrast backdrop (trees/structures) behind subject | Fixed timelapse (no `points`), elevated tick rate | Subject readable against backdrop; world visibly accelerated; rate resets to 20 after | White-on-white subject invisible; rate left elevated after stop | Staging/backdrop choice (operator); reset discipline (operator/mod stop) | NOT RUN |
| VM-14 | Ocean/river edge, tracking path | Water-edge framing; body must stay near action | Bank/shore vantage scouted; subject on/near waterline | Path parallel to shoreline, body close to subject | Subject tracked across move; water/terrain streaming keeps up | Terrain renders but subject entities missing (body too far) | Placement (§3 rule) — operator, expected limitation | NOT RUN |
| VM-15 | Swamp (optional if VM-14 covered) | Fog/trees visibility floor | Closest workable vantage scouted | Short fixed or slow path take | Subject readable at closest vantage; limits documented | Even close framing unreadable (fog/dark) | Staging/light (operator/world); not a mod rendering limit | NOT RUN |
| VM-16 | Mountain / cave edge reveal | Vertical move; dark-to-lit transition | Cliff/cave-mouth light scouted for shoot time | Path rising/tilting from cave edge toward lit face (`pitch` change) | Reveal readable; no black stretch where light was scouted | Extended black frames (interior too dark) | Scouted light choice (operator/world); client lighting (external) | NOT RUN |
| VM-20 | Village at night (repeat of VM-10 framing) | Night variant gaps: light sources or black | Same vantage as VM-10; night lighting staged via operator tools | Fixed or slow-path timelapse at night | Lit windows/lamps read; subjects silhouetted where intended | Near-black frame despite correct camera | World lighting/staging (operator); client brightness (external) | NOT RUN |
| VM-21 | Weather variant (rain/fog if available) | Visibility/fog limits under weather | Weather set with normal operator tools (outside mod) | Repeat a day scene framing under weather | Limits measured at scouted vantage; take usable or honestly ruled out | Sightlines collapse; chunk pop-in dominates | Operator judgment / closer staging; weather is world/server, not mod | NOT RUN |
| VM-30 | Teleport cuts A→B→A | Cut reliability; fresh entity set per cut | Two scouted vantages with different subjects | Teleport body A→B→A (at tick 20), warm-up check each cut | Each cut lands exact coords/yaw; subject present after warm-up at both | Wrong yaw/coords; subject missing at B until body proximity understood | Mod teleport (if coords wrong in status) vs placement (if terrain-only) | NOT RUN |
| VM-31 | Path with yaw wrap | Shortest-angle yaw in a real move | Vantage where heading crosses ±180° | Path whose yaw goes e.g. 170° → −170° | Camera turns the short way across 180°, no 340° sweep | Long-way sweep through 0° | Mod path interpolation (`src/state.rs`) — file against mod with status/video evidence | NOT RUN |
| VM-32 | Orbit at elevated tick rate | Orbit timing math under speedup (desync probe) | VM-10 orbit points; compute wall-clock at chosen rate first | Timelapse-start `--points` orbit at e.g. 200 tps | Wall-clock ≈ nominal ticks ÷ rate; orbit completes as computed; recording handles cover ends | Orbit "too fast for the recording" (handles trimmed) or steps | Operator math (§5 of production guide); interval config if steppy | NOT RUN |
| VM-33 | Path duration vs tick-rate table | Pin the duration conversion empirically | Straight two-point path, clear corridor | Same `duration_ms` at rates 20 and 200; time both | ~10× wall-clock ratio; status `duration_ticks` identical; final point exact both runs | Ratio ≠ rate ratio; final point off | Mod tick-rate/path (`host_ops.rs`/`state.rs`) if status disagrees; else operator expectation | NOT RUN |
| VM-40 | Passive animals moving, timelapse | World speedup reads on motion; herd tracking over time | Herd in ticking chunk area; body near herd centroid | Fixed timelapse, elevated rate, 2–5 min nominal | Herd motion visibly accelerated; animals remain tracked whole take | Animals freeze (area loaded-not-ticking / body left) or wander out of frame | Chunk-area `ticking: true` + placement (operator) | NOT RUN |
| VM-41 | Hostile mobs, contained | Hostile set piece without framing loss or body interference | Pen/staging built off-camera; scout pass confirms behavior around spectator body | Fixed/path timelapse of contained set piece | Hostiles stay in staging, animate under speedup, body unmolested | Mobs despawn/wander off; body targeted/disrupted in your build | World staging (operator); record exact behavior — no mod promise exists | NOT RUN |
| VM-42 | Villagers + golem close work | NPC wander + golem presence at street level | Village populated; wander loop scouted | Body-near street-level path following the loop's width | Villagers/golem visible and tracked; golem present in frame portion | NPCs present in life feed but absent in take (tracking radius) | Placement/staging (operator) | NOT RUN |
| VM-50 | Real-time streaming (no record) | Live path: audience watches browser render body moves | GPU browser via external relay; observer viewpoint | Teleport + short path at tick 20 while watching live tab | Live view follows body within normal streaming latency; no capture file needed | Frozen/black tab while status advances | Browser/relay/GPU (external) — mod status proves server side | NOT RUN |
| VM-51 | Timelapse `.mcpr` + replay | Packet capture integrity and replayability | As VM-40 or VM-10; client `studio record` available | Full canonical sequence (production guide §6); then replay `.mcpr` in client | `.mcpr` is valid zip (`metaData.json`, non-empty `recording.tmcpr`); replay shows the take; packet count >0 during | Empty/invalid `.mcpr`; replay diverges from live view | Client recording (external); mod timelapse if status/positions diverge — harness isolates this | NOT RUN |
| VM-52 | OBS / MediaRecorder direct capture | Finished-video path without packet replay | OBS (or page `MediaRecorder`) pointed at browser tab | Capture around a timelapse take (start before, stop after) | Video file contains full move incl. handles; duration matches wall-clock | Cropped/tab-obscured frames; FPS-bound capture | Capture setup (external/operator) | NOT RUN |
| VM-53 | Shader on/off pair | Isolate shader-pack faults from mod/camera faults | One scouted framing, readable shader-off | Identical take twice: shaders off, then on (client toggle) | Shader-off take correct; shader-on take judged on its own merits | Black/garbled **only** with shaders on | Horizon Web client/fork — not this mod; attach pair as evidence | NOT RUN |
| VM-54 | View-center ≠ entity tracking probe | Confirm documented limitation before relying on view-center | Subject beyond body neighborhood; view-center aimed at subject | Set view-center only (body far), screenshot; then teleport body near, screenshot | Terrain streams to subject in shot 1; entities appear only in shot 2 | Entities visible at distance contrary to docs (update docs) or terrain also missing | Docs/behavior — update `cinematic-production.md` §3 if reality differs | NOT RUN |
| VM-55 | Abort + reset safety | Prove stop/reset after client death and owner rules | Running timelapse at elevated rate | Kill/disconnect client; stop via API with omitted player; then (fresh take) mismatched-player stop expects `409`, correct stop after | Rate returns to 20 without client; `409` resets nothing; correct stop resets; status clean | Rate stuck elevated; `409` partially resets; stop impossible (paused server) | Mod owner/stop logic (`host_ops.rs`) / pause setting (server) | NOT RUN |
| VM-56 | Three-scene mini-production | End-to-end sequence discipline across biomes | Three scouted scenes (e.g. VM-10 → VM-11 → VM-20 framings) | Shoot all three back-to-back with full resets between | Three captures/artifacts; no leaked chunk areas, view center, or tick rate between scenes | Scene N inherits scene N−1 timing/areas; warm-up skipped under time pressure | Operator sequence (production guide §8); mod only if status shows leak | NOT RUN |

## Execution log

Fill one entry per executed row. A row is `PASS` only with artifacts kept;
`FAIL` requires the failure signature observed. Keep tokens, credentials,
and private addresses out of the log.

| ID | Date | Operator/build (server + client) | Result (PASS/FAIL/BLOCKED) | Artifact folder | Notes / failure signature |
|---|---|---|---|---|---|
| VM-00 | — | — | NOT RUN | — | — |
| VM-01 | — | — | NOT RUN | — | — |
| VM-10 | — | — | NOT RUN | — | — |
| VM-11 | — | — | NOT RUN | — | — |
| VM-12 | — | — | NOT RUN | — | — |
| VM-13 | — | — | NOT RUN | — | — |
| VM-14 | — | — | NOT RUN | — | — |
| VM-15 | — | — | NOT RUN | — | — |
| VM-16 | — | — | NOT RUN | — | — |
| VM-20 | — | — | NOT RUN | — | — |
| VM-21 | — | — | NOT RUN | — | — |
| VM-30 | — | — | NOT RUN | — | — |
| VM-31 | — | — | NOT RUN | — | — |
| VM-32 | — | — | NOT RUN | — | — |
| VM-33 | — | — | NOT RUN | — | — |
| VM-40 | — | — | NOT RUN | — | — |
| VM-41 | — | — | NOT RUN | — | — |
| VM-42 | — | — | NOT RUN | — | — |
| VM-50 | — | — | NOT RUN | — | — |
| VM-51 | — | — | NOT RUN | — | — |
| VM-52 | — | — | NOT RUN | — | — |
| VM-53 | — | — | NOT RUN | — | — |
| VM-54 | — | — | NOT RUN | — | — |
| VM-55 | — | — | NOT RUN | — | — |
| VM-56 | — | — | NOT RUN | — | — |

## Notes

- **Shader evidence (VM-53)** is the only sanctioned way to attribute a
  visual fault to shaders in this plan: same framing, shaders off correct,
  shaders on broken. A shader-pack fix landed separately in the Horizon
  Web fork in earlier project work; that fix is not part of this repo and
  proves nothing about your current client build — re-run VM-53 against it.
- **VM-54 exists to keep the docs honest.** If behavior differs from the
  documented "entity tracking follows the body" rule, update
  [`cinematic-production.md`](cinematic-production.md) and the README
  limitations in the same change as the test result.
- **Performance rows are observational.** VM-50/VM-52 record what the
  operator's GPU/browser delivered; this matrix publishes no FPS targets
  or benchmark numbers for any machine.
