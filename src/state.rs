use crate::config::LivecamConfig;
use mod_api::serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, mpsc};
use std::thread::JoinHandle;

pub const MAX_QUEUE: usize = 512;
pub const MAX_PATH_POINTS: usize = 1024;
pub const MAX_DURATION_MS: u64 = 86_400_000;
pub const NOMINAL_TICK_MS: u64 = 50;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PathPoint {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub yaw: f32,
    pub pitch: f32,
}

impl PathPoint {
    pub fn finite(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.z.is_finite()
            && self.yaw.is_finite()
            && self.pitch.is_finite()
    }

    pub fn position(self) -> [f64; 3] {
        [self.x, self.y, self.z]
    }

    pub fn rotation(self) -> [f32; 2] {
        [self.yaw, self.pitch]
    }
}

/// Wrap an angle in degrees to [-180, 180).
pub fn wrap_degrees(mut degrees: f32) -> f32 {
    if !degrees.is_finite() {
        return 0.0;
    }
    degrees = (degrees + 180.0) % 360.0;
    if degrees < 0.0 {
        degrees += 360.0;
    }
    degrees - 180.0
}

/// Shortest-angle interpolation between two yaw values in degrees.
pub fn lerp_yaw(from: f32, to: f32, t: f32) -> f32 {
    let delta = wrap_degrees(to - from);
    wrap_degrees(from + delta * t.clamp(0.0, 1.0))
}

pub fn lerp(from: f64, to: f64, t: f64) -> f64 {
    from + (to - from) * t.clamp(0.0, 1.0)
}

fn lerp_f32(from: f32, to: f32, t: f32) -> f32 {
    from + (to - from) * t.clamp(0.0, 1.0)
}

/// Sample a piecewise-linear path. Segments share the duration equally;
/// `progress` is clamped to 0..1. `points` must be non-empty.
pub fn sample_path(points: &[PathPoint], progress: f64) -> PathPoint {
    if points.is_empty() {
        return PathPoint {
            x: 0.0,
            y: 0.0,
            z: 0.0,
            yaw: 0.0,
            pitch: 0.0,
        };
    }
    if points.len() == 1 || progress <= 0.0 {
        return points[0];
    }
    if progress >= 1.0 {
        return points[points.len() - 1];
    }
    let segments = (points.len() - 1) as f64;
    let scaled = progress * segments;
    let index = (scaled.floor() as usize).min(points.len() - 2);
    let frac = (scaled - index as f64) as f32;
    let a = points[index];
    let b = points[index + 1];
    PathPoint {
        x: lerp(a.x, b.x, f64::from(frac)),
        y: lerp(a.y, b.y, f64::from(frac)),
        z: lerp(a.z, b.z, f64::from(frac)),
        yaw: lerp_yaw(a.yaw, b.yaw, frac),
        pitch: lerp_f32(a.pitch, b.pitch, frac),
    }
}

/// Convert a millisecond duration to server ticks at the nominal 20 tps rate.
/// Paths advance one tick per server tick, so raising the tick rate makes a
/// path finish sooner in wall-clock time (and teleport more often).
pub fn duration_ms_to_ticks(duration_ms: u64) -> u64 {
    (duration_ms.saturating_add(NOMINAL_TICK_MS - 1) / NOMINAL_TICK_MS).max(1)
}

#[derive(Clone, Debug)]
pub struct ActivePath {
    pub player: String,
    pub points: Vec<PathPoint>,
    pub duration_ticks: u64,
    pub elapsed_ticks: u64,
    /// Server tick during which this path was started (and teleported to its
    /// first point). The path must not advance on that same tick.
    pub started_tick: u64,
}

impl ActivePath {
    pub fn progress(&self) -> f64 {
        if self.duration_ticks == 0 {
            return 1.0;
        }
        (self.elapsed_ticks as f64 / self.duration_ticks as f64).clamp(0.0, 1.0)
    }

    pub fn is_finished(&self) -> bool {
        self.elapsed_ticks >= self.duration_ticks
    }

    pub fn sample(&self) -> PathPoint {
        sample_path(&self.points, self.progress())
    }

