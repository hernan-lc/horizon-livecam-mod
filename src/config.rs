#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LivecamConfig {
    pub bind: String,
    pub token: String,
    pub camera_player: String,
    pub cors_origin: Option<String>,
    pub path_teleport_interval_ticks: u64,
}

impl Default for LivecamConfig {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8765".to_owned(),
            token: "change-me".to_owned(),
            camera_player: "CameraBot".to_owned(),
            cors_origin: None,
            path_teleport_interval_ticks: 2,
        }
    }
}

impl LivecamConfig {
    pub fn enabled(&self) -> bool {
        !self.token.is_empty() && self.token != "change-me" && self.token.len() >= 16
    }
}

pub const DEFAULT_CONFIG: &str = r#"# Livecam server control plane.
# The listener stays disabled until token is replaced by a secret of at least 16 characters.
bind = "127.0.0.1:8765"
token = "change-me"

# Default spectator account driven by camera endpoints.
camera_player = "CameraBot"

# Optional exact CORS origin for a separately hosted browser control page, for example
# cors_origin = "http://127.0.0.1:8080". Leave empty for same-origin use only.
cors_origin = ""

# Server-side body-path teleports happen every N server ticks. Smaller values track
# entities more accurately; larger values reduce command/network work.
path_teleport_interval_ticks = 2
"#;

pub fn parse_config(text: &str) -> LivecamConfig {
    let mut config = LivecamConfig::default();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = unquote(value.trim());
        match key {
            "bind" if !value.is_empty() => config.bind = value,
            "token" => config.token = value,
            "camera_player" if valid_player_name(&value) => config.camera_player = value,
            "cors_origin" => {
                config.cors_origin = (!value.is_empty()).then_some(value);
            }
            "path_teleport_interval_ticks" => {
                if let Ok(interval) = value.parse::<u64>() {
                    config.path_teleport_interval_ticks = interval.clamp(1, 20);
                }
            }
            _ => {}
        }
    }
    config
}

fn unquote(value: &str) -> String {
    let value = value
        .split_once(" #")
        .map_or(value, |(before, _)| before)
        .trim();
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        value[1..value.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else if value.len() >= 2 && value.starts_with('\'') && value.ends_with('\'') {
        value[1..value.len() - 1].to_owned()
    } else {
        value.to_owned()
    }
}

pub(crate) fn valid_player_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 16
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_control_config() {
        let config = parse_config(
            r#"
bind = "0.0.0.0:9000"
token = "0123456789abcdef"
camera_player = "VillageCam"
cors_origin = "http://127.0.0.1:8080"
path_teleport_interval_ticks = 5
"#,
        );
        assert_eq!(config.bind, "0.0.0.0:9000");
        assert_eq!(config.camera_player, "VillageCam");
        assert_eq!(config.cors_origin.as_deref(), Some("http://127.0.0.1:8080"));
        assert_eq!(config.path_teleport_interval_ticks, 5);
        assert!(config.enabled());
    }

    #[test]
    fn parses_single_quoted_token() {
        let config = parse_config("token = '0123456789abcdef'\n");
        assert_eq!(config.token, "0123456789abcdef");
        assert!(config.enabled());
    }

    #[test]
    fn single_quoted_strings_are_literal() {
        let config = parse_config("token = 'a\\nb\\\\c'\n");
        assert_eq!(config.token, r"a\nb\\c");

        let config = parse_config("token = '0123456789abcdef\n");
        assert_eq!(config.token, "'0123456789abcdef");
    }

    #[test]
    fn double_quoted_strings_keep_existing_escape_behavior() {
        let config = parse_config(r#"token = "0123456789abcdef""#);
        assert_eq!(config.token, "0123456789abcdef");
        assert!(config.enabled());

        let config = parse_config(r#"cors_origin = "a\"b\\c""#);
        assert_eq!(config.cors_origin.as_deref(), Some(r#"a"b\c"#));
    }

    #[test]
    fn default_token_disables_the_listener() {
        assert!(!LivecamConfig::default().enabled());
    }
}
