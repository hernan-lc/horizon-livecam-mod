//! Execution of queued commands against `ServerHost`. This module only runs
//! on the server thread (from `server_tick`); HTTP worker threads never see
//! a host.

use crate::{
    operator::{self, WorldAction},
    pilot,
    state::{self, ActivePath, CommandAction, PlayerSnapshot, duration_ms_to_ticks},
};
use mod_api::serde_json::{Value, json};
use mod_api::{ChunkArea, ChunkAreaMode, ChunkPos, GameMode, PlayerRef, ServerHost};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

type ExecResult = (u16, Value);

fn err(status: u16, message: impl Into<String>) -> ExecResult {
    let message = message.into();
    state::set_last_error(message.clone());
    (status, json!({ "error": message }))
}

fn ok(value: Value) -> ExecResult {
    (200, value)
}

fn resolve_name(requested: &Option<String>) -> String {
    match requested {
        Some(name) => name.clone(),
        None => state::read_config().camera_player.clone(),
    }
}

fn display_name(player: PlayerRef, host: &dyn ServerHost, fallback: &str) -> String {
    player.name(host).unwrap_or_else(|| fallback.to_owned())
}

fn resolve_player(
    host: &mut dyn ServerHost,
    requested: &Option<String>,
) -> Result<(PlayerRef, String), ExecResult> {
    let name = resolve_name(requested);
    match host.players().player_by_name(&name) {
        Some(player) => {
            let shown = display_name(player, host, &name);
            Ok((player, shown))
        }
        None => Err(err(404, format!("player not found: {name}"))),
    }
}

fn rotation_for(
    player: PlayerRef,
    host: &dyn ServerHost,
    yaw: Option<f32>,
    pitch: Option<f32>,
) -> Option<[f32; 2]> {
    if yaw.is_none() && pitch.is_none() {
        return None;
    }
    let current = player.entity().rotation(host).unwrap_or([0.0, 0.0]);
    Some([yaw.unwrap_or(current[0]), pitch.unwrap_or(current[1])])
}

fn run_tick_rate(host: &mut dyn ServerHost, rate: u32) -> bool {
    let ran = host.commands().run_command(&format!("tick rate {rate}"));
    if ran {
        state::SHARED
            .current_tick_rate
            .store(rate, std::sync::atomic::Ordering::SeqCst);
    }
    ran
}

fn stop_path_for(name: &str) -> bool {
    let mut guard = state::lock_active_path();
    let matches = guard.as_ref().is_some_and(|path| path.player == name);
    if matches {
        *guard = None;
    }
    matches
}

/// Clear any active path regardless of owner. A fixed timelapse start
/// transfers server-wide camera ownership to its player, so the previous
/// owner's path must be cancelled even though timelapse stop can then no
/// longer target that previous owner.
fn clear_active_path() -> bool {
    let mut guard = state::lock_active_path();
    let had_active_path = guard.is_some();
    *guard = None;
    had_active_path
}

fn start_path(
    host: &mut dyn ServerHost,
    player: PlayerRef,
    name: &str,
    points: Vec<state::PathPoint>,
    duration_ms: u64,
) -> Result<Value, ExecResult> {
    if points.len() < 2 {
        return Err(err(400, "points must contain at least 2 points"));
    }
    if points.iter().any(|point| !point.finite()) {
        return Err(err(400, "path points must be finite"));
    }
    let duration_ticks = duration_ms_to_ticks(duration_ms);
    let point_count = points.len();
    let first = points[0];
    // `SHARED.tick` is stored before `drain_queue` in `server_tick`, so this
    // is the tick the path starts (and teleports to its first point) on.
    let started_tick = state::SHARED.tick.load(std::sync::atomic::Ordering::SeqCst);
    *state::lock_active_path() = Some(ActivePath {
        player: name.to_owned(),
        points,
        duration_ticks,
        elapsed_ticks: 0,
        started_tick,
    });
    if !player
        .entity()
        .teleport_to(host, first.position(), Some(first.rotation()))
    {
        *state::lock_active_path() = None;
        return Err(err(500, format!("path teleport refused for {name}")));
    }
    Ok(json!({
        "ok": true,
        "player": name,
        "points": point_count,
        "duration_ms": duration_ms,
        "duration_ticks": duration_ticks,
        "started_tick": started_tick,
    }))
}

fn pilot_failure(status: u16, code: &'static str, error: impl Into<String>) -> ExecResult {
    (status, json!({ "code": code, "error": error.into() }))
}

