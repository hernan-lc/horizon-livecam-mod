//! Typed pilot operations shared by the owner panel and scoped local agents.
use crate::state::{PathPoint, wrap_degrees};
use mod_api::serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

pub const PATH: &str = "/v1/agent/camera/pose";
pub const MAX_BODY_BYTES: usize = 1024;
const MAX_HORIZONTAL: f64 = 30_000_000.0;
const MAX_HEIGHT: f64 = 100_000.0;
const MAX_DELTA: f64 = 8.0;
const MAX_YAW: f64 = 1_000_000_000.0;
const MAX_ROTATION_DELTA: f64 = 180.0;
const AIM_EPSILON: f64 = 1.0e-8;
const MAX_MOVE_AGE: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Motion {
    Set {
        position: [f64; 3],
        yaw: Option<f32>,
        pitch: Option<f32>,
    },
    Nudge {
        delta: [f64; 3],
        yaw: f32,
        pitch: f32,
    },
    Aim {
        target: [f64; 3],
    },
}

#[derive(Clone, Copy, Debug)]
pub struct Request {
    pub config_revision: u64,
    pub motion: Option<Motion>,
    received_at: Instant,
}

impl Request {
    pub fn new(config_revision: u64, motion: Option<Motion>) -> Self {
        Self {
            config_revision,
            motion,
            received_at: Instant::now(),
        }
    }

    pub fn expired(&self, now: Instant) -> bool {
        self.motion.is_some() && now.saturating_duration_since(self.received_at) >= MAX_MOVE_AGE
    }
}

fn coordinate_limits(position: [f64; 3]) -> Result<[f64; 3], String> {
    if position
        .into_iter()
        .zip([MAX_HORIZONTAL, MAX_HEIGHT, MAX_HORIZONTAL])
        .any(|(component, bound)| !component.is_finite() || component.abs() > bound)
    {
        return Err("camera position out of bounds".to_owned());
    }
    Ok(position)
}

fn reject_other_fields(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    if obj
        .keys()
        .any(|key| key != "op" && !allowed.contains(&key.as_str()))
    {
        return Err("unexpected camera operation field".to_owned());
    }
    Ok(())
}

fn required(obj: &Map<String, Value>, field: &str) -> Result<f64, String> {
    optional(obj, field)?.ok_or_else(|| format!("missing numeric field: {field}"))
}

fn optional(obj: &Map<String, Value>, field: &str) -> Result<Option<f64>, String> {
    obj.get(field)
        .map(|value| {
            value
                .as_f64()
                .filter(|number| number.is_finite())
                .ok_or_else(|| format!("{field} must be a finite number"))
        })
        .transpose()
}

fn angle(obj: &Map<String, Value>, field: &str, max: f64) -> Result<Option<f32>, String> {
    optional(obj, field)?
        .map(|value| {
            if value.abs() > max {
                return Err(format!("{field} must be within -{max}..={max}"));
            }
            // Reduce before converting to f32 so large yaw values retain precision.
            Ok(if field == "yaw" {
                value.rem_euclid(360.0) as f32
            } else {
                value as f32
            })
        })
        .transpose()
}

pub fn parse_motion(value: &Value) -> Result<Motion, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "camera operation must be a JSON object".to_owned())?;
    match obj.get("op").and_then(Value::as_str) {
        Some("set") => {
            reject_other_fields(obj, &["x", "y", "z", "yaw", "pitch"])?;
            Ok(Motion::Set {
                position: coordinate_limits([
                    required(obj, "x")?,
                    required(obj, "y")?,
                    required(obj, "z")?,
                ])?,
                yaw: angle(obj, "yaw", MAX_YAW)?.map(wrap_degrees),
                pitch: angle(obj, "pitch", 90.0)?,
            })
        }
        Some("nudge") => {
            reject_other_fields(obj, &["dx", "dy", "dz", "dyaw", "dpitch"])?;
            if obj.len() == 1 {
                return Err("nudge requires a movement or rotation delta".to_owned());
            }
            let delta = [
                optional(obj, "dx")?.unwrap_or(0.0),
                optional(obj, "dy")?.unwrap_or(0.0),
                optional(obj, "dz")?.unwrap_or(0.0),
            ];
            if delta[0].hypot(delta[1]).hypot(delta[2]) > MAX_DELTA {
                return Err(format!("nudge must not move more than {MAX_DELTA} blocks"));
            }
            Ok(Motion::Nudge {
                delta,
                yaw: angle(obj, "dyaw", MAX_ROTATION_DELTA)?.unwrap_or(0.0),
                pitch: angle(obj, "dpitch", MAX_ROTATION_DELTA)?.unwrap_or(0.0),
            })
        }
        Some("aim") => {
            reject_other_fields(obj, &["target"])?;
            let target = obj
                .get("target")
                .and_then(Value::as_array)
                .filter(|values| values.len() == 3)
                .ok_or_else(|| "target must be a world position [x,y,z]".to_owned())?;
            let mut position = [0.0; 3];
            for (coord, value) in position.iter_mut().zip(target) {
                *coord = value
                    .as_f64()
                    .ok_or_else(|| "target coordinates must be numbers".to_owned())?;
            }
            Ok(Motion::Aim {
                target: coordinate_limits(position)?,
            })
        }
        _ => Err("op must be set, nudge, or aim".to_owned()),
    }
}

