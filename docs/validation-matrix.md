# Validation matrix — multi-biome cinematic plan

**Status: PLAN WITH PARTIAL FIRST-PROBE EXECUTION.** A first real probe
ran on 2026-12-09 (see [First probe findings](#first-probe-findings)).
Strictly, only VM-00 and VM-54 are proven exactly as written (`PASS`).
VM-01, VM-42, VM-50, VM-51, and VM-56 have partial evidence (`PARTIAL`).
Every other row remains `NOT RUN`. Do not report a row as passed until it
has been executed exactly as written with the prerequisites and evidence
described here. Prior project evidence is narrower than this matrix: a
single village timelapse was validated end-to-end in earlier work, and
`tools/validate_browser_recording.ts` can smoke-test a short `.mcpr`
recording. Neither counts as a pass for any row below; they only show the
harness pattern works.

Status meanings used in this file:

- `PASS` — the row was executed exactly as written and the required
  evidence was observed; factual details are summarized in the
  [execution log](#execution-log) (binary screenshots/`.mcpr` files are
  not committed to this repo).
- `PARTIAL` — relevant probe evidence exists, but at least one exact
  action or evidence requirement of the row was not met (for example a
  short two-point harness path instead of a production orbit/lateral
  move, structural `.mcpr` validation without replay, or observation
  under SwiftShader software rendering instead of a real GPU).
  `PARTIAL` is **not** a pass and must not be reported as one.
- `NOT RUN` — no exact execution evidence for the row yet, even if the
  harness touched a related scene superficially.

Execute rows with [`cinematic-production.md`](cinematic-production.md)
(placement, moves, reset discipline, artifacts) and
[`control-api.md`](control-api.md) (exact endpoint shapes). This file adds
no endpoints or flags; client/relay steps are the external Horizon Web
setup, and shader/GPU behavior belongs to that client, not this mod.

## Harness execution

`tools/cinematic_probe.ts` covers an initial seed-1234 subset
(`tools/cinematic_scenes_seed1234.json`: village/plains timelapse probe
plus short-path scenes for forest/river, ice spikes, cherry meadow,
mountain, and desert), staging entities through the server admin API and
checking the browser client's tracked `mobs`. Its `summary.json` is
evidence for the rows it touches only — results must still be copied into
rows below; do not mark rows PASS before running.

**Required invocation pattern — headed Chromium under Xvfb:**

```bash
export LIVECAM_TOKEN=...  # mod token; never print or commit it
xvfb-run -a bun run tools/cinematic_probe.ts \
    --server HOST:PORT \
    --server-api SERVER_DIR/.horizon/api.json \
    --web-root /path/to/horizon-web \
    --resources /path/to/resources \
    --out-dir /tmp/cinematic-probe
```

`xvfb-run -a` provides `DISPLAY`, and the harness launches headed
Chromium when `DISPLAY` is set (`headless` is `!process.env.DISPLAY` in
`tools/cinematic_probe.ts`). Run `bun install` once first; for the browser
executable use `bunx playwright install chromium`, or pass `--chrome-path` /
set `CHROME_PATH` to a system Chrome/Chromium. The harness serves
`web/dist` and its resources with its own TypeScript static server — it
never invokes Horizon Web's `web/serve.py`. **Headless Playwright is not valid for
Horizon Web WebGPU validation:** runs without a display (for example
plain headless Chromium) prove at most plumbing, never rendering,
shader, or visual-quality behavior, and must not be used as evidence for
visual/GPU rows. Even the correct headed-under-Xvfb invocation ran on
SwiftShader software rendering in the first probe (about 5 FPS), so it
is likewise **not** a real-GPU benchmark. Ephemeral harness output
(screenshots, `.mcpr`, `summary.json` under `--out-dir`) is not committed
to this repo; summarize the factual results in the execution log below.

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
| VM-00 | Control-plane health | Prove listener, auth, ticking server before any shoot | Server running, token set, pause=0 | `GET /v1/status` twice a few seconds apart | `ok`, `server_active`, tick advances, listener enabled, rate 20 | Tick frozen / timeouts; 401; listener disabled | Config/server (`livecam-server.toml`, pause setting) | PASS |
| VM-01 | Body join + spectator | Prove real-body requirement and spectator set | Browser joined as `camera_player` | Check `/v1/players`; open timelapse (fixed form) at scouted vantage | Body listed, spectator after timelapse-start, body at requested coords | `404` player not found; body missing from players | Connection/client join; name/config mismatch | PARTIAL |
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
| VM-42 | Villagers + golem close work | NPC wander + golem presence at street level | Village populated; wander loop scouted | Body-near street-level path following the loop's width | Villagers/golem visible and tracked; golem present in frame portion | NPCs present in life feed but absent in take (tracking radius) | Placement/staging (operator) | PARTIAL |
| VM-50 | Real-time streaming (no record) | Live path: audience watches browser render body moves | GPU browser via external relay; observer viewpoint | Teleport + short path at tick 20 while watching live tab | Live view follows body within normal streaming latency; no capture file needed | Frozen/black tab while status advances | Browser/relay/GPU (external) — mod status proves server side | PARTIAL |
| VM-51 | Timelapse `.mcpr` + replay | Packet capture integrity and replayability | As VM-40 or VM-10; client `studio record` available | Full canonical sequence (production guide §6); then replay `.mcpr` in client | `.mcpr` is valid zip (`metaData.json`, non-empty `recording.tmcpr`); replay shows the take; packet count >0 during | Empty/invalid `.mcpr`; replay diverges from live view | Client recording (external); mod timelapse if status/positions diverge — harness isolates this | PARTIAL |
| VM-52 | OBS / MediaRecorder direct capture | Finished-video path without packet replay | OBS (or page `MediaRecorder`) pointed at browser tab | Capture around a timelapse take (start before, stop after) | Video file contains full move incl. handles; duration matches wall-clock | Cropped/tab-obscured frames; FPS-bound capture | Capture setup (external/operator) | NOT RUN |
| VM-53 | Shader on/off pair | Isolate shader-pack faults from mod/camera faults | One scouted framing, readable shader-off | Identical take twice: shaders off, then on (client toggle) | Shader-off take correct; shader-on take judged on its own merits | Black/garbled **only** with shaders on | Horizon Web client/fork — not this mod; attach pair as evidence | NOT RUN |
| VM-54 | View-center ≠ entity tracking probe | Confirm documented limitation before relying on view-center | Subject beyond body neighborhood; view-center aimed at subject | Set view-center only (body far), screenshot; then teleport body near, screenshot | Terrain streams to subject in shot 1; entities appear only in shot 2 | Entities visible at distance contrary to docs (update docs) or terrain also missing | Docs/behavior — update `cinematic-production.md` §3 if reality differs | PASS |
| VM-55 | Abort + reset safety | Prove stop/reset after client death and owner rules | Running timelapse at elevated rate | Kill/disconnect client; stop via API with omitted player; then (fresh take) mismatched-player stop expects `409`, correct stop after | Rate returns to 20 without client; `409` resets nothing; correct stop resets; status clean | Rate stuck elevated; `409` partially resets; stop impossible (paused server) | Mod owner/stop logic (`host_ops.rs`) / pause setting (server) | NOT RUN |
| VM-56 | Three-scene mini-production | End-to-end sequence discipline across biomes | Three scouted scenes (e.g. VM-10 → VM-11 → VM-20 framings) | Shoot all three back-to-back with full resets between | Three captures/artifacts; no leaked chunk areas, view center, or tick rate between scenes | Scene N inherits scene N−1 timing/areas; warm-up skipped under time pressure | Operator sequence (production guide §8); mod only if status shows leak | PARTIAL |

## First probe findings

First real probe: 2026-12-09 03:18–03:23 UTC, seed 1234, harness
`tools/cinematic_probe.ts` run under `xvfb-run -a` with headed Chromium.
The harness reported overall `PASS` (exit code 0, about 270.3 s total)
and all six harness scenes — `village_plains`, `forest_river`,
`ice_spikes`, `cherry_meadow`, `mountain`, `desert_longjump` — passed
their harness verdicts. Harness verdicts are **not** matrix rows: most
scenes used short two-point paths rather than the exact production
actions/captures below, so their rows stay `NOT RUN` or `PARTIAL`.

Confirmed capabilities (server/control-plane side):

- **VM-00 health (PASS):** the control plane answered `ok` with a
  ticking server (tick advances between status reads); end-of-run
  server metrics showed TPS ≈20.014, 1 player, 721 loaded chunks,
  104 entities.
- **Browser join and chunk readiness:** the browser joined as the camera
  body in 17.311 s. Per-scene chunk readiness typically took about
  31–32 s under SwiftShader. Browser FPS was around 5 in this
  software-rendered VM — not a real-GPU benchmark.
- **Camera paths:** the forest, ice, cherry, mountain, and desert short
  paths ended exactly at their final points (`distance_to_end` 0.0),
  with `active_path` null and tick rate 20 afterwards. The desert scene
  passed after a long-distance jump to about x≈4725, z≈−1435.
- **Village timelapse:** tick rate 80, duration 5000 ms; recording
  active with packet_count 1972; a structurally valid `.mcpr` of
  634435 bytes was recovered; 9 filtered/staged entities moved and all
  expected kinds were present before and after; tick rate reset to 20
  after stop.
- **Reset discipline (normal path):** final mod state was clean — tick
  rate 20, `active_path` null, no cleanup errors.

Confirmed limitation — **VM-54 (PASS):** with the body far from the
subject but view-center/chunks loaded (entities absent when the body is
far, present when it is near), `total_tracked` entities was 0 and all
expected kinds were missing; after moving the body near, all expected
kinds appeared. This confirms the documented rule that entity tracking
follows the body — view-center alone streams terrain, not entities.
No documentation correction to
[`cinematic-production.md`](cinematic-production.md) §3 is needed.

Weather-duration root cause: weather that was supposed to be cleared
recurred as rain/snow during the run. This was a harness/operator setup
error, not evidence of a weather bug: Horizon `/weather clear 1000`
interprets the duration as ticks, so 1000 ticks is only about 50 s.
Future probes must reset weather/time per shot or use a much longer
clear duration.

Production caveats from this run:

- **Software rendering only.** Headed-under-Xvfb still used SwiftShader
  (~5 FPS, ~31–32 s chunk readiness); nothing here is a GPU performance
  or visual-quality measurement. Headless Playwright is not valid for
  WebGPU validation at all (see [Harness execution](#harness-execution)).
- **Screenshots do not prove cinematic quality.** Human review found
  weather-obscured/dark frames and a `cherry_meadow` vantage that is
  occluded, inside terrain, or close-up ground, even though the
  automated image classifier marked the screenshots nonblack/ok.
- **`.mcpr` was validated structurally, not replayed** (VM-51 stays
  `PARTIAL`): validity proves packet capture integrity, not that replay
  matches the live view.
- **Cleanup kill misses:** some `No entity was found` kill-command
  results occurred in `forest_river` and `cherry_meadow` — probably
  because entities had moved, the center-Y/3D radius missed them, or
  chunks unloaded. Nonfatal; final state was clean.
- **Short two-point harness paths are not production moves.** Orbit,
  lateral tracking, reveal tilt, night, yaw-wrap, OBS, shader-pair, and
  abort/`409` rows were not executed exactly as written.

## Execution log

Fill one entry per executed row. A row is `PASS` only when executed
exactly as written; `PARTIAL` records relevant evidence that falls short
of the row's exact action/evidence requirements (see the status meanings
at the top); `FAIL` requires the failure signature observed. Binary
artifacts from the first probe (screenshots, `.mcpr`) are not committed
to this repo, so the Notes column below carries the factual summary that
stands as the retained evidence — do not rely on ephemeral probe output
folders alone. Keep tokens, credentials, and private addresses out of
the log.

| ID | Date | Operator/build (server + client) | Result (PASS/PARTIAL/FAIL/BLOCKED/NOT RUN) | Artifact folder | Notes / failure signature |
|---|---|---|---|---|---|
| VM-00 | 2026-12-09 | Seed 1234, `tools/cinematic_probe.ts`, headed Chromium under `xvfb-run -a` (SwiftShader) | PASS | — (not retained in repo; see Notes) | Health probe read `/v1/status` twice with advancing tick, `ok` and `server_active`; end-of-run metrics TPS ≈20.014, players 1, loaded chunks 721, entities 104; harness overall PASS exit 0; final tick rate 20 |
| VM-01 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a` (SwiftShader) | PARTIAL | — (not retained in repo; see Notes) | Real browser body joined (readiness 17.311 s), was teleported/pathed through all six scenes and a timelapse was exercised; end-of-run players 1. PARTIAL: a standalone fixed-form timelapse-start spectator check at a single scouted vantage was not isolated exactly as this row requires |
| VM-10 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Harness `village_plains` scene ran a two-point timelapse probe, not the sampled-orbit production action; exact row not executed |
| VM-11 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | `forest_river` ran a short two-point camera path only; lateral herd tracking for a whole production move not executed |
| VM-12 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | `desert_longjump` ran a short two-point path after a long-distance jump to about x≈4725, z≈−1435; long lateral landmark row not executed |
| VM-13 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | `ice_spikes` ran a short camera path only; no fixed elevated-rate timelapse executed for this row |
| VM-14 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | River-biome scene touched only; no shoreline-parallel tracking path executed |
| VM-15 | — | — | NOT RUN | — | — |
| VM-16 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | `mountain` ran a short two-point path only; no cave-edge pitch reveal executed |
| VM-20 | — | — | NOT RUN | — | — |
| VM-21 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Weather became rain/snow because `/weather clear 1000` lasts only about 50 s (ticks); no controlled weather-variant take executed |
| VM-30 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Teleports between harness scenes occurred, but the exact A→B→A cut sequence with per-cut warm-up/entity checks was not executed as this row |
| VM-31 | — | — | NOT RUN | — | — |
| VM-32 | — | — | NOT RUN | — | — |
| VM-33 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Paths ran at rate 20 and the village timelapse at rate 80, but not the same `duration_ms` at 20 vs 200 controlled comparison this row requires |
| VM-40 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Village timelapse at tick rate 80 / 5000 ms showed staged-entity movement; no 2–5 min nominal herd timelapse executed |
| VM-41 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Stray/husk were staged and tracked in ice/desert scenes; no contained hostile set piece executed |
| VM-42 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a` (SwiftShader) | PARTIAL | — (not retained in repo; see Notes) | Village timelapse (tick rate 80, 5000 ms): 9 filtered/staged entities moved, all expected kinds (villager, iron_golem, cow, sheep, pig, chicken) present before and after. PARTIAL: entities were admin-staged and the move was a two-point timelapse path, not a street-level path following a scouted wander loop |
| VM-50 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a` (SwiftShader, software rendering) | PARTIAL | — (not retained in repo; see Notes) | Live headed view followed teleports/short paths; forest/ice/cherry/mountain/desert paths ended exactly at the final point (`distance_to_end` 0.0, `active_path` null, rate 20). PARTIAL: SwiftShader at about 5 FPS in a VM is not a real-GPU live-streaming/latency judgement |
| VM-51 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a` (SwiftShader) | PARTIAL | — (`.mcpr` not committed; see Notes) | Recording active, packet_count 1972, valid `.mcpr` 634435 bytes (structurally validated zip: `metaData.json` plus non-empty `recording.tmcpr`); tick rate reset to 20 after stop. PARTIAL: the `.mcpr` was not replayed in the client, so replay matching the live view is unverified |
| VM-52 | — | — | NOT RUN | — | — |
| VM-53 | — | — | NOT RUN | — | — |
| VM-54 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a`, first scene (`village_plains`) | PASS | — (not retained in repo; see Notes) | Body far with view-center/chunks loaded: `total_tracked` 0 and all expected kinds missing. Body moved near: all expected kinds appeared. Comparison `entities_absent_when_body_far_present_when_body_near` — confirms the documented body-tracking limitation exactly |
| VM-55 | 2026-12-09 | Seed 1234 harness | NOT RUN | — | Normal per-scene resets returned tick rate to 20 and final state was clean, but no client kill/disconnect plus mismatched-player `409` sequence was executed |
| VM-56 | 2026-12-09 | Seed 1234 harness, headed Chromium under `xvfb-run -a` (SwiftShader) | PARTIAL | — (not retained in repo; see Notes) | Six scenes ran back-to-back in about 270.3 s with per-scene resets; final state clean (tick rate 20, `active_path` null, no cleanup errors). PARTIAL: short two-point probes with only the village `.mcpr` capture (others screenshots/status), not three production framings (VM-10/VM-11/VM-20) with captures, and no night framing |

## Notes

- **Shader evidence (VM-53)** is the only sanctioned way to attribute a
  visual fault to shaders in this plan: same framing, shaders off correct,
  shaders on broken. A shader-pack fix landed separately in the Horizon
  Web fork in earlier project work; that fix is not part of this repo and
  proves nothing about your current client build — re-run VM-53 against it.
- **VM-54 exists to keep the docs honest.** If behavior differs from the
  documented "entity tracking follows the body" rule, update
  [`cinematic-production.md`](cinematic-production.md) and the README
  limitations in the same change as the test result. The 2026-12-09 probe
  confirmed the documented rule exactly (VM-54 `PASS`), so no such
  correction was needed.
- **Performance rows are observational.** VM-50/VM-52 record what the
  operator's GPU/browser delivered; this matrix publishes no FPS targets
  or benchmark numbers for any machine.