fn pilot_blocked(
    path_player: Option<&str>,
    timelapse: Option<&str>,
    camera: &str,
) -> Option<&'static str> {
    if path_player.is_some_and(|name| name.eq_ignore_ascii_case(camera)) {
        Some("path")
    } else if timelapse.is_some_and(|name| name.eq_ignore_ascii_case(camera)) {
        Some("timelapse")
    } else {
        None
    }
}

fn execute_pilot(host: &mut dyn ServerHost, request: pilot::Request) -> ExecResult {
    let config = state::read_config();
    if !config.enabled() || config.pilot_revision != request.config_revision {
        return pilot_failure(
            401,
            "camera_authorization_changed",
            "camera authorization changed",
        );
    }
    // No caller-supplied player. Re-check the configured spectator on the
    // server thread so a queued request cannot move a player who changed modes.
    let name = config.camera_player.clone();
    let Some(player) = host.players().player_by_name(&name) else {
        return pilot_failure(404, "camera_offline", "configured camera is not connected");
    };
    if player.is_spectator(host) != Some(true) {
        return pilot_failure(
            409,
            "camera_not_spectator",
            "configured camera must already be a spectator",
        );
    }
    let tick = state::SHARED.tick.load(std::sync::atomic::Ordering::SeqCst);
    let entity = player.entity();
    let (Some([x, y, z]), Some([yaw, pitch])) = (entity.position(host), entity.rotation(host))
    else {
        return pilot_failure(
            503,
            "camera_pose_unavailable",
            "camera pose is not available",
        );
    };
    let current = state::PathPoint {
        x,
        y,
        z,
        yaw,
        pitch,
    };
    if !current.finite() {
        return pilot_failure(
            503,
            "camera_pose_unavailable",
            "camera pose is not available",
        );
    }
    let eye = entity
        .eye_position(host)
        .filter(|eye| eye.iter().all(|coord| coord.is_finite()));
    let blocked = pilot_blocked(
        state::lock_active_path()
            .as_ref()
            .map(|path| path.player.as_str()),
        state::timelapse_owner().as_deref(),
        &name,
    );
    let Some(motion) = request.motion else {
        return ok(pilot::response(&name, tick, current, eye, blocked));
    };
    if blocked.is_some() {
        return pilot_failure(
            409,
            "camera_busy",
            "configured camera is running a path or timelapse",
        );
    }
    let mut last_tick = state::SHARED
        .last_pilot_tick
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if *last_tick == Some(tick) {
        return pilot_failure(
            409,
            "camera_rate_limited",
            "only one camera move is allowed per server tick",
        );
    }
    let next = match pilot::apply_motion(motion, current, eye) {
        Ok(pose) => pose,
        Err(error) => return pilot_failure(400, "camera_invalid_pose", error),
    };
    if request.expired(Instant::now()) {
        return pilot_failure(
            409,
            "camera_input_expired",
            "camera input expired waiting for a server tick",
        );
    }
    if !entity.teleport_to(host, next.position(), Some(next.rotation())) {
        return pilot_failure(
            409,
            "camera_move_refused",
            "camera movement refused by the server",
        );
    }
    *last_tick = Some(tick);
    let updated_eye = entity
        .eye_position(host)
        .filter(|eye| eye.iter().all(|coord| coord.is_finite()));
    ok(pilot::response(&name, tick, next, updated_eye, None))
}

fn execute_operator(host: &mut dyn ServerHost, request: operator::Request) -> ExecResult {
    let config = state::read_config();
    if !config.enabled()
        || config.pilot_revision != request.config_revision
        || !config.loopback_configured()
        || !request.action.permitted(
            config.allow_world_commands,
            config.allow_camera_player_commands,
        )
    {
        return pilot_failure(
            403,
            "operator_disabled",
            "operator permission is disabled or changed",
        );
    }
    if request.expired() {
        return pilot_failure(
            409,
            "operator_expired",
            "the action expired waiting for a server tick",
        );
    }
    let accepted = if let Some(command) = request.action.command() {
        host.commands().run_command_with_output(command).success
    } else {
        let name = config.camera_player.as_str();
        if pilot_blocked(
            state::lock_active_path()
                .as_ref()
                .map(|path| path.player.as_str()),
            state::timelapse_owner().as_deref(),
            name,
        )
        .is_some()
        {
            return pilot_failure(
                409,
                "operator_camera_busy",
                "stop the camera path or timelapse first",
            );
        }
        let Some(player) = host.players().player_by_name(name) else {
            return pilot_failure(
                404,
                "operator_camera_offline",
                "the configured camera is not online",
            );
        };
        match request.action {
            WorldAction::CameraMode(mode) => {
                player.game_mode(host) == Some(mode) || player.set_game_mode(host, mode)
            }
            WorldAction::CameraHotbar(slot) => {
                player.set_selected_slot(host, usize::from(slot - 1))
            }
            _ => false,
        }
    };
    if accepted {
        ok(json!({"ok": true}))
    } else {
        pilot_failure(409, "operator_refused", "Horizon did not accept the preset")
    }
}