    /// A path may only advance on a tick after the one it started on.
    pub fn should_advance(&self, current_tick: u64) -> bool {
        current_tick > self.started_tick
    }

    /// Advance by one tick, unless `current_tick` is the start tick.
    /// Returns `Some(should_teleport)` when advanced (the usual
    /// `path_teleport_interval_ticks` rule, always true when finished), or
    /// `None` when blocked on the start tick (elapsed unchanged).
    pub fn advance_one_tick(
        &mut self,
        current_tick: u64,
        teleport_interval_ticks: u64,
    ) -> Option<bool> {
        if !self.should_advance(current_tick) {
            return None;
        }
        self.elapsed_ticks = self.elapsed_ticks.saturating_add(1);
        let interval = teleport_interval_ticks.max(1);
        Some(self.is_finished() || self.elapsed_ticks.is_multiple_of(interval))
    }
}

#[derive(Clone, Debug, Default)]
pub struct PlayerSnapshot {
    pub name: String,
    pub uuid: String,
    pub position: Option<[f64; 3]>,
    pub rotation: Option<[f32; 2]>,
    pub spectator: Option<bool>,
    pub game_mode: Option<String>,
}

impl PlayerSnapshot {
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "uuid": self.uuid,
            "position": self.position,
            "rotation": self.rotation,
            "spectator": self.spectator,
            "game_mode": self.game_mode,
        })
    }
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub tick: u64,
    pub players: Vec<PlayerSnapshot>,
    pub active_path: Option<(String, u64, u64, u64)>,
    pub last_error: Option<String>,
}

impl Snapshot {
    pub fn to_json(&self, server_active: bool) -> Value {
        let active_path =
            self.active_path
                .as_ref()
                .map(|(player, elapsed, duration, started_tick)| {
                    let progress = if *duration == 0 {
                        1.0
                    } else {
                        (*elapsed as f64 / *duration as f64).clamp(0.0, 1.0)
                    };
                    json!({
                        "player": player,
                        "elapsed_ticks": elapsed,
                        "started_tick": started_tick,
                        "duration_ticks": duration,
                        "progress": progress,
                    })
                });
        json!({
            "ok": true,
            "server_active": server_active,
            "tick": self.tick,
            "players": self.players.iter().map(PlayerSnapshot::to_json).collect::<Vec<_>>(),
            "active_path": active_path,
            "last_error": self.last_error,
        })
    }
}

#[derive(Debug)]
pub enum CommandAction {
    Pilot(crate::pilot::Request),
    Operator(crate::operator::Request),
    Teleport {
        player: Option<String>,
        position: [f64; 3],
        yaw: Option<f32>,
        pitch: Option<f32>,
    },
    ViewCenter {
        player: Option<String>,
        /// Chunk coordinates; None clears the view center.
        center: Option<(i32, i32)>,
    },
    ChunkArea {
        player: Option<String>,
        /// Chunk coordinates; None clears this mod's areas for the player.
        center: Option<(i32, i32)>,
        radius: u32,
        ticking: bool,
    },
    TickRate {
        rate: u32,
    },
    PathStart {
        player: Option<String>,
        points: Vec<PathPoint>,
        duration_ms: u64,
    },
    CameraStop {
        player: Option<String>,
    },
    TimelapseStart {
        player: Option<String>,
        position: [f64; 3],
        yaw: Option<f32>,
        pitch: Option<f32>,
        points: Vec<PathPoint>,
        duration_ms: u64,
        tick_rate: u32,
    },
    TimelapseStop {
        player: Option<String>,
    },
}

#[allow(dead_code)]
pub struct QueuedCommand {
    pub id: u64,
    pub action: CommandAction,
    pub reply: mpsc::Sender<(u16, Value)>,
}

pub struct ListenerSlot {
    pub bind: String,
    pub stop: std::sync::Arc<AtomicBool>,
    pub join: JoinHandle<()>,
}

/// A `TimelapseStop` naming a player other than the active owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimelapseOwnerMismatch {
    pub active_owner: String,
}

