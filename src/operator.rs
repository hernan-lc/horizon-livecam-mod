//! Opt-in operator actions. Never pass caller-supplied command strings to the host.
use mod_api::{GameMode, serde_json::Value};
use std::time::{Duration, Instant};

pub const PATH: &str = "/v1/operator/minecraft";
pub const MAX_BODY_BYTES: usize = 512;
const MAX_AGE: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorldAction {
    Dawn,
    Day,
    Sunset,
    Night,
    Clear,
    Rain,
    Thunder,
    FreezeDaylight,
    UnfreezeDaylight,
    CameraMode(GameMode),
    CameraHotbar(u8),
}

impl WorldAction {
    pub fn parse(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let action = obj.get("action")?.as_str()?;
        if action == "camera_hotbar" {
            if obj.len() != 2 {
                return None;
            }
            let slot = obj.get("slot")?.as_u64()?;
            return (1..=9)
                .contains(&slot)
                .then_some(Self::CameraHotbar(slot as u8));
        }
        if obj.len() != 1 {
            return None;
        }
        match action {
            "dawn" => Some(Self::Dawn),
            "day" => Some(Self::Day),
            "sunset" => Some(Self::Sunset),
            "night" => Some(Self::Night),
            "clear" => Some(Self::Clear),
            "rain" => Some(Self::Rain),
            "thunder" => Some(Self::Thunder),
            "freeze_daylight" => Some(Self::FreezeDaylight),
            "unfreeze_daylight" => Some(Self::UnfreezeDaylight),
            "camera_spectator" => Some(Self::CameraMode(GameMode::Spectator)),
            "camera_adventure" => Some(Self::CameraMode(GameMode::Adventure)),
            "camera_survival" => Some(Self::CameraMode(GameMode::Survival)),
            "camera_creative" => Some(Self::CameraMode(GameMode::Creative)),
            _ => None,
        }
    }

    pub fn command(self) -> Option<&'static str> {
        match self {
            Self::Dawn => Some("time set 0"),
            Self::Day => Some("time set day"),
            Self::Sunset => Some("time set 12000"),
            Self::Night => Some("time set night"),
            Self::Clear => Some("weather clear"),
            Self::Rain => Some("weather rain"),
            Self::Thunder => Some("weather thunder"),
            Self::FreezeDaylight => Some("gamerule minecraft:advance_time false"),
            Self::UnfreezeDaylight => Some("gamerule minecraft:advance_time true"),
            Self::CameraMode(_) | Self::CameraHotbar(_) => None,
        }
    }

    pub fn permitted(self, world: bool, camera: bool) -> bool {
        if matches!(self, Self::CameraMode(_) | Self::CameraHotbar(_)) {
            camera
        } else {
            world
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Request {
    pub config_revision: u64,
    pub action: WorldAction,
    received: Instant,
}

impl Request {
    pub fn new(config_revision: u64, action: WorldAction) -> Self {
        Self {
            config_revision,
            action,
            received: Instant::now(),
        }
    }

    pub fn expired(self) -> bool {
        self.received.elapsed() >= MAX_AGE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mod_api::serde_json::json;

    #[test]
    fn world_palette_only_accepts_named_presets() {
        for invalid in [
            json!({"action":"weather clear"}),
            json!({"action":"day","command":"op someone"}),
            json!({"action":"camera_spectator","player":"other"}),
            json!({"action":42}),
            json!({"action":"camera_hotbar","slot":0}),
            json!({"action":"camera_hotbar","slot":10}),
            json!({"action":"camera_hotbar","slot":3,"player":"x"}),
        ] {
            assert!(WorldAction::parse(&invalid).is_none());
        }
        assert_eq!(
            WorldAction::parse(&json!({"action":"sunset"}))
                .unwrap()
                .command(),
            Some("time set 12000")
        );
        assert_eq!(
            WorldAction::parse(&json!({"action":"freeze_daylight"}))
                .unwrap()
                .command(),
            Some("gamerule minecraft:advance_time false")
        );
    }

    #[test]
    fn grants_are_independent_and_default_deny() {
        assert_eq!(
            WorldAction::parse(&json!({"action":"camera_hotbar","slot":9})),
            Some(WorldAction::CameraHotbar(9))
        );
        assert_eq!(
            WorldAction::parse(&json!({"action":"camera_creative"})),
            Some(WorldAction::CameraMode(GameMode::Creative))
        );
        for action in [
            WorldAction::Day,
            WorldAction::CameraMode(GameMode::Spectator),
            WorldAction::CameraHotbar(3),
        ] {
            assert!(!action.permitted(false, false));
            assert!(action.permitted(true, true));
        }
        assert!(WorldAction::Day.permitted(true, false));
        assert!(!WorldAction::Day.permitted(false, true));
        assert!(!WorldAction::CameraMode(GameMode::Spectator).permitted(true, false));
        assert!(WorldAction::CameraMode(GameMode::Spectator).permitted(false, true));
    }
}