fn execute(host: &mut dyn ServerHost, action: CommandAction) -> ExecResult {
    match action {
        CommandAction::Pilot(request) => execute_pilot(host, request),
        CommandAction::Operator(request) => execute_operator(host, request),
        CommandAction::Teleport {
            player,
            position,
            yaw,
            pitch,
        } => {
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            let rotation = rotation_for(player_ref, host, yaw, pitch);
            if !player_ref.entity().teleport_to(host, position, rotation) {
                return err(500, format!("teleport refused for {name}"));
            }
            ok(json!({
                "ok": true,
                "player": name,
                "position": position,
                "rotation": rotation,
            }))
        }
        CommandAction::ViewCenter { player, center } => {
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            let target = center.map(|(cx, cz)| ChunkPos::new(cx, cz));
            if !player_ref.set_view_center(host, target) {
                return err(500, format!("failed to set view center for {name}"));
            }
            let view_center = center.map(|(cx, cz)| json!({ "chunk_x": cx, "chunk_z": cz }));
            ok(json!({
                "ok": true,
                "player": name,
                "view_center": view_center,
                "off": center.is_none(),
            }))
        }
        CommandAction::ChunkArea {
            player,
            center,
            radius,
            ticking,
        } => {
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            if let Some((cx, cz)) = center {
                let Some(level) = player_ref.level(host) else {
                    return err(500, format!("player {name} has no level"));
                };
                let mode = if ticking {
                    ChunkAreaMode::Ticking
                } else {
                    ChunkAreaMode::Loaded
                };
                let area = ChunkArea::new(level, ChunkPos::new(cx, cz), radius, mode);
                if let Err(refusal) = player_ref.set_chunk_areas(host, &[area]) {
                    return err(500, format!("chunk areas refused for {name}: {refusal:?}"));
                }
                ok(json!({
                    "ok": true,
                    "player": name,
                    "chunk_area": { "chunk_x": cx, "chunk_z": cz, "radius": radius, "mode": if ticking { "ticking" } else { "loaded" } },
                    "off": false,
                }))
            } else if let Err(refusal) = player_ref.set_chunk_areas(host, &[]) {
                err(
                    500,
                    format!("failed to clear chunk areas for {name}: {refusal:?}"),
                )
            } else {
                ok(json!({
                    "ok": true,
                    "player": name,
                    "chunk_area": Value::Null,
                    "off": true,
                }))
            }
        }
        CommandAction::TickRate { rate } => {
            if run_tick_rate(host, rate) {
                ok(json!({ "ok": true, "rate": rate, "tick_rate": rate }))
            } else {
                err(500, "tick rate command failed")
            }
        }
        CommandAction::PathStart {
            player,
            points,
            duration_ms,
        } => {
            let point_count = points.len();
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            match start_path(host, player_ref, &name, points, duration_ms) {
                Ok(mut value) => {
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("points".to_owned(), json!(point_count));
                    }
                    ok(value)
                }
                Err(result) => result,
            }
        }
        CommandAction::CameraStop { player } => {
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            let path_stopped = stop_path_for(&name);
            if !player_ref.set_view_center(host, None) {
                return err(500, format!("failed to clear view center for {name}"));
            }
            ok(json!({
                "ok": true,
                "player": name,
                "path_stopped": path_stopped,
                "view_center": Value::Null,
            }))
        }
        CommandAction::TimelapseStart {
            player,
            position,
            yaw,
            pitch,
            points,
            duration_ms,
            tick_rate,
        } => {
            let point_count = points.len();
            let (player_ref, name) = match resolve_player(host, &player) {
                Ok(pair) => pair,
                Err(result) => return result,
            };
            let spectator = player_ref.set_game_mode(host, GameMode::Spectator);
            let is_spectator = spectator || player_ref.is_spectator(host) == Some(true);
            if !is_spectator {
                return err(500, format!("failed to set spectator mode for {name}"));
            }
            if !run_tick_rate(host, tick_rate) {
                return err(500, "tick rate command failed");
            }
            let mut value = if points.is_empty() {
                let rotation = rotation_for(player_ref, host, yaw, pitch);
                // Fixed timelapse is a server-wide ownership transition:
                // cancel any currently active path, whoever owns it, before
                // teleporting the new fixed camera.
                let _ = clear_active_path();
                if !player_ref.entity().teleport_to(host, position, rotation) {
                    if run_tick_rate(host, 20) {
                        state::clear_timelapse_owner();
                    }
                    return err(500, format!("timelapse teleport refused for {name}"));
                }
                json!({
                    "ok": true,
                    "player": name,
                    "position": position,
                    "rotation": rotation,
                    "points": 0,
                })
            } else {
                match start_path(host, player_ref, &name, points, duration_ms) {
                    Ok(mut path_value) => {
                        if let Some(obj) = path_value.as_object_mut() {
                            obj.insert("points".to_owned(), json!(point_count));
                        }
                        path_value
                    }
                    Err(result) => {
                        if run_tick_rate(host, 20) {
                            state::clear_timelapse_owner();
                        }
                        return result;
                    }
                }
            };
            let note = "Camera body and tick rate are set on the server only; \
browser/client recording is still required (the server does not render video). \
Record in the browser/client or with OBS/MediaRecorder.";
            if let Some(obj) = value.as_object_mut() {
                obj.insert("tick_rate".to_owned(), json!(tick_rate));
                if point_count > 0 {
                    obj.insert("duration_ms".to_owned(), json!(duration_ms));
                }
                obj.insert("recording_note".to_owned(), json!(note));
                obj.insert("note".to_owned(), json!(note));
            }
            value["spectator"] = json!(true);
            state::set_timelapse_owner(&name);
            ok(value)
        }
        CommandAction::TimelapseStop { player } => {
            let active_owner = state::timelapse_owner();
            let configured_default = state::read_config().camera_player.clone();
            let target = match state::resolve_timelapse_stop_target(
                player.as_deref(),
                active_owner.as_deref(),
                &configured_default,
            ) {
                Ok(target) => target,
                Err(mismatch) => {
                    let message = format!(
                        "timelapse stop player {} does not match active timelapse owner {}",
                        player.as_deref().unwrap_or_default(),
                        mismatch.active_owner
                    );
                    state::set_last_error(message.clone());
                    return (
                        409,
                        json!({
                            "error": message,
                            "active_timelapse_owner": mismatch.active_owner,
                            "timelapse_owner": mismatch.active_owner,
                        }),
                    );
                }
            };
            let has_owner = active_owner.is_some();
            let resolved = resolve_player(host, &Some(target.clone()));
            // Always reset even if the player is offline, so the server is
            // not left accelerated with no camera.
            let rate_reset = run_tick_rate(host, 20);
            let (player_ref, name) = match resolved {
                Ok(pair) => pair,
                Err(result) => {
                    let _ = stop_path_for(&target);
                    if !rate_reset {
                        return err(500, "failed to reset tick rate to 20");
                    }
                    if has_owner {
                        state::clear_timelapse_owner();
                    }
                    return result;
                }
            };
            let path_stopped = stop_path_for(&name);
            let view_cleared = player_ref.set_view_center(host, None);
            if !view_cleared {
                if rate_reset && has_owner {
                    state::clear_timelapse_owner();
                }
                return err(500, format!("failed to clear view center for {name}"));
            }
            if !rate_reset {
                return err(500, "failed to reset tick rate to 20");
            }
            if has_owner {
                state::clear_timelapse_owner();
            }
            ok(json!({
                "ok": true,
                "player": name,
                "path_stopped": path_stopped,
                "view_center": Value::Null,
                "tick_rate": 20,
            }))
        }
    }
}