/// Resolve the target of a timelapse stop. An explicit player must match
/// the active owner when one exists; an omitted player targets the active
/// owner, falling back to the configured default when there is none.
pub fn resolve_timelapse_stop_target(
    requested: Option<&str>,
    active_owner: Option<&str>,
    configured_default: &str,
) -> Result<String, TimelapseOwnerMismatch> {
    if let Some(requested) = requested {
        if let Some(owner) = active_owner
            && owner != requested
        {
            return Err(TimelapseOwnerMismatch {
                active_owner: owner.to_owned(),
            });
        }
        return Ok(requested.to_owned());
    }
    if let Some(owner) = active_owner {
        return Ok(owner.to_owned());
    }
    Ok(configured_default.to_owned())
}

pub struct Shared {
    pub config: RwLock<LivecamConfig>,
    pub queue: Mutex<VecDeque<QueuedCommand>>,
    pub snapshot: RwLock<Snapshot>,
    pub active_path: Mutex<Option<ActivePath>>,
    pub timelapse_owner: Mutex<Option<String>>,
    pub listener: Mutex<Option<ListenerSlot>>,
    pub last_failed_bind: Mutex<Option<(String, u64)>>,
    pub server_active: AtomicBool,
    pub tick: AtomicU64,
    pub next_command_id: AtomicU64,
    pub current_tick_rate: AtomicU32,
    pub last_pilot_tick: Mutex<Option<u64>>,
}

impl Shared {
    pub const fn new() -> Self {
        Self {
            config: RwLock::new(LivecamConfig::default_const()),
            queue: Mutex::new(VecDeque::new()),
            snapshot: RwLock::new(Snapshot::default_const()),
            active_path: Mutex::new(None),
            timelapse_owner: Mutex::new(None),
            listener: Mutex::new(None),
            last_failed_bind: Mutex::new(None),
            server_active: AtomicBool::new(false),
            tick: AtomicU64::new(0),
            next_command_id: AtomicU64::new(1),
            current_tick_rate: AtomicU32::new(20),
            last_pilot_tick: Mutex::new(None),
        }
    }
}

impl LivecamConfig {
    pub const fn default_const() -> Self {
        Self {
            bind: String::new(),
            token: String::new(),
            camera_agent_token: String::new(),
            allow_world_commands: false,
            allow_camera_player_commands: false,
            pilot_revision: 0,
            camera_player: String::new(),
            cors_origin: None,
            path_teleport_interval_ticks: 2,
        }
    }
}

impl Snapshot {
    pub const fn default_const() -> Self {
        Self {
            tick: 0,
            players: Vec::new(),
            active_path: None,
            last_error: None,
        }
    }
}

pub static SHARED: Shared = Shared::new();

// Poison-tolerant lock helpers: a recovered/poisoned lock must never panic an
// HTTP worker thread or the server thread while handling a request.
pub fn lock_config() -> RwLockWriteGuard<'static, LivecamConfig> {
    SHARED
        .config
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn read_config() -> RwLockReadGuard<'static, LivecamConfig> {
    SHARED
        .config
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock_snapshot() -> RwLockWriteGuard<'static, Snapshot> {
    SHARED
        .snapshot
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn read_snapshot() -> RwLockReadGuard<'static, Snapshot> {
    SHARED
        .snapshot
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock_queue() -> MutexGuard<'static, VecDeque<QueuedCommand>> {
    SHARED
        .queue
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock_active_path() -> MutexGuard<'static, Option<ActivePath>> {
    SHARED
        .active_path
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock_timelapse_owner() -> MutexGuard<'static, Option<String>> {
    SHARED
        .timelapse_owner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn timelapse_owner() -> Option<String> {
    lock_timelapse_owner().clone()
}

pub fn set_timelapse_owner(name: &str) {
    *lock_timelapse_owner() = Some(name.to_owned());
}

pub fn clear_timelapse_owner() {
    *lock_timelapse_owner() = None;
}

pub fn lock_listener() -> MutexGuard<'static, Option<ListenerSlot>> {
    SHARED
        .listener
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn lock_last_failed_bind() -> MutexGuard<'static, Option<(String, u64)>> {
    SHARED
        .last_failed_bind
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn set_last_error(message: impl Into<String>) {
    lock_snapshot().last_error = Some(message.into());
}

