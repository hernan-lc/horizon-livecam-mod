const DEFAULT_PATH_TELEPORT_INTERVAL_TICKS: u64 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LivecamConfig {
    pub bind: String,
    pub token: String,
    pub camera_agent_token: String,
    pub allow_world_commands: bool,
    pub allow_camera_player_commands: bool,
    pub pilot_revision: u64,
    pub camera_player: String,
    pub cors_origin: Option<String>,
    pub path_teleport_interval_ticks: u64,
}

impl Default for LivecamConfig {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8765".to_owned(),
            token: "change-me".to_owned(),
            camera_agent_token: String::new(),
            allow_world_commands: false,
            allow_camera_player_commands: false,
            pilot_revision: 0,
            camera_player: "CameraBot".to_owned(),
            cors_origin: None,
            path_teleport_interval_ticks: DEFAULT_PATH_TELEPORT_INTERVAL_TICKS,
        }
    }
}

impl LivecamConfig {
    pub fn loopback_configured(&self) -> bool {
        self.bind
            .parse::<std::net::SocketAddr>()
            .is_ok_and(|addr| addr.ip().is_loopback())
    }

    pub fn scoped_camera_enabled(&self) -> bool {
        self.enabled()
            && self.loopback_configured()
            && (32..=128).contains(&self.camera_agent_token.len())
            && self.camera_agent_token != self.token
            && self
                .camera_agent_token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    }

    pub fn enabled(&self) -> bool {
        !self.token.is_empty() && self.token != "change-me" && self.token.len() >= 16
    }
}

pub const DEFAULT_CONFIG: &str = r#"# Livecam server control plane.
# The listener stays disabled until token is replaced by a secret of at least 16 characters.
bind = "127.0.0.1:8765"
token = "change-me"

# Optional scoped camera credential for a local CLI/agent, never the owner token.
# Generate with: openssl rand -hex 32. Requires a numeric loopback bind.
camera_agent_token = ""

# Owner-only and loopback-only. Keep these off until a trusted operator needs them.
allow_world_commands = false
allow_camera_player_commands = false

# Default spectator account driven by camera endpoints.
camera_player = "CameraBot"

# Optional exact CORS origin for a separately hosted browser control page, for example
# cors_origin = "http://127.0.0.1:8080". Leave empty for same-origin use only.
cors_origin = ""

# Server-side body-path teleports happen every N server ticks. Increase this
# if you need to reduce teleport traffic; this can make motion less smooth.
path_teleport_interval_ticks = 1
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
            "camera_agent_token" => config.camera_agent_token = value,
            "allow_world_commands" => config.allow_world_commands = value == "true",
            "allow_camera_player_commands" => config.allow_camera_player_commands = value == "true",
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

fn strip_comment(value: &str) -> &str {
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut escaped = false;

    for (index, ch) in value.char_indices() {
        if in_double_quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double_quote = false;
            }
        } else if in_single_quote {
            if ch == '\'' {
                in_single_quote = false;
            }
        } else {
            match ch {
                '"' => in_double_quote = true,
                '\'' => in_single_quote = true,
                '#' => return &value[..index],
                _ => {}
            }
        }
    }
    value
}

fn unquote(value: &str) -> String {
    let value = strip_comment(value).trim();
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
    fn documented_path_cadence_matches_runtime_default() {
        assert_eq!(parse_config(DEFAULT_CONFIG), LivecamConfig::default());
        assert_eq!(LivecamConfig::default().path_teleport_interval_ticks, 1);
    }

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
    fn hash_inside_quotes_is_preserved_and_outside_starts_comment() {
        let config = parse_config("token = 'abc #def'\n");
        assert_eq!(config.token, "abc #def");

        let config = parse_config(r#"token = "abc #def""#);
        assert_eq!(config.token, "abc #def");

        let config = parse_config("token = 'abc #def' # comment\n");
        assert_eq!(config.token, "abc #def");

        let config = parse_config(r#"token = "abc #def" # comment"#);
        assert_eq!(config.token, "abc #def");

        let config = parse_config("token = abc # comment\n");
        assert_eq!(config.token, "abc");

        let config = parse_config("token = abc# comment\n");
        assert_eq!(config.token, "abc");
    }

    #[test]
    fn escaped_double_quotes_do_not_end_string_before_hash() {
        let config = parse_config(r#"token = "a\" #b" # comment"#);
        assert_eq!(config.token, r#"a" #b"#);

        let config = parse_config(r#"token = "a\\ #b" # comment"#);
        assert_eq!(config.token, r"a\ #b");
    }

    #[test]
    fn single_quotes_have_no_escapes_for_comment_stripping() {
        let config = parse_config(r"token = 'a\' # comment");
        assert_eq!(config.token, r"a\");

        let config = parse_config(r"token = 'a\ #b' # comment");
        assert_eq!(config.token, r"a\ #b");
    }

    #[test]
    fn default_token_disables_the_listener() {
        assert!(!LivecamConfig::default().enabled());
    }
}