/// Drain every queued command (server thread only), replying to each waiter.
pub fn drain_queue(host: &mut dyn ServerHost) {
    loop {
        let command = state::lock_queue().pop_front();
        let Some(command) = command else {
            return;
        };
        let reply = match catch_unwind(AssertUnwindSafe(|| execute(host, command.action))) {
            Ok(result) => result,
            Err(_) => {
                eprintln!("livecam: command execution panicked; recovered");
                err(500, "internal error while executing command")
            }
        };
        let _ = command.reply.send(reply);
    }
}

pub fn fail_pending_commands(message: &str) {
    let pending: Vec<_> = {
        let mut queue = state::lock_queue();
        queue.drain(..).collect()
    };
    for command in pending {
        let _ = command.reply.send((503, json!({ "error": message })));
    }
}

/// Advance the active body path by one server tick (server thread only).
/// A path started during `current_tick` is not advanced until the next tick.
pub fn advance_active_path(host: &mut dyn ServerHost, current_tick: u64) {
    let interval = state::read_config().path_teleport_interval_ticks.max(1);
    // Advance in place: do not clone all keyframes every game tick.
    // Release the lock before calling into the game host.
    let (name, started_tick, finished, pose) = {
        let mut guard = state::lock_active_path();
        let Some(path) = guard.as_mut() else {
            return;
        };
        let Some(should_teleport) = path.advance_one_tick(current_tick, interval) else {
            return;
        };
        (
            path.player.clone(),
            path.started_tick,
            path.is_finished(),
            should_teleport.then(|| path.sample()),
        )
    };

    let Some(player) = host.players().player_by_name(&name) else {
        finish_active_path(started_tick);
        state::set_last_error(format!("active path player {name} not found; path cleared"));
        return;
    };
    if let Some(sample) = pose {
        if !player
            .entity()
            .teleport_to(host, sample.position(), Some(sample.rotation()))
        {
            finish_active_path(started_tick);
            state::set_last_error(format!("path teleport refused for {name}"));
            return;
        }
    }
    if finished {
        finish_active_path(started_tick);
    }
}