/// Enqueue a command for the next server tick. Returns the reply receiver or
/// an HTTP-ready `(status, message)` rejection.
pub fn enqueue(action: CommandAction) -> Result<mpsc::Receiver<(u16, Value)>, (u16, String)> {
    if !SHARED.server_active.load(Ordering::SeqCst) {
        return Err((503, "server is not running".to_owned()));
    }
    let (reply, receiver) = mpsc::channel();
    let id = SHARED.next_command_id.fetch_add(1, Ordering::SeqCst);
    let mut queue = lock_queue();
    if queue.len() >= MAX_QUEUE {
        return Err((503, "command queue full".to_owned()));
    }
    queue.push_back(QueuedCommand { id, action, reply });
    Ok(receiver)
}

pub fn format_uuid(uuid: u128) -> String {
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        (uuid >> 96) as u32,
        (uuid >> 80) as u16,
        (uuid >> 64) as u16,
        (uuid >> 48) as u16,
        uuid & 0xffff_ffff_ffff
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(x: f64, yaw: f32, pitch: f32) -> PathPoint {
        PathPoint {
            x,
            y: 64.0,
            z: 0.0,
            yaw,
            pitch,
        }
    }

    #[test]
    fn yaw_interpolation_takes_the_shortest_way() {
        // 170 -> -170 crosses 180, it does not sweep back through 0.
        let mid = lerp_yaw(170.0, -170.0, 0.5);
        assert!(mid.abs() > 179.0, "expected near +/-180, got {mid}");
        assert_eq!(lerp_yaw(10.0, 20.0, 0.5), 15.0);
        assert_eq!(wrap_degrees(190.0), -170.0);
        assert_eq!(wrap_degrees(-190.0), 170.0);
        assert_eq!(wrap_degrees(180.0), -180.0);
    }

    #[test]
    fn sample_path_is_piecewise_linear_and_clamps() {
        let points = vec![
            point(0.0, 0.0, 0.0),
            point(10.0, 90.0, 10.0),
            point(20.0, 90.0, 20.0),
        ];
        assert_eq!(sample_path(&points, -1.0).x, 0.0);
        assert_eq!(sample_path(&points, 2.0).x, 20.0);
        let quarter = sample_path(&points, 0.25);
        assert_eq!(quarter.x, 5.0);
        assert_eq!(quarter.yaw, 45.0);
        assert_eq!(quarter.pitch, 5.0);
        let three_quarter = sample_path(&points, 0.75);
        assert_eq!(three_quarter.x, 15.0);
        assert_eq!(three_quarter.pitch, 15.0);
    }

    #[test]
    fn duration_conversion_uses_nominal_20_tps() {
        assert_eq!(duration_ms_to_ticks(0), 1);
        assert_eq!(duration_ms_to_ticks(1), 1);
        assert_eq!(duration_ms_to_ticks(50), 1);
        assert_eq!(duration_ms_to_ticks(51), 2);
        assert_eq!(duration_ms_to_ticks(1000), 20);
        assert_eq!(duration_ms_to_ticks(10_000), 200);
    }

    #[test]
    fn active_path_progress_and_finish() {
        let mut path = ActivePath {
            player: "Cam".to_owned(),
            points: vec![point(0.0, 0.0, 0.0), point(100.0, 0.0, 0.0)],
            duration_ticks: 10,
            elapsed_ticks: 5,
            started_tick: 0,
        };
        assert_eq!(path.progress(), 0.5);
        assert!(!path.is_finished());
        assert_eq!(path.sample().x, 50.0);
        path.elapsed_ticks = 10;
        assert!(path.is_finished());
        assert_eq!(path.sample().x, 100.0);
    }

    #[test]
    fn path_started_this_tick_does_not_advance_until_next_tick() {
        // Regression: a 1-tick path (duration_ms: 50) drained and then
        // advanced in the same server_tick teleported first -> last point
        // with no intervening tick.
        let mut path = ActivePath {
            player: "Cam".to_owned(),
            points: vec![point(0.0, 0.0, 0.0), point(100.0, 0.0, 0.0)],
            duration_ticks: 1,
            elapsed_ticks: 0,
            started_tick: 42,
        };
        assert!(!path.should_advance(42));
        assert_eq!(path.advance_one_tick(42, 1), None);
        assert_eq!(path.elapsed_ticks, 0);
        assert!(!path.is_finished());
        assert_eq!(path.sample().x, 0.0);

        assert!(path.should_advance(43));
        assert_eq!(path.advance_one_tick(43, 1), Some(true));
        assert_eq!(path.elapsed_ticks, 1);
        assert!(path.is_finished());
        assert_eq!(path.sample().x, 100.0);
    }

    #[test]
    fn advance_after_start_tick_preserves_teleport_interval() {
        let mut path = ActivePath {
            player: "Cam".to_owned(),
            points: vec![point(0.0, 0.0, 0.0), point(100.0, 0.0, 0.0)],
            duration_ticks: 10,
            elapsed_ticks: 0,
            started_tick: 10,
        };
        // Start tick: blocked, no elapsed progress.
        assert_eq!(path.advance_one_tick(10, 2), None);
        assert_eq!(path.elapsed_ticks, 0);
        // Next ticks advance one per tick; teleports only on interval
        // (and on finish), as before.
        assert_eq!(path.advance_one_tick(11, 2), Some(false));
        assert_eq!(path.elapsed_ticks, 1);
        assert_eq!(path.advance_one_tick(12, 2), Some(true));
        assert_eq!(path.elapsed_ticks, 2);
        assert!((path.sample().x - 20.0).abs() < 1e-6);
        assert!(!path.is_finished());
    }

    #[test]
    fn snapshot_json_shape() {
        let snapshot = Snapshot {
            tick: 42,
            players: vec![PlayerSnapshot {
                name: "Cam".to_owned(),
                uuid: "00000000-0000-0000-0000-000000000001".to_owned(),
                position: Some([1.0, 2.0, 3.0]),
                rotation: Some([90.0, 0.0]),
                spectator: Some(true),
                game_mode: Some("spectator".to_owned()),
            }],
            active_path: Some(("Cam".to_owned(), 5, 10, 42)),
            last_error: Some("boom".to_owned()),
        };
        let value = snapshot.to_json(true);
        assert_eq!(value["tick"], 42);
        assert_eq!(value["players"][0]["name"], "Cam");
        assert_eq!(value["players"][0]["spectator"], true);
        assert_eq!(value["active_path"]["progress"], 0.5);
        assert_eq!(value["active_path"]["started_tick"], 42);
        assert_eq!(value["last_error"], "boom");
    }

    #[test]
    fn timelapse_stop_omitted_player_targets_active_owner() {
        assert_eq!(
            resolve_timelapse_stop_target(None, Some("CameraBot"), "DefaultCam"),
            Ok("CameraBot".to_owned())
        );
    }

    #[test]
    fn timelapse_stop_omitted_player_without_owner_uses_configured_default() {
        assert_eq!(
            resolve_timelapse_stop_target(None, None, "DefaultCam"),
            Ok("DefaultCam".to_owned())
        );
    }

    #[test]
    fn timelapse_stop_explicit_matching_owner_is_accepted() {
        assert_eq!(
            resolve_timelapse_stop_target(Some("CameraBot"), Some("CameraBot"), "DefaultCam"),
            Ok("CameraBot".to_owned())
        );
        assert_eq!(
            resolve_timelapse_stop_target(Some("Other"), None, "DefaultCam"),
            Ok("Other".to_owned())
        );
    }

    #[test]
    fn timelapse_stop_explicit_non_owner_is_a_mismatch() {
        assert_eq!(
            resolve_timelapse_stop_target(Some("CameraBoty"), Some("CameraBot"), "DefaultCam"),
            Err(TimelapseOwnerMismatch {
                active_owner: "CameraBot".to_owned(),
            })
        );
    }

    #[test]
    fn uuid_formatting_is_canonical() {
        assert_eq!(
            format_uuid(0x12345678_9abc_def0_1234_56789abcdef0),
            "12345678-9abc-def0-1234-56789abcdef0"
        );
    }
}