pub fn apply_motion(
    motion: Motion,
    current: PathPoint,
    eye: Option<[f64; 3]>,
) -> Result<PathPoint, String> {
    let [x, y, z] = current.position();
    let (position, yaw, pitch) = match motion {
        Motion::Set {
            position,
            yaw,
            pitch,
        } => (
            position,
            yaw.unwrap_or(current.yaw),
            pitch.unwrap_or(current.pitch),
        ),
        Motion::Nudge { delta, yaw, pitch } => (
            [x + delta[0], y + delta[1], z + delta[2]],
            current.yaw + yaw,
            (current.pitch + pitch).clamp(-90.0, 90.0),
        ),
        Motion::Aim { target } => {
            let eye = eye.ok_or_else(|| "camera eye position is not available".to_owned())?;
            let [dx, dy, dz] = std::array::from_fn(|i| target[i] - eye[i]);
            let planar = dx.hypot(dz);
            if planar.hypot(dy) <= AIM_EPSILON {
                return Err("cannot aim at the camera's current eye position".to_owned());
            }
            let yaw = if planar > AIM_EPSILON {
                (-dx).atan2(dz).to_degrees() as f32
            } else {
                current.yaw
            };
            let pitch = (-dy).atan2(planar).to_degrees() as f32;
            (current.position(), yaw, pitch)
        }
    };
    let [x, y, z] = coordinate_limits(position)?;
    Ok(PathPoint {
        x,
        y,
        z,
        yaw: wrap_degrees(yaw),
        pitch,
    })
}

pub fn response(
    player: &str,
    tick: u64,
    pose: PathPoint,
    eye: Option<[f64; 3]>,
    blocked: Option<&str>,
) -> Value {
    json!({
        "ok": true,
        "player": player,
        "tick": tick,
        "pose": { "x": pose.x, "y": pose.y, "z": pose.z, "yaw": pose.yaw, "pitch": pose.pitch },
        "eye_position": eye,
        "spectator": true,
        "blocked": blocked,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: PathPoint = PathPoint {
        x: 5.0,
        y: 70.0,
        z: -2.0,
        yaw: 170.0,
        pitch: 85.0,
    };

    #[test]
    fn pilot_schema_rejects_other_players_commands_and_bad_numbers() {
        for invalid in [
            json!({"op":"set","x":1,"y":2,"z":3,"player":"Other"}),
            json!({"op":"set","x":1,"y":2,"z":3,"yaw":null}),
            json!({"op":"set","x":"1","y":2,"z":3}),
            json!({"op":"set","x":1,"y":2,"z":3,"pitch":100}),
            json!({"op":"set","x":1.0e12,"y":2,"z":3}),
            json!({"op":"nudge","dx":6,"dy":6}),
            json!({"op":"aim","target":[1,2],"command":"anything"}),
            json!({"op":"nudge","x":3,"dx":2}),
            json!({"op":"nudge"}),
            json!({"op":"execute","command":"anything"}),
        ] {
            assert!(parse_motion(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn relative_motion_uses_current_pose_and_bounded_rotation() {
        let nudge =
            parse_motion(&json!({"op":"nudge","dx":2.5,"dz":-1,"dyaw":20,"dpitch":10})).unwrap();
        let next = apply_motion(nudge, START, None).unwrap();
        assert_eq!(next.position(), [7.5, 70.0, -3.0]);
        assert_eq!(next.rotation(), [-170.0, 90.0]);
        let edge = PathPoint {
            x: MAX_HORIZONTAL,
            ..START
        };
        assert!(apply_motion(nudge, edge, None).is_err());
        let fixed = parse_motion(&json!({"op":"set","x":0,"y":0,"z":0})).unwrap();
        assert_eq!(
            apply_motion(fixed, START, None).unwrap().rotation(),
            START.rotation()
        );
    }

    #[test]
    fn stalled_server_does_not_apply_an_old_move_when_ticking_resumes() {
        let queued = Instant::now();
        let movement = Request {
            config_revision: 3,
            motion: Some(Motion::Aim {
                target: [1.0, 2.0, 3.0],
            }),
            received_at: queued,
        };
        assert!(!movement.expired(queued + Duration::from_millis(100)));
        assert!(movement.expired(queued + Duration::from_millis(500)));
        assert!(
            !Request {
                motion: None,
                ..movement
            }
            .expired(queued + Duration::from_secs(5))
        );
    }

    #[test]
    fn aiming_uses_world_axes_and_camera_eye_height() {
        let eye = Some([5.0, 71.62, -2.0]);
        let aim = |target| apply_motion(Motion::Aim { target }, START, eye).unwrap();
        assert_eq!(aim([5.0, 71.62, 3.0]).rotation(), [0.0, 0.0]);
        assert_eq!(aim([10.0, 71.62, -2.0]).rotation(), [-90.0, 0.0]);
        assert_eq!(aim([5.0, 75.0, -2.0]).rotation(), [170.0, -90.0]);
        assert_eq!(aim([5.0, 62.0, -2.0]).position(), START.position());
        assert!(
            apply_motion(
                Motion::Aim {
                    target: eye.unwrap()
                },
                START,
                eye
            )
            .is_err()
        );
    }
}