fn finish_active_path(started_tick: u64) {
    let mut guard = state::lock_active_path();
    if guard
        .as_ref()
        .is_some_and(|path| path.started_tick == started_tick)
    {
        *guard = None;
    }
}

/// Snapshot online players + path progress (server thread, each tick end).
pub fn refresh_snapshot(host: &mut dyn ServerHost, tick: u64) {
    let mut players = Vec::new();
    for player in host.players().server_players() {
        let entity = player.entity();
        players.push(PlayerSnapshot {
            name: player.name(host).unwrap_or_else(|| "?".to_owned()),
            uuid: state::format_uuid(player.uuid()),
            position: entity.position(host),
            rotation: entity.rotation(host),
            spectator: player.is_spectator(host),
            game_mode: player.game_mode(host).map(|mode| mode.name().to_owned()),
        });
    }
    let active_path = {
        let guard = state::lock_active_path();
        guard.as_ref().map(|path| {
            (
                path.player.clone(),
                path.elapsed_ticks,
                path.duration_ticks,
                path.started_tick,
            )
        })
    };
    let mut snapshot = state::lock_snapshot();
    snapshot.tick = tick;
    snapshot.players = players;
    snapshot.active_path = active_path;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pilot_only_interlocks_paths_and_timelapses_owning_its_camera() {
        assert_eq!(
            pilot_blocked(Some("CameraBot"), None, "camerabot"),
            Some("path")
        );
        assert_eq!(
            pilot_blocked(None, Some("CameraBot"), "CameraBot"),
            Some("timelapse")
        );
        assert_eq!(
            pilot_blocked(Some("CameraOther"), Some("CameraOther"), "CameraBot"),
            None
        );
        assert_eq!(pilot_blocked(None, None, "CameraBot"), None);
    }

    #[test]
    fn clear_active_path_clears_another_players_path() {
        // Regression: CameraA has an active path, then CameraB starts a
        // fixed timelapse and becomes the timelapse owner. Clearing only
        // CameraB's path left CameraA's path running, with no valid stop
        // target. The unconditional clear must remove CameraA's path.
        *state::lock_active_path() = Some(ActivePath {
            player: "CameraA".to_owned(),
            points: vec![
                state::PathPoint {
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                    yaw: 0.0,
                    pitch: 0.0,
                },
                state::PathPoint {
                    x: 10.0,
                    y: 0.0,
                    z: 0.0,
                    yaw: 0.0,
                    pitch: 0.0,
                },
            ],
            duration_ticks: 20,
            elapsed_ticks: 0,
            started_tick: 0,
        });

        assert!(!stop_path_for("CameraB"));
        assert!(state::lock_active_path().is_some());

        assert!(clear_active_path());
        assert!(state::lock_active_path().is_none());
        assert!(!clear_active_path());
    }
}
