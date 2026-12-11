//! Std-only HTTP control plane. Worker threads never touch the game host:
//! mutating requests are enqueued and executed on the server thread in
//! `server_tick` (see `host_ops`), then answered through an mpsc reply.

use crate::state::{self, CommandAction, MAX_DURATION_MS, MAX_PATH_POINTS, PathPoint};
use crate::{config::LivecamConfig, operator, pilot};
use mod_api::serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = 256 * 1024;
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// Total budget for reading one whole request (request line, headers, and
/// body). Unlike a per-read/socket inactivity timeout, this deadline does
/// not restart when a byte arrives, so a client trickling bytes cannot hold
/// a connection slot beyond it.
pub const TOTAL_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Maximum number of connections handled concurrently. Connections opened
/// while this many handlers are already running are closed immediately,
/// before authentication or any request handling, without spawning a thread.
pub const MAX_CONCURRENT_CONNECTIONS: usize = 32;
const BIND_RETRY_TICKS: u64 = 100;

pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

pub struct Response {
    pub status: u16,
    pub content_type: String,
    pub body: String,
    pub cors_origin: Option<String>,
    pub extra_headers: Vec<(String, String)>,
}

impl Response {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json".to_owned(),
            body: value.to_string(),
            cors_origin: None,
            extra_headers: Vec::new(),
        }
    }

    fn error(status: u16, message: impl Into<String>) -> Self {
        Self::json(status, json!({ "error": message.into() }))
    }
}

// ---------------------------------------------------------------------------
// Pure HTTP helpers (unit-tested without sockets)
// ---------------------------------------------------------------------------

pub fn parse_request_line(line: &str) -> Result<(String, String, String), String> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() != 3 {
        return Err("request line must be: METHOD PATH VERSION".to_owned());
    }
    let (method, path, version) = (parts[0], parts[1], parts[2]);
    if method.is_empty() || !method.chars().all(|c| c.is_ascii_alphabetic() || c == '-') {
        return Err("invalid method".to_owned());
    }
    if !path.starts_with('/') {
        return Err("path must start with /".to_owned());
    }
    if !version.starts_with("HTTP/") {
        return Err("invalid HTTP version".to_owned());
    }
    Ok((method.to_owned(), path.to_owned(), version.to_owned()))
}

/// Parse raw header lines into (lowercased-name, trimmed-value) pairs.
pub fn parse_headers(lines: &[String]) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    for line in lines {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
        }
    }
    headers
}

pub fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

pub fn is_authorized(headers: &[(String, String)], token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let Some(value) = header_value(headers, "authorization") else {
        return false;
    };
    let Some((scheme, presented)) = value.trim().split_once(char::is_whitespace) else {
        return false;
    };
    scheme.eq_ignore_ascii_case("bearer") && presented.trim() == token
}

/// Clickjacking/security headers sent only on the HTML control-panel
/// response (`GET /`), never on `/v1/*` API/auth responses. `DENY` stops
/// other sites framing the panel (with the bearer-token field); it does
/// not restrict the panel framing the external viewer — that viewer is
/// governed by its own response headers.
///
/// The Vue panel is served as external same-origin assets
/// (`/assets/app.js`, `/assets/app.css`) rather than one inlined
/// document, so `script-src`/`style-src` are pinned to `'self'` with no
/// `'unsafe-inline'`: the tightest policy that still runs the built app
/// (its templates avoid inline `style` attributes and the production
/// Vue bundle needs no `eval`; dynamic layout widths and the bundled
/// driver.js tour are positioned only through CSSOM style properties,
/// which `'self'` without `'unsafe-inline'` still allows). It also pins: nothing loads by default
/// (`default-src 'none'` on its own — `'none'` beside any other source
/// is invalid and ignored), fetches stay same-origin (`/v1/*`), no
/// objects/base-URI changes/form posts/workers, and framing the panel
/// is denied (`frame-ancestors 'none'`, belt-and-braces with
/// `X-Frame-Options`). `frame-src http: https:` stays broad because
/// the viewer URL is operator-entered; `child-src` is its legacy
/// fallback. The scout-export download (`downloadExport` in
/// `web/src/composables/useCockpit.ts`) clicks a top-level
/// `<a download>` at a `blob:` object URL; a download activation is
/// not a CSP-gated fetch/navigation, and the panel cannot be framed
/// for Firefox's in-frame `frame-src` download quirk to apply, so it
/// needs no `blob:` allowance. `media-src blob:` allows only playback
/// of local recorded takes through their object URLs, not remote video.
pub const PANEL_X_FRAME_OPTIONS: &str = "DENY";
pub const PANEL_CONTENT_SECURITY_POLICY: &str = "default-src 'none'; \
    script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src blob:; font-src 'self'; \
    connect-src 'self'; frame-src http: https:; child-src http: https:; worker-src 'none'; \
    object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Stable routes of the built Vue panel assets (see `web/vite.config.ts`).
pub const PANEL_JS_ROUTE: &str = "/assets/app.js";
pub const PANEL_CSS_ROUTE: &str = "/assets/app.css";
pub const PANEL_JS_CONTENT_TYPE: &str = "text/javascript; charset=utf-8";
pub const PANEL_CSS_CONTENT_TYPE: &str = "text/css; charset=utf-8";

/// Browsers automatically request `/favicon.ico` for every page; the
/// `.svg` spelling is handled the same way for completeness. Both are
/// answered with an empty 204 (see `dispatch_inner`).
pub const FAVICON_ICO_ROUTE: &str = "/favicon.ico";
pub const FAVICON_SVG_ROUTE: &str = "/favicon.svg";

fn panel_security_headers() -> Vec<(String, String)> {
    vec![
        (
            "X-Frame-Options".to_owned(),
            PANEL_X_FRAME_OPTIONS.to_owned(),
        ),
        (
            "Content-Security-Policy".to_owned(),
            PANEL_CONTENT_SECURITY_POLICY.to_owned(),
        ),
        ("X-Content-Type-Options".to_owned(), "nosniff".to_owned()),
        // Unhashed asset names must be revalidated after an upgrade.
        ("Cache-Control".to_owned(), "no-cache".to_owned()),
    ]
}

/// Headers for the panel's JS/CSS subresources: sniffing protection and
/// revalidation only. The document CSP on `GET /` is what governs how
/// the panel may load them; `/v1/*` responses carry none of this.
fn panel_asset_headers() -> Vec<(String, String)> {
    vec![
        ("X-Content-Type-Options".to_owned(), "nosniff".to_owned()),
        ("Cache-Control".to_owned(), "no-cache".to_owned()),
    ]
}

/// The exact configured CORS origin, echoed only on an exact Origin match.
pub fn cors_allow_origin(origin: Option<&str>, configured: &Option<String>) -> Option<String> {
    let configured = configured.as_ref()?;
    match origin {
        Some(origin) if origin == configured => Some(configured.clone()),
        _ => None,
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        409 => "Conflict",
        408 => "Request Timeout",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

pub fn build_response(response: &Response) -> Vec<u8> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status,
        reason_phrase(response.status),
        response.content_type,
        response.body.len()
    );
    if let Some(origin) = &response.cors_origin {
        head.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
        head.push_str("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
        head.push_str("Access-Control-Allow-Headers: Authorization, Content-Type\r\n");
        head.push_str("Access-Control-Max-Age: 600\r\n");
        head.push_str("Vary: Origin\r\n");
    }
    for (name, value) in &response.extra_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut bytes = head.into_bytes();
    bytes.extend_from_slice(response.body.as_bytes());
    bytes
}

// Block coordinate -> chunk coordinate (floor division, so -1 -> -1).
pub fn block_to_chunk(value: f64) -> Result<i32, String> {
    if !value.is_finite() {
        return Err("coordinate must be finite".to_owned());
    }
    let chunk = (value / 16.0).floor();
    if chunk < -1_875_000.0 || chunk > 1_875_000.0 {
        return Err("coordinate out of chunk range".to_owned());
    }
    Ok(chunk as i32)
}

// ---------------------------------------------------------------------------
// JSON body validation -> queued commands
// ---------------------------------------------------------------------------

fn as_object(value: &Value) -> Result<&Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| "JSON body must be an object".to_owned())
}

fn opt_player(obj: &Map<String, Value>) -> Result<Option<String>, String> {
    match obj.get("player") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(name)) => {
            let name = name.trim();
            let valid = !name.is_empty()
                && name.len() <= 64
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
            if valid {
                Ok(Some(name.to_owned()))
            } else {
                Err("player must be a valid player name".to_owned())
            }
        }
        Some(_) => Err("player must be a string".to_owned()),
    }
}

fn req_f64(obj: &Map<String, Value>, key: &str) -> Result<f64, String> {
    let value = obj
        .get(key)
        .ok_or_else(|| format!("missing required field: {key}"))?
        .as_f64()
        .ok_or_else(|| format!("field {key} must be a number"))?;
    if !value.is_finite() {
        return Err(format!("field {key} must be finite"));
    }
    Ok(value)
}

fn opt_f64(obj: &Map<String, Value>, key: &str) -> Result<Option<f64>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let number = value
                .as_f64()
                .ok_or_else(|| format!("field {key} must be a number"))?;
            if !number.is_finite() {
                return Err(format!("field {key} must be finite"));
            }
            Ok(Some(number))
        }
    }
}

fn check_coord(value: f64, key: &str, limit: f64) -> Result<f64, String> {
    if value.abs() > limit {
        return Err(format!("field {key} out of range"));
    }
    Ok(value)
}

fn opt_yaw_pitch(obj: &Map<String, Value>) -> Result<(Option<f32>, Option<f32>), String> {
    let yaw = opt_f64(obj, "yaw")?;
    let pitch = opt_f64(obj, "pitch")?;
    if let Some(pitch) = pitch
        && !(-90.0..=90.0).contains(&pitch)
    {
        return Err("pitch must be within -90..=90".to_owned());
    }
    let yaw = yaw.map(|v| {
        if v.is_finite() && v.abs() <= 1.0e9 {
            v as f32
        } else {
            f32::NAN
        }
    });
    if yaw.is_some_and(|v| !v.is_finite()) {
        return Err("yaw out of range".to_owned());
    }
    Ok((yaw, pitch.map(|v| v as f32)))
}

fn opt_bool(obj: &Map<String, Value>, key: &str, default: bool) -> Result<bool, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(v)) => Ok(*v),
        Some(_) => Err(format!("field {key} must be a boolean")),
    }
}

fn integer_value(value: &Value) -> Option<i64> {
    if let Some(v) = value.as_i64() {
        return Some(v);
    }
    if let Some(v) = value.as_u64() {
        return i64::try_from(v).ok();
    }
    let f = value.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f >= i64::MIN as f64 && f <= i64::MAX as f64 {
        Some(f as i64)
    } else {
        None
    }
}

fn req_int(obj: &Map<String, Value>, key: &str, min: i64, max: i64) -> Result<i64, String> {
    let value = obj
        .get(key)
        .ok_or_else(|| format!("missing required field: {key}"))?;
    let number = integer_value(value).ok_or_else(|| format!("field {key} must be an integer"))?;
    if !(min..=max).contains(&number) {
        return Err(format!("field {key} must be within {min}..={max}"));
    }
    Ok(number)
}

fn opt_int(obj: &Map<String, Value>, key: &str, min: i64, max: i64) -> Result<Option<i64>, String> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => Ok(Some(req_int(obj, key, min, max)?)),
    }
}

fn req_tick_rate(obj: &Map<String, Value>) -> Result<u32, String> {
    Ok(req_int(obj, "tick_rate", 1, 10_000)? as u32)
}

fn req_duration_ms(obj: &Map<String, Value>, key: &str) -> Result<u64, String> {
    let value = req_int(obj, key, 1, MAX_DURATION_MS as i64)?;
    Ok(value as u64)
}

fn parse_points(value: &Value) -> Result<Vec<PathPoint>, String> {
    let array = value
        .as_array()
        .ok_or_else(|| "points must be an array of [x,y,z,yaw,pitch]".to_owned())?;
    if array.is_empty() {
        return Err("points must not be empty".to_owned());
    }
    if array.len() > MAX_PATH_POINTS {
        return Err(format!("points exceeds maximum of {MAX_PATH_POINTS}"));
    }
    let mut points = Vec::with_capacity(array.len());
    for (index, item) in array.iter().enumerate() {
        let components = item
            .as_array()
            .ok_or_else(|| format!("points[{index}] must be [x,y,z,yaw,pitch]"))?;
        if components.len() != 5 {
            return Err(format!("points[{index}] must have exactly 5 numbers"));
        }
        let numbers: Vec<f64> = components
            .iter()
            .map(|c| c.as_f64())
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| format!("points[{index}] must contain only numbers"))?;
        if numbers.iter().any(|n| !n.is_finite()) {
            return Err(format!("points[{index}] must be finite"));
        }
        let [x, y, z, yaw, pitch] = [numbers[0], numbers[1], numbers[2], numbers[3], numbers[4]];
        check_coord(x, "x", 100_000_000.0)?;
        check_coord(y, "y", 100_000.0)?;
        check_coord(z, "z", 100_000_000.0)?;
        if !(-90.0..=90.0).contains(&pitch) {
            return Err(format!("points[{index}] pitch must be within -90..=90"));
        }
        if yaw.abs() > 1.0e9 {
            return Err(format!("points[{index}] yaw out of range"));
        }
        points.push(PathPoint {
            x,
            y,
            z,
            yaw: yaw as f32,
            pitch: pitch as f32,
        });
    }
    Ok(points)
}

fn parse_json_body(body: &[u8]) -> Result<Value, String> {
    if body.is_empty() {
        return Err("request body must be JSON".to_owned());
    }
    mod_api::serde_json::from_slice(body).map_err(|e| format!("invalid JSON body: {e}"))
}

fn parse_json_body_or_empty(body: &[u8]) -> Result<Value, String> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(json!({}));
    }
    parse_json_body(body)
}

pub fn teleport_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    let (yaw, pitch) = opt_yaw_pitch(obj)?;
    Ok(CommandAction::Teleport {
        player: opt_player(obj)?,
        position: [
            check_coord(req_f64(obj, "x")?, "x", 100_000_000.0)?,
            check_coord(req_f64(obj, "y")?, "y", 100_000.0)?,
            check_coord(req_f64(obj, "z")?, "z", 100_000_000.0)?,
        ],
        yaw,
        pitch,
    })
}

pub fn view_center_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    let player = opt_player(obj)?;
    if opt_bool(obj, "off", false)? {
        return Ok(CommandAction::ViewCenter {
            player,
            center: None,
        });
    }
    let x = req_f64(obj, "x")?;
    let z = req_f64(obj, "z")?;
    Ok(CommandAction::ViewCenter {
        player,
        center: Some((block_to_chunk(x)?, block_to_chunk(z)?)),
    })
}

pub fn chunk_area_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    let player = opt_player(obj)?;
    if opt_bool(obj, "off", false)? {
        return Ok(CommandAction::ChunkArea {
            player,
            center: None,
            radius: 0,
            ticking: false,
        });
    }
    let x = req_f64(obj, "x")?;
    let z = req_f64(obj, "z")?;
    let radius = req_int(obj, "radius", 0, 32)? as u32;
    Ok(CommandAction::ChunkArea {
        player,
        center: Some((block_to_chunk(x)?, block_to_chunk(z)?)),
        radius,
        ticking: opt_bool(obj, "ticking", false)?,
    })
}

pub fn path_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    let points_value = obj
        .get("points")
        .ok_or_else(|| "missing required field: points".to_owned())?;
    let points = parse_points(points_value)?;
    if points.len() < 2 {
        return Err("points must contain at least 2 points".to_owned());
    }
    Ok(CommandAction::PathStart {
        player: opt_player(obj)?,
        points,
        duration_ms: req_duration_ms(obj, "duration_ms")?,
    })
}

pub fn camera_stop_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    Ok(CommandAction::CameraStop {
        player: opt_player(obj)?,
    })
}

pub fn tick_rate_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    // Accept both {"rate": N} (documented) and {"tick_rate": N}.
    let rate = match obj.get("rate") {
        Some(_) => req_int(obj, "rate", 1, 10_000)? as u32,
        None => req_tick_rate(obj)?,
    };
    Ok(CommandAction::TickRate { rate })
}

pub fn timelapse_start_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    let player = opt_player(obj)?;
    let tick_rate = req_tick_rate(obj)?;
    let (yaw, pitch) = opt_yaw_pitch(obj)?;
    let mut points = Vec::new();
    let mut duration_ms = 0u64;
    if let Some(points_value) = obj.get("points")
        && !points_value.is_null()
    {
        let parsed = parse_points(points_value)?;
        if parsed.len() == 1 {
            return Err("points must contain at least 2 points".to_owned());
        }
        points = parsed;
        duration_ms = match opt_int(obj, "duration_ms", 1, MAX_DURATION_MS as i64)? {
            Some(v) => v as u64,
            None => {
                return Err("duration_ms is required when points are given".to_owned());
            }
        };
    }
    let position = if points.is_empty()
        || obj.contains_key("x")
        || obj.contains_key("y")
        || obj.contains_key("z")
    {
        [
            check_coord(req_f64(obj, "x")?, "x", 100_000_000.0)?,
            check_coord(req_f64(obj, "y")?, "y", 100_000.0)?,
            check_coord(req_f64(obj, "z")?, "z", 100_000_000.0)?,
        ]
    } else {
        points[0].position()
    };
    Ok(CommandAction::TimelapseStart {
        player,
        position,
        yaw,
        pitch,
        points,
        duration_ms,
        tick_rate,
    })
}

pub fn timelapse_stop_action(value: &Value) -> Result<CommandAction, String> {
    let obj = as_object(value)?;
    Ok(CommandAction::TimelapseStop {
        player: opt_player(obj)?,
    })
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

fn enqueue_and_wait(action: CommandAction) -> Response {
    match state::enqueue(action) {
        Err((status, message)) => Response::error(status, message),
        Ok(receiver) => match receiver.recv_timeout(COMMAND_TIMEOUT) {
            Ok((status, value)) => Response::json(status, value),
            Err(_) => Response::error(
                504,
                "timed out waiting for the next server tick; the command may still be applied",
            ),
        },
    }
}

fn post_route(path: &str, body: &[u8]) -> Option<Response> {
    // Stop endpoints accept an empty body ({}); the rest require JSON.
    let value = match path {
        "/v1/camera/stop" | "/v1/timelapse/stop" => parse_json_body_or_empty(body),
        "/v1/camera/teleport"
        | "/v1/camera/view-center"
        | "/v1/camera/chunk-area"
        | "/v1/camera/path"
        | "/v1/tick-rate"
        | "/v1/timelapse/start" => parse_json_body(body),
        _ => return None,
    };
    let action = match value {
        Ok(value) => match path {
            "/v1/camera/teleport" => teleport_action(&value),
            "/v1/camera/view-center" => view_center_action(&value),
            "/v1/camera/chunk-area" => chunk_area_action(&value),
            "/v1/camera/path" => path_action(&value),
            "/v1/camera/stop" => camera_stop_action(&value),
            "/v1/tick-rate" => tick_rate_action(&value),
            "/v1/timelapse/start" => timelapse_start_action(&value),
            "/v1/timelapse/stop" => timelapse_stop_action(&value),
            _ => return None,
        },
        Err(message) => Err(message),
    };
    match action {
        Ok(action) => Some(enqueue_and_wait(action)),
        Err(message) => Some(Response::error(400, message)),
    }
}

const POST_PATHS: [&str; 8] = [
    "/v1/camera/teleport",
    "/v1/camera/view-center",
    "/v1/camera/chunk-area",
    "/v1/camera/path",
    "/v1/camera/stop",
    "/v1/tick-rate",
    "/v1/timelapse/start",
    "/v1/timelapse/stop",
];

#[derive(Clone, Copy)]
struct Connection {
    peer: Option<SocketAddr>,
    local: Option<SocketAddr>,
}

impl Connection {
    fn is_loopback(self) -> bool {
        [self.peer, self.local]
            .into_iter()
            .all(|address| address.is_some_and(|address| address.ip().is_loopback()))
    }
}

fn dispatch(request: &HttpRequest, connection: Connection) -> Response {
    let config: LivecamConfig = state::read_config().clone();
    let route_path = request.path.split('?').next().unwrap_or(&request.path);
    if route_path == pilot::PATH {
        // No CORS headers even when the owner allowed another origin for the
        // legacy API. The built-in same-origin panel needs none.
        let mut response = parse_pilot_request(request, &config, connection)
            .map(|pilot| enqueue_and_wait(CommandAction::Pilot(pilot)))
            .unwrap_or_else(|response| response);
        response
            .extra_headers
            .push(("Cache-Control".to_owned(), "no-store".to_owned()));
        return response;
    }
    if route_path == operator::PATH {
        let mut response = dispatch_operator(request, &config, connection);
        response
            .extra_headers
            .push(("Cache-Control".to_owned(), "no-store".to_owned()));
        return response;
    }
    let mut response = dispatch_inner(request, route_path, &config);
    response.cors_origin = cors_allow_origin(
        header_value(&request.headers, "origin"),
        &config.cors_origin,
    );
    response
}

fn pilot_http_error(status: u16, code: &str, error: impl Into<String>) -> Response {
    Response::json(status, json!({ "code": code, "error": error.into() }))
}

fn parse_pilot_request(
    req: &HttpRequest,
    config: &LivecamConfig,
    connection: Connection,
) -> Result<pilot::Request, Response> {
    if !config.enabled() {
        return Err(pilot_http_error(
            503,
            "camera_listener_disabled",
            "listener is disabled",
        ));
    }
    // Normal owner grant is unaffected by the separate agent grant. A scoped
    // credential needs both the configured loopback listener and real TCP
    // loopback endpoints. Forwarding/tunneling this API is not supported.
    let owner = is_authorized(&req.headers, &config.token);
    if !owner {
        if !config.scoped_camera_enabled()
            || !is_authorized(&req.headers, &config.camera_agent_token)
        {
            let mut response = pilot_http_error(401, "camera_unauthorized", "unauthorized");
            response
                .extra_headers
                .push(("WWW-Authenticate".to_owned(), "Bearer".to_owned()));
            return Err(response);
        }
        if !connection.is_loopback() || forwarded_request(req) {
            return Err(pilot_http_error(
                403,
                "camera_loopback_required",
                "camera agent requires a direct loopback connection",
            ));
        }
    }
    let motion = match req.method.to_ascii_uppercase().as_str() {
        "GET" if req.body.is_empty() => None,
        "POST" if req.body.len() > pilot::MAX_BODY_BYTES => {
            return Err(pilot_http_error(
                413,
                "camera_body_too_large",
                "camera request body too large",
            ));
        }
        "POST" => {
            if !is_json_content(req) {
                return Err(pilot_http_error(
                    400,
                    "camera_invalid_pose",
                    "camera payload must be application/json",
                ));
            }
            Some(
                parse_json_body(&req.body)
                    .and_then(|value| pilot::parse_motion(&value))
                    .map_err(|error| pilot_http_error(400, "camera_invalid_pose", error))?,
            )
        }
        "GET" => {
            return Err(pilot_http_error(
                400,
                "camera_invalid_pose",
                "GET does not accept a body",
            ));
        }
        _ => {
            return Err(pilot_http_error(
                405,
                "camera_method_not_allowed",
                "method not allowed",
            ));
        }
    };
    Ok(pilot::Request::new(config.pilot_revision, motion))
}

fn dispatch_operator(
    request: &HttpRequest,
    config: &LivecamConfig,
    connection: Connection,
) -> Response {
    if !config.enabled() || !is_authorized(&request.headers, &config.token) {
        return pilot_http_error(401, "operator_unauthorized", "the owner token is required");
    }
    if !config.loopback_configured() || !connection.is_loopback() || forwarded_request(request) {
        return pilot_http_error(
            403,
            "operator_loopback_required",
            "operator controls require a direct loopback connection",
        );
    }
    match request.method.as_str() {
        "GET" if request.body.is_empty() => Response::json(
            200,
            json!({
                "ok": true,
                "world": config.allow_world_commands,
                "camera_player": config.allow_camera_player_commands,
            }),
        ),
        "POST" => {
            if request.body.len() > operator::MAX_BODY_BYTES {
                return pilot_http_error(413, "operator_body_too_large", "action body too large");
            }
            if !is_json_content(request) {
                return pilot_http_error(
                    400,
                    "operator_invalid_action",
                    "action payload must be application/json",
                );
            }
            let Ok(value) = parse_json_body(&request.body) else {
                return pilot_http_error(400, "operator_invalid_action", "invalid action JSON");
            };
            let Some(action) = operator::WorldAction::parse(&value) else {
                return pilot_http_error(
                    400,
                    "operator_invalid_action",
                    "unknown action or unexpected fields",
                );
            };
            if !action.permitted(
                config.allow_world_commands,
                config.allow_camera_player_commands,
            ) {
                return pilot_http_error(
                    403,
                    "operator_disabled",
                    "this action has not been enabled on the server",
                );
            }
            enqueue_and_wait(CommandAction::Operator(operator::Request::new(
                config.pilot_revision,
                action,
            )))
        }
        _ => pilot_http_error(405, "operator_method_not_allowed", "method not allowed"),
    }
}

fn forwarded_request(req: &HttpRequest) -> bool {
    req.headers.iter().any(|(name, _)| {
        matches!(
            name.as_str(),
            "forwarded" | "via" | "x-real-ip" | "cf-connecting-ip"
        ) || name.starts_with("x-forwarded-")
    })
}

fn is_json_content(req: &HttpRequest) -> bool {
    header_value(&req.headers, "content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
    })
}

fn dispatch_inner(request: &HttpRequest, route_path: &str, config: &LivecamConfig) -> Response {
    let method = request.method.to_ascii_uppercase();

    if method == "OPTIONS" {
        return Response {
            status: 204,
            content_type: "text/plain".to_owned(),
            body: String::new(),
            cors_origin: None,
            extra_headers: Vec::new(),
        };
    }

    if route_path == "/" || route_path == "/index.html" {
        if method != "GET" {
            return Response::error(405, "method not allowed");
        }
        return Response {
            status: 200,
            content_type: "text/html; charset=utf-8".to_owned(),
            body: control_panel_html(),
            cors_origin: None,
            extra_headers: panel_security_headers(),
        };
    }

    // Built Vue panel assets: same unauthenticated, same-origin serving
    // model as the HTML shell (they contain no token or secret), at the
    // stable unhashed routes the shell references.
    if route_path == PANEL_JS_ROUTE || route_path == PANEL_CSS_ROUTE {
        if method != "GET" {
            return Response::error(405, "method not allowed");
        }
        let (content_type, body) = if route_path == PANEL_JS_ROUTE {
            (PANEL_JS_CONTENT_TYPE, CONTROL_PANEL_JS)
        } else {
            (PANEL_CSS_CONTENT_TYPE, CONTROL_PANEL_CSS)
        };
        return Response {
            status: 200,
            content_type: content_type.to_owned(),
            body: body.to_owned(),
            cors_origin: None,
            extra_headers: panel_asset_headers(),
        };
    }

    // Browsers automatically request /favicon.ico; the generic 404 below
    // is logged by Chrome as a console error even though no icon is
    // required. Answer an empty 204 instead: successful, so the console
    // stays clean, and no icon (or external asset) is implied. Like the
    // panel assets above it is unauthenticated, carries no secret, and
    // reuses the asset headers (nosniff + revalidation) without adding
    // the document CSP or framing headers. Query strings were already
    // stripped from `route_path` in `dispatch`.
    if route_path == FAVICON_ICO_ROUTE || route_path == FAVICON_SVG_ROUTE {
        if method != "GET" {
            return Response::error(405, "method not allowed");
        }
        let content_type = if route_path == FAVICON_ICO_ROUTE {
            "image/x-icon"
        } else {
            "image/svg+xml"
        };
        return Response {
            status: 204,
            content_type: content_type.to_owned(),
            body: String::new(),
            cors_origin: None,
            extra_headers: panel_asset_headers(),
        };
    }

    if !route_path.starts_with("/v1/") && route_path != "/v1" {
        return Response::error(404, "not found");
    }

    if !config.enabled() {
        return Response::error(
            503,
            "listener disabled: set a token of at least 16 characters",
        );
    }
    if !is_authorized(&request.headers, &config.token) {
        let mut response = Response::error(401, "unauthorized");
        response
            .extra_headers
            .push(("WWW-Authenticate".to_owned(), "Bearer".to_owned()));
        return response;
    }

    match route_path {
        "/v1/status" => {
            if method != "GET" {
                return Response::error(405, "method not allowed");
            }
            let snapshot = state::read_snapshot().clone();
            let mut value = snapshot.to_json(state::SHARED.server_active.load(Ordering::SeqCst));
            if let Some(obj) = value.as_object_mut() {
                obj.insert(
                    "listener".to_owned(),
                    json!({ "bind": config.bind, "enabled": config.enabled() }),
                );
                obj.insert(
                    "camera_player".to_owned(),
                    Value::String(config.camera_player.clone()),
                );
                obj.insert(
                    "current_tick_rate".to_owned(),
                    json!(state::SHARED.current_tick_rate.load(Ordering::SeqCst)),
                );
                obj.insert(
                    "timelapse_player".to_owned(),
                    json!(state::timelapse_owner()),
                );
            }
            Response::json(200, value)
        }
        "/v1/players" => {
            if method != "GET" {
                return Response::error(405, "method not allowed");
            }
            let snapshot = state::read_snapshot().clone();
            Response::json(
                200,
                json!({
                    "ok": true,
                    "tick": snapshot.tick,
                    "players": snapshot.players.iter().map(|p| p.to_json()).collect::<Vec<_>>(),
                }),
            )
        }
        path if POST_PATHS.contains(&path) => {
            if method != "POST" {
                return Response::error(405, "method not allowed");
            }
            match post_route(path, &request.body) {
                Some(response) => response,
                None => Response::error(404, "not found"),
            }
        }
        _ => Response::error(404, "not found"),
    }
}

// ---------------------------------------------------------------------------
// Listener lifecycle
// ---------------------------------------------------------------------------

/// RAII slot for one in-flight connection. Dropping it (normal exit, early
/// return, or panic unwinding past the handler) frees the slot again, so the
/// concurrent-connection count cannot leak.
struct ConnectionGuard(Arc<AtomicUsize>);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Try to claim one connection slot without exceeding `max`. Returns `None`
/// when the limit is already reached; the caller then closes the connection
/// without spawning a handler thread.
fn try_acquire_connection(active: &Arc<AtomicUsize>, max: usize) -> Option<ConnectionGuard> {
    let mut current = active.load(Ordering::Acquire);
    loop {
        if current >= max {
            return None;
        }
        match active.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return Some(ConnectionGuard(Arc::clone(active))),
            Err(actual) => current = actual,
        }
    }
}

pub fn run_listener(listener: TcpListener, stop: Arc<AtomicBool>) {
    run_listener_with_limit(listener, stop, MAX_CONCURRENT_CONNECTIONS);
}

fn run_listener_with_limit(listener: TcpListener, stop: Arc<AtomicBool>, max: usize) {
    let _ = listener.set_nonblocking(true);
    let active = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                // Bound concurrent handlers before authentication: excess
                // connections are closed here (dropping `stream`) with no
                // thread spawned. The guard decrements when its handler
                // exits, including on panic; if spawning fails the closure
                // (and guard) is dropped, which frees the slot too and the
                // listener keeps accepting new connections.
                let Some(guard) = try_acquire_connection(&active, max) else {
                    continue;
                };
                let _ = thread::Builder::new()
                    .name("livecam-http".to_owned())
                    .spawn(move || {
                        let _guard = guard;
                        let _ = catch_unwind(AssertUnwindSafe(|| handle_conn(stream)));
                    });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn stop_slot(slot: state::ListenerSlot) {
    slot.stop.store(true, Ordering::SeqCst);
    let _ = slot.join.join();
}

/// Start, restart, or stop the listener to match the current config.
/// Called from the server thread (`server_started`, each `server_tick` end).
pub fn reconcile_listener() {
    let config = state::read_config().clone();
    let desired = state::SHARED.server_active.load(Ordering::SeqCst) && config.enabled();
    let mut slot_guard = state::lock_listener();
    let existing_bind = slot_guard.as_ref().map(|slot| slot.bind.clone());

    if !desired {
        if let Some(slot) = slot_guard.take() {
            drop(slot_guard);
            stop_slot(slot);
        }
        return;
    }
    if existing_bind.as_deref() == Some(config.bind.as_str()) {
        return;
    }
    // Throttle retries after a failed bind so a taken port does not spin.
    {
        let tick = state::SHARED.tick.load(Ordering::SeqCst);
        let failed = state::lock_last_failed_bind();
        if let Some((bind, failed_tick)) = failed.as_ref()
            && bind == &config.bind
            && tick.saturating_sub(*failed_tick) < BIND_RETRY_TICKS
        {
            return;
        }
    }
    if let Some(slot) = slot_guard.take() {
        drop(slot_guard);
        stop_slot(slot);
        slot_guard = state::lock_listener();
    }
    match TcpListener::bind(&config.bind) {
        Ok(listener) => {
            let stop = Arc::new(AtomicBool::new(false));
            let thread_stop = Arc::clone(&stop);
            let bind = config.bind.clone();
            match thread::Builder::new()
                .name("livecam-listener".to_owned())
                .spawn(move || run_listener(listener, thread_stop))
            {
                Ok(join) => {
                    *slot_guard = Some(state::ListenerSlot { bind, stop, join });
                    *state::lock_last_failed_bind() = None;
                }
                Err(error) => {
                    eprintln!("livecam: failed to spawn HTTP listener thread: {error}");
                }
            }
        }
        Err(error) => {
            let tick = state::SHARED.tick.load(Ordering::SeqCst);
            *state::lock_last_failed_bind() = Some((config.bind.clone(), tick));
            state::set_last_error(format!(
                "livecam HTTP bind to {} failed: {error}",
                config.bind
            ));
            eprintln!("livecam: HTTP bind to {} failed: {error}", config.bind);
        }
    }
}

pub fn stop_listener() {
    let slot = state::lock_listener().take();
    if let Some(slot) = slot {
        stop_slot(slot);
    }
    *state::lock_last_failed_bind() = None;
}

// ---------------------------------------------------------------------------
// Connection handling
// ---------------------------------------------------------------------------

/// Remaining time before `deadline`, or 408 once it has passed. Every read
/// step of a request checks this against the same deadline.
fn remaining_until(deadline: Instant) -> Result<Duration, u16> {
    let now = Instant::now();
    if now >= deadline {
        Err(408)
    } else {
        Ok(deadline - now)
    }
}

/// Socket reader that re-arms the socket timeout to the time left until the
/// total request deadline before every blocking read. A trickling client
/// therefore wakes the handler at the deadline instead of extending the
/// per-read timeout indefinitely.
struct DeadlineReader {
    stream: TcpStream,
    deadline: Instant,
}

impl Read for DeadlineReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let remaining = remaining_until(self.deadline).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "total request read deadline exceeded",
            )
        })?;
        self.stream.set_read_timeout(Some(remaining))?;
        self.stream.read(buf)
    }
}

fn request_read_error_message(status: u16) -> &'static str {
    match status {
        408 => "request timed out",
        413 => "request body too large",
        431 => "request header too large",
        _ => "bad request",
    }
}

/// Read one header line without ever accumulating more than
/// `MAX_HEADER_BYTES` in total. Bytes are moved from the reader's buffer in
/// bounded chunks and the limit is checked *before* each chunk is appended,
/// so an unterminated overlong line is rejected with 431 as soon as the
/// limit is crossed rather than after a newline (or EOF) finally arrives.
/// The shared `deadline` is also checked before every fill.
fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    total: &mut usize,
    deadline: Instant,
) -> Result<Option<String>, u16> {
    let mut line: Vec<u8> = Vec::new();
    let mut eof = false;
    loop {
        remaining_until(deadline)?;
        let mut chunk_len = 0usize;
        let mut found_newline = false;
        {
            let buf = match reader.fill_buf() {
                Ok(buf) => buf,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(if Instant::now() >= deadline { 408 } else { 400 }),
            };
            if buf.is_empty() {
                eof = true;
            } else {
                let (len, newline) = match buf.iter().position(|&b| b == b'\n') {
                    Some(pos) => (pos + 1, true),
                    None => (buf.len(), false),
                };
                if *total + line.len() + len > MAX_HEADER_BYTES {
                    return Err(431);
                }
                line.extend_from_slice(&buf[..len]);
                chunk_len = len;
                found_newline = newline;
            }
        }
        if eof {
            break;
        }
        reader.consume(chunk_len);
        if found_newline {
            break;
        }
    }
    if eof && line.is_empty() {
        return Ok(None);
    }
    *total += line.len();
    String::from_utf8(line).map(Some).map_err(|_| 400)
}

/// Read exactly `content_length` body bytes in a loop that re-checks the
/// total request deadline before every read, so a trickling body cannot
/// outlive the deadline either. (No single unbounded `read_exact`.)
fn read_body_bounded<R: Read>(
    reader: &mut R,
    content_length: usize,
    deadline: Instant,
) -> Result<Vec<u8>, u16> {
    if content_length > MAX_BODY_BYTES {
        return Err(413);
    }
    let mut body = vec![0u8; content_length];
    let mut filled = 0usize;
    while filled < content_length {
        remaining_until(deadline)?;
        match reader.read(&mut body[filled..]) {
            Ok(0) => return Err(400),
            Ok(read) => filled += read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(if Instant::now() >= deadline { 408 } else { 400 }),
        }
    }
    Ok(body)
}

fn handle_conn(stream: TcpStream) {
    handle_conn_with_deadline(stream, TOTAL_REQUEST_TIMEOUT);
}

fn handle_conn_with_deadline(mut stream: TcpStream, request_timeout: Duration) {
    // One total deadline covers the request line, headers, and body below.
    // `DeadlineReader` shrinks the socket read timeout to the time remaining
    // before it on every read, and the bounded readers re-check it before
    // every chunk, so arriving bytes never extend a connection's slot.
    let Some(deadline) = Instant::now().checked_add(request_timeout) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_nodelay(true);
    let Ok(read_half) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(DeadlineReader {
        stream: read_half,
        deadline,
    });
    let mut total = 0usize;

    let respond = |stream: &mut TcpStream, response: Response| {
        let _ = stream.write_all(&build_response(&response));
        let _ = stream.flush();
    };

    let first_line = match read_line_bounded(&mut reader, &mut total, deadline) {
        Ok(Some(line)) => line,
        Ok(None) => return,
        Err(status) => {
            respond(
                &mut stream,
                Response::error(status, request_read_error_message(status)),
            );
            return;
        }
    };
    let (method, path, _version) = match parse_request_line(&first_line) {
        Ok(parsed) => parsed,
        Err(message) => {
            respond(&mut stream, Response::error(400, message));
            return;
        }
    };

    let mut raw_headers: Vec<String> = Vec::new();
    loop {
        match read_line_bounded(&mut reader, &mut total, deadline) {
            Ok(Some(line)) => {
                if line == "\r\n" || line == "\n" || line.trim().is_empty() {
                    break;
                }
                raw_headers.push(line);
                if raw_headers.len() > 100 {
                    respond(&mut stream, Response::error(431, "too many headers"));
                    return;
                }
            }
            Ok(None) => break,
            Err(status) => {
                respond(
                    &mut stream,
                    Response::error(status, request_read_error_message(status)),
                );
                return;
            }
        }
    }
    let headers = parse_headers(&raw_headers);

    let content_length = match header_value(&headers, "content-length") {
        None => 0usize,
        Some(value) => match value.trim().parse::<usize>() {
            Ok(len) => len,
            Err(_) => {
                respond(&mut stream, Response::error(400, "invalid Content-Length"));
                return;
            }
        },
    };
    if content_length > MAX_BODY_BYTES {
        respond(&mut stream, Response::error(413, "request body too large"));
        return;
    }
    let body = match read_body_bounded(&mut reader, content_length, deadline) {
        Ok(body) => body,
        Err(status) => {
            respond(
                &mut stream,
                Response::error(status, request_read_error_message(status)),
            );
            return;
        }
    };

    let request = HttpRequest {
        method,
        path,
        headers,
        body,
    };
    let response = dispatch(
        &request,
        Connection {
            peer: stream.peer_addr().ok(),
            local: stream.local_addr().ok(),
        },
    );
    respond(&mut stream, response);
}

/// Built control-panel assets (HTML shell, JS, CSS), generated from the
/// Vite build in `web/dist/` into a plain `.rs` module. Horizon's
/// native-build staging copies Rust sources but not adjacent build
/// outputs, so the compiled mod must come from these raw-string
/// constants, never from adjacent-file inclusion. Regenerate with
/// `bun run build:web && bun run tools/generate_control_panel_inlined.ts`
/// after changing `web/` (see `src/control_panel_inlined.rs`).
pub use crate::control_panel_inlined::{CONTROL_PANEL, CONTROL_PANEL_CSS, CONTROL_PANEL_JS};

/// The served control-panel HTML shell (loads `/assets/app.js|css`).
pub fn control_panel_html() -> String {
    CONTROL_PANEL.to_owned()
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// Reader that yields a single byte per `read`, like a trickling client.
    struct DripReader {
        data: Vec<u8>,
        pos: usize,
    }

    impl Read for DripReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos >= self.data.len() || buf.is_empty() {
                return Ok(0);
            }
            buf[0] = self.data[self.pos];
            self.pos += 1;
            Ok(1)
        }
    }

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn parses_request_line_and_headers() {
        let (method, path, version) =
            parse_request_line("POST /v1/camera/teleport HTTP/1.1\r\n").unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/camera/teleport");
        assert_eq!(version, "HTTP/1.1");
        assert!(parse_request_line("garbage").is_err());
        let parsed = parse_headers(&[
            "Authorization: Bearer abc\r\n".to_owned(),
            "content-type: application/json".to_owned(),
            "junk line".to_owned(),
        ]);
        assert_eq!(header_value(&parsed, "AUTHORIZATION"), Some("Bearer abc"));
        assert_eq!(
            header_value(&parsed, "Content-Type"),
            Some("application/json")
        );
    }

    #[test]
    fn authorization_requires_exact_bearer_token() {
        let token = "0123456789abcdef-token";
        assert!(is_authorized(
            &headers(&[("authorization", "Bearer 0123456789abcdef-token")]),
            token
        ));
        assert!(is_authorized(
            &headers(&[("authorization", "bearer 0123456789abcdef-token")]),
            token
        ));
        assert!(!is_authorized(
            &headers(&[("authorization", "Bearer wrong")]),
            token
        ));
        assert!(!is_authorized(&headers(&[]), token));
        assert!(!is_authorized(
            &headers(&[("authorization", "0123456789abcdef-token")]),
            token
        ));
    }

    #[test]
    fn cors_only_echoes_exact_configured_origin() {
        let configured = Some("http://127.0.0.1:8080".to_owned());
        assert_eq!(
            cors_allow_origin(Some("http://127.0.0.1:8080"), &configured).as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(
            cors_allow_origin(Some("http://evil.example"), &configured),
            None
        );
        assert_eq!(cors_allow_origin(None, &configured), None);
        assert_eq!(
            cors_allow_origin(Some("http://127.0.0.1:8080"), &None),
            None
        );
    }

    #[test]
    fn panel_security_headers_deny_framing_without_weakening_api_responses() {
        let headers = panel_security_headers();
        assert_eq!(header_value(&headers, "x-frame-options"), Some("DENY"));
        assert_eq!(
            header_value(&headers, "x-content-type-options"),
            Some("nosniff")
        );
        let csp = header_value(&headers, "content-security-policy").expect("panel CSP header");
        // Clickjacking: nobody may frame the panel.
        assert!(csp.contains("frame-ancestors 'none'"), "{csp}");
        // JS/CSS are external same-origin assets now: no inline script or
        // style is allowed by the panel CSP.
        assert!(csp.contains("script-src 'self'"), "{csp}");
        assert!(csp.contains("style-src 'self'"), "{csp}");
        assert!(!csp.contains("'unsafe-inline'"), "{csp}");
        assert!(!csp.contains("'unsafe-eval'"), "{csp}");
        // Fetches stay same-origin; the operator-entered external viewer
        // (http/https) may still be framed by the panel itself.
        assert!(csp.contains("connect-src 'self'"), "{csp}");
        assert!(csp.contains("frame-src http: https:"), "{csp}");
        assert!(csp.contains("object-src 'none'"), "{csp}");
        // `'none'` must be the only source in `default-src` (beside
        // another source Chrome ignores it and warns). The export
        // download clicks a top-level `<a download>` at a `blob:` URL,
        // which no fetch directive gates, so no `blob:` allowance is
        // added to `default-src`/`frame-src`. Take playback only allows local
        // object URLs, not remote video or any network fetch.
        assert_eq!(
            csp.split(';')
                .map(str::trim)
                .find(|rule| rule.starts_with("media-src ")),
            Some("media-src blob:")
        );
        assert!(csp.contains("default-src 'none';"), "{csp}");
        assert!(!csp.contains("default-src 'none' blob:"), "{csp}");
        assert!(csp.contains("frame-src http: https:;"), "{csp}");
        assert!(csp.contains("img-src 'self' blob:"), "{csp}");

        // Panel-only: a built API/auth response carries none of these,
        // so /v1 behaviour (exact bearer auth, exact-origin CORS) is
        // unchanged by the panel headers.
        let api = String::from_utf8(build_response(&Response::error(401, "unauthorized"))).unwrap();
        assert!(!api.contains("X-Frame-Options"), "{api}");
        assert!(!api.contains("Content-Security-Policy"), "{api}");
        assert!(!api.contains("DENY"), "{api}");
    }

    #[test]
    fn response_never_contains_the_token() {
        let mut response = Response::error(401, "unauthorized");
        response.cors_origin = Some("http://127.0.0.1:8080".to_owned());
        let text = String::from_utf8(build_response(&response)).unwrap();
        assert!(text.starts_with("HTTP/1.1 401 Unauthorized"));
        assert!(text.contains("Access-Control-Allow-Origin: http://127.0.0.1:8080"));
        assert!(text.contains("Connection: close"));
        assert!(!CONTROL_PANEL.contains("0123456789abcdef"));
        assert!(!CONTROL_PANEL_JS.contains("0123456789abcdef"));
        assert!(!CONTROL_PANEL_CSS.contains("0123456789abcdef"));
        assert!(!control_panel_html().contains("0123456789abcdef"));
    }

    #[test]
    fn panel_asset_headers_prevent_sniffing_without_panel_csp() {
        let headers = panel_asset_headers();
        assert_eq!(
            header_value(&headers, "x-content-type-options"),
            Some("nosniff")
        );
        assert_eq!(header_value(&headers, "cache-control"), Some("no-cache"));
        // The document CSP belongs on `GET /`, not on subresources, and
        // never on `/v1/*` (covered by the API-response assertions above).
        assert_eq!(header_value(&headers, "content-security-policy"), None);
        assert_eq!(header_value(&headers, "x-frame-options"), None);
    }

    #[test]
    fn favicon_is_empty_204_without_auth_or_security_leak() {
        let mut config = LivecamConfig::default();
        config.token = "0123456789abcdef-favicon-secret".to_owned();
        config.cors_origin = Some("http://127.0.0.1:8080".to_owned());
        assert!(config.enabled());

        let dispatch_get = |path: &str| {
            let request = HttpRequest {
                method: "GET".to_owned(),
                path: path.to_owned(),
                headers: Vec::new(),
                body: Vec::new(),
            };
            dispatch_inner(&request, path, &config)
        };

        for (route, content_type) in [
            (FAVICON_ICO_ROUTE, "image/x-icon"),
            (FAVICON_SVG_ROUTE, "image/svg+xml"),
        ] {
            // No Authorization header: browsers fetch the favicon
            // unauthenticated, like the panel assets. A successful
            // empty 204 keeps Chrome from logging a console error.
            let response = dispatch_get(route);
            assert_eq!(response.status, 204, "{route}");
            assert_eq!(response.content_type, content_type, "{route}");
            assert!(response.body.is_empty(), "{route}");
            assert!(response.cors_origin.is_none(), "{route}");
            assert_eq!(
                header_value(&response.extra_headers, "x-content-type-options"),
                Some("nosniff"),
                "{route}"
            );
            assert_eq!(
                header_value(&response.extra_headers, "cache-control"),
                Some("no-cache"),
                "{route}"
            );
            // No document CSP/framing headers are added (or weakened)
            // for this subresource response.
            assert_eq!(
                header_value(&response.extra_headers, "content-security-policy"),
                None,
                "{route}"
            );
            assert_eq!(
                header_value(&response.extra_headers, "x-frame-options"),
                None,
                "{route}"
            );

            let wire = String::from_utf8(build_response(&response)).unwrap();
            assert!(
                wire.starts_with("HTTP/1.1 204 No Content"),
                "{route}: {wire}"
            );
            assert!(wire.contains("Content-Length: 0"), "{route}: {wire}");
            assert!(
                !wire.contains("0123456789abcdef-favicon-secret"),
                "{route}: {wire}"
            );
            assert!(!wire.contains("Content-Security-Policy"), "{route}: {wire}");
            assert!(!wire.contains("X-Frame-Options"), "{route}: {wire}");
            assert!(
                !wire.contains("Access-Control-Allow-Origin"),
                "{route}: {wire}"
            );
        }

        // Wrong method, like the panel assets, is 405 rather than 204.
        let post = HttpRequest {
            method: "POST".to_owned(),
            path: FAVICON_ICO_ROUTE.to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
        };
        assert_eq!(
            dispatch_inner(&post, FAVICON_ICO_ROUTE, &config).status,
            405
        );

        // Arbitrary unknown paths keep the existing 404 behaviour; only
        // the exact favicon routes above are special-cased.
        for path in ["/favicon.png", "/definitely-not-here", "/favicon.ico/extra"] {
            assert_eq!(dispatch_get(path).status, 404, "{path}");
        }
    }

    #[test]
    fn vue_panel_shell_and_assets_preserve_cockpit_features() {
        let panel = control_panel_html();
        // The HTML is only a shell mounting the Vue app; the cockpit
        // markup/logic live in the external JS bundle. No inline script
        // element carries application code (the CSP forbids it).
        for marker in [
            "<title>Livecam Control</title>",
            "id=\"app\"",
            "/assets/app.js",
            "/assets/app.css",
        ] {
            assert!(
                panel.contains(marker),
                "panel shell missing marker: {marker}"
            );
        }
        assert!(!panel.contains("LivecamPanelLogic"));
        assert!(!CONTROL_PANEL_JS.contains("LivecamPanelLogic"));

        // The served app (shell + JS + CSS) preserves the
        // scouting-cockpit surfaces: live players, bookmarks, path
        // builder, export/import helper, external viewer, sticky
        // feedback, and the preserved direct controls.
        let app = format!("{panel}\n{}\n{}", CONTROL_PANEL_JS, CONTROL_PANEL_CSS);
        for marker in [
            "password",
            "players-body",
            "auto-refresh",
            "bookmark-name",
            "bookmarks-list",
            "path-add-current",
            "path-send",
            "path-duration",
            "keyframes-list",
            "export-out",
            "export-download",
            "import-apply",
            "studio-language",
            "livecam.locale.v1",
            "viewer-url",
            "viewer-open",
            "viewer-frame",
            // Accessible footer feedback; full diagnostics remain in the log.
            "sticky-status",
            "sticky-status-text",
            "aria-live",
            // Viewer opens always sever the opener handle.
            "noopener,noreferrer",
            "teleport",
            "viewcenter",
            "tickrate",
            "tlstart",
            "/v1/camera/path",
            "/v1/camera/teleport",
            "/v1/status",
            "/v1/players",
            // Non-secret localStorage keys only.
            "livecam.bookmarks.v1",
            "livecam.keyframes.v1",
            "livecam.viewerUrl.v1",
            // Workspace styling proves the stylesheet is the
            // built app CSS, not an empty placeholder.
            ".workspace-header",
        ] {
            assert!(app.contains(marker), "panel app missing marker: {marker}");
        }

        // The token must never be persisted or put in a cookie: there is
        // no token storage key and no cookie/session use anywhere in
        // the served app. User data renders via Vue text interpolation,
        // never v-html (no such directive in the bundle either).
        assert!(!app.contains("livecam.token"));
        assert!(!app.contains("document.cookie"));
        assert!(!app.contains("sessionStorage"));
        assert!(!app.contains("v-html"));
    }

    #[test]
    fn inlined_control_panel_constants_match_vite_build_output_when_present() {
        // The compiled constants live in the generated `.rs` module (see
        // `control_panel_inlined`); the Vite build output in `web/dist/`
        // is their source. Native-build staging copies only `.rs`
        // sources, so `web/dist/` may be absent there — the Bun test
        // (`tools/control_panel_inlined.test.ts`, which rebuilds first)
        // is authoritative in that layout. In a normal checkout after
        // `bun run build:web`, a stale generated module must fail here.
        // Comparison uses the generator's normalization: UTF-8 text with
        // CRLF/CR folded to LF. No Bun is involved, so `cargo test`
        // stays self-contained.
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("web/dist");
        let html_path = dist.join("index.html");
        let js_path = dist.join("assets/app.js");
        let css_path = dist.join("assets/app.css");
        if !html_path.exists() || !js_path.exists() || !css_path.exists() {
            return;
        }
        let normalize = |text: &str| text.replace("\r\n", "\n").replace('\r', "\n");
        let html = std::fs::read_to_string(&html_path).expect("web/dist/index.html must be UTF-8");
        let js = std::fs::read_to_string(&js_path).expect("web/dist/assets/app.js must be UTF-8");
        let css =
            std::fs::read_to_string(&css_path).expect("web/dist/assets/app.css must be UTF-8");
        let stale = "stale src/control_panel_inlined.rs: run \
             `bun run build:web && bun run tools/generate_control_panel_inlined.ts`";
        assert!(CONTROL_PANEL == normalize(&html), "{stale}");
        assert!(CONTROL_PANEL_JS == normalize(&js), "{stale}");
        assert!(CONTROL_PANEL_CSS == normalize(&css), "{stale}");
    }

    #[test]
    fn block_coordinates_floor_to_chunks() {
        assert_eq!(block_to_chunk(0.0).unwrap(), 0);
        assert_eq!(block_to_chunk(15.9).unwrap(), 0);
        assert_eq!(block_to_chunk(16.0).unwrap(), 1);
        assert_eq!(block_to_chunk(-1.0).unwrap(), -1);
        assert_eq!(block_to_chunk(-16.0).unwrap(), -1);
        assert_eq!(block_to_chunk(-17.0).unwrap(), -2);
        assert!(block_to_chunk(40_000_000.0).is_err());
        assert!(block_to_chunk(f64::NAN).is_err());
    }

    #[test]
    fn validates_teleport_body() {
        let ok: Value = json!({"player": "Cam", "x": 1, "y": 64, "z": -2, "yaw": 90});
        let action = teleport_action(&ok).unwrap();
        match action {
            CommandAction::Teleport {
                player,
                position,
                yaw,
                pitch,
            } => {
                assert_eq!(player.as_deref(), Some("Cam"));
                assert_eq!(position, [1.0, 64.0, -2.0]);
                assert_eq!(yaw, Some(90.0));
                assert_eq!(pitch, None);
            }
            other => panic!("unexpected action: {other:?}"),
        }
        assert!(teleport_action(&json!({"x": 1, "z": 2})).is_err());
        assert!(teleport_action(&json!({"x": 1, "y": 2, "z": 3, "pitch": 120})).is_err());
        assert!(teleport_action(&json!({"x": "1", "y": 2, "z": 3})).is_err());
        assert!(teleport_action(&json!({"x": 1, "y": 2, "z": 3, "player": 7})).is_err());
    }

    #[test]
    fn validates_view_center_and_chunk_area() {
        assert!(matches!(
            view_center_action(&json!({"x": -1, "z": 32})).unwrap(),
            CommandAction::ViewCenter {
                center: Some((-1, 2)),
                ..
            }
        ));
        assert!(matches!(
            view_center_action(&json!({"off": true})).unwrap(),
            CommandAction::ViewCenter { center: None, .. }
        ));
        assert!(view_center_action(&json!({"x": 1})).is_err());
        assert!(matches!(
            chunk_area_action(&json!({"x": 0, "z": 0, "radius": 4, "ticking": true})).unwrap(),
            CommandAction::ChunkArea {
                radius: 4,
                ticking: true,
                ..
            }
        ));
        assert!(chunk_area_action(&json!({"x": 0, "z": 0, "radius": 33})).is_err());
        assert!(chunk_area_action(&json!({"x": 0, "z": 0})).is_err());
        assert!(matches!(
            chunk_area_action(&json!({"off": true})).unwrap(),
            CommandAction::ChunkArea { center: None, .. }
        ));
    }

    #[test]
    fn validates_tick_rate_and_paths() {
        assert!(matches!(
            tick_rate_action(&json!({"rate": 200})).unwrap(),
            CommandAction::TickRate { rate: 200 }
        ));
        assert!(matches!(
            tick_rate_action(&json!({"tick_rate": 20})).unwrap(),
            CommandAction::TickRate { rate: 20 }
        ));
        assert!(tick_rate_action(&json!({"rate": 0})).is_err());
        assert!(tick_rate_action(&json!({"rate": 10001})).is_err());
        assert!(tick_rate_action(&json!({"rate": 20.5})).is_err());
        assert!(tick_rate_action(&json!({})).is_err());

        let path: Value = json!({
            "duration_ms": 2000,
            "points": [[0, 64, 0, 0, 0], [10, 64, 0, 90, 10]]
        });
        assert!(matches!(
            path_action(&path).unwrap(),
            CommandAction::PathStart {
                duration_ms: 2000,
                points,
                ..
            } if points.len() == 2
        ));
        assert!(path_action(&json!({"duration_ms": 100, "points": [[0,64,0,0,0]]})).is_err());
        assert!(
            path_action(&json!({"duration_ms": 100, "points": [[0,64,0,0],[1,64,0,0,0]]})).is_err()
        );
        assert!(
            path_action(&json!({"duration_ms": 100, "points": [[0,64,0,0,91],[1,64,0,0,0]]}))
                .is_err()
        );
        assert!(
            path_action(&json!({"duration_ms": 0, "points": [[0,64,0,0,0],[1,64,0,0,0]]})).is_err()
        );
        assert!(path_action(&json!({"points": [[0,64,0,0,0],[1,64,0,0,0]]})).is_err());
    }

    #[test]
    fn validates_timelapse_start() {
        let no_path: Value = json!({"x": 1, "y": 64, "z": 2, "tick_rate": 200});
        assert!(matches!(
            timelapse_start_action(&no_path).unwrap(),
            CommandAction::TimelapseStart {
                tick_rate: 200,
                points,
                ..
            } if points.is_empty()
        ));
        let with_path: Value = json!({
            "tick_rate": 100,
            "duration_ms": 5000,
            "points": [[0,64,0,0,0],[5,64,5,45,0]]
        });
        assert!(matches!(
            timelapse_start_action(&with_path).unwrap(),
            CommandAction::TimelapseStart {
                duration_ms: 5000,
                points,
                ..
            } if points.len() == 2
        ));
        // points without duration_ms, and missing tick_rate / position
        assert!(
            timelapse_start_action(&json!({
                "tick_rate": 100,
                "points": [[0,64,0,0,0],[5,64,5,45,0]]
            }))
            .is_err()
        );
        assert!(timelapse_start_action(&json!({"x": 1, "y": 2, "z": 3})).is_err());
        assert!(timelapse_start_action(&json!({"tick_rate": 100})).is_err());
        assert!(timelapse_start_action(&json!({"tick_rate": 0, "x": 1, "y": 2, "z": 3})).is_err());
    }

    #[test]
    fn connection_slots_are_bounded_and_freed_on_drop_and_panic() {
        let active = Arc::new(AtomicUsize::new(0));
        let first = try_acquire_connection(&active, 2).expect("first slot");
        let second = try_acquire_connection(&active, 2).expect("second slot");
        assert_eq!(active.load(Ordering::SeqCst), 2);
        assert!(try_acquire_connection(&active, 2).is_none());
        drop(first);
        let third = try_acquire_connection(&active, 2).expect("slot freed by drop");
        drop(third);
        assert_eq!(active.load(Ordering::SeqCst), 1);
        drop(second);
        assert_eq!(active.load(Ordering::SeqCst), 0);

        // A panicking handler must still free its slot (guard drop on unwind).
        let guard = try_acquire_connection(&active, 1).expect("slot for panic test");
        let handle = thread::spawn(move || {
            let _guard = guard;
            panic!("intentional panic to verify slot cleanup");
        });
        assert!(handle.join().is_err());
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert!(try_acquire_connection(&active, 1).is_some());
    }

    #[test]
    fn loopback_listener_closes_connections_beyond_the_limit() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let join = thread::spawn(move || run_listener_with_limit(listener, thread_stop, 2));

        // Occupy both handler slots with connections that send nothing; the
        // handlers block reading the request line.
        let mut held = Vec::new();
        for _ in 0..2 {
            held.push(TcpStream::connect(("127.0.0.1", port)).unwrap());
        }
        thread::sleep(Duration::from_millis(300));

        // The next connection is accepted and closed without a response
        // (an unbounded handler would instead block waiting for a request).
        let mut excess = TcpStream::connect(("127.0.0.1", port)).unwrap();
        excess
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut byte = [0u8; 1];
        assert_eq!(
            excess.read(&mut byte).unwrap(),
            0,
            "excess connection must be closed"
        );
        drop(excess);

        // Freeing a slot lets a new request through again.
        drop(held.remove(0));
        let mut served = false;
        for _ in 0..30 {
            thread::sleep(Duration::from_millis(100));
            let mut stream = match TcpStream::connect(("127.0.0.1", port)) {
                Ok(stream) => stream,
                Err(_) => continue,
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            if stream
                .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .is_err()
            {
                continue;
            }
            let mut text = String::new();
            let _ = stream.read_to_string(&mut text);
            if text.starts_with("HTTP/1.1 200") {
                served = true;
                break;
            }
        }
        assert!(served, "request after freeing a slot must be served");

        stop.store(true, Ordering::SeqCst);
        let _ = join.join();
    }

    #[test]
    fn minecraft_operator_route_defaults_off_and_never_accepts_camera_token() {
        let mut config = LivecamConfig {
            token: "owner-only-test-token".to_owned(),
            camera_agent_token: "camera-agent-secret-long-and-distinct".to_owned(),
            ..Default::default()
        };
        let local = Connection {
            peer: Some("127.0.0.1:12345".parse().unwrap()),
            local: Some("127.0.0.1:8765".parse().unwrap()),
        };
        let remote = Connection {
            peer: Some("192.0.2.1:12345".parse().unwrap()),
            ..local
        };
        let request = |method: &str, token: &str, body: &str| HttpRequest {
            method: method.to_owned(),
            path: operator::PATH.to_owned(),
            headers: vec![
                ("authorization".into(), format!("Bearer {token}")),
                ("content-type".into(), "application/json".into()),
            ],
            body: body.as_bytes().to_vec(),
        };
        let fake = request("GET", &config.camera_agent_token, "");
        assert_eq!(dispatch_operator(&fake, &config, local).status, 401);
        let get = request("GET", &config.token, "");
        let disabled = dispatch_operator(&get, &config, local);
        assert_eq!(disabled.status, 200);
        assert!(disabled.body.contains("\"world\":false"));
        assert_eq!(dispatch_operator(&get, &config, remote).status, 403);
        let mut forwarded = request("GET", &config.token, "");
        forwarded
            .headers
            .push(("forwarded".into(), "for=example".into()));
        assert_eq!(dispatch_operator(&forwarded, &config, local).status, 403);
        let day = request("POST", &config.token, r#"{"action":"day"}"#);
        assert_eq!(dispatch_operator(&day, &config, local).status, 403);
        config.allow_world_commands = true;
        let bad = request(
            "POST",
            &config.token,
            r#"{"action":"day","command":"stop"}"#,
        );
        assert_eq!(dispatch_operator(&bad, &config, local).status, 400);
        let spectator = request("POST", &config.token, r#"{"action":"camera_spectator"}"#);
        assert_eq!(dispatch_operator(&spectator, &config, local).status, 403);
    }

    #[test]
    fn pilot_auth_separates_owner_and_agent_and_refuses_forwarding() {
        let mut config = LivecamConfig {
            token: "owner-camera-test-token".to_owned(),
            camera_agent_token: "agent-camera-test-32-bytes-long-secret".to_owned(),
            pilot_revision: 11,
            ..LivecamConfig::default()
        };
        let loopback = Connection {
            peer: Some("127.0.0.1:39001".parse().unwrap()),
            local: Some("127.0.0.1:8765".parse().unwrap()),
        };
        let remote = Connection {
            peer: Some("192.0.2.10:39005".parse().unwrap()),
            ..loopback
        };
        let remote_listener = Connection {
            local: Some("192.0.2.10:8765".parse().unwrap()),
            ..loopback
        };
        let make = |token: &str| HttpRequest {
            method: "GET".to_owned(),
            path: pilot::PATH.to_owned(),
            headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
            body: Vec::new(),
        };
        let owner = make(&config.token);
        let mut agent = make(&config.camera_agent_token);
        assert!(parse_pilot_request(&owner, &config, remote).is_ok());
        assert_eq!(
            parse_pilot_request(&agent, &config, loopback)
                .ok()
                .unwrap()
                .config_revision,
            11
        );
        for not_local in [
            remote,
            remote_listener,
            Connection {
                peer: None,
                ..loopback
            },
        ] {
            assert_eq!(
                parse_pilot_request(&agent, &config, not_local)
                    .err()
                    .unwrap()
                    .status,
                403
            );
        }
        agent
            .headers
            .push(("x-forwarded-for".to_owned(), "127.0.0.1".to_owned()));
        assert_eq!(
            parse_pilot_request(&agent, &config, loopback)
                .err()
                .unwrap()
                .status,
            403
        );
        agent.headers.pop();
        config.bind = "0.0.0.0:8765".to_owned();
        assert_eq!(
            parse_pilot_request(&agent, &config, loopback)
                .err()
                .unwrap()
                .status,
            401
        );
        assert!(parse_pilot_request(&owner, &config, remote).is_ok());
        config.bind = "127.0.0.1:8765".to_owned();
        for token in ["", config.token.as_str(), "short"] {
            config.camera_agent_token = token.to_owned();
            assert_eq!(
                parse_pilot_request(&agent, &config, loopback)
                    .err()
                    .unwrap()
                    .status,
                401
            );
        }
        config.camera_agent_token = "agent-camera-test-32-bytes-long-secret".to_owned();
        agent.path = "/v1/status".to_owned();
        assert_eq!(dispatch_inner(&agent, &agent.path, &config).status, 401);
        agent.path = "/v1/tick-rate".to_owned();
        agent.method = "POST".to_owned();
        assert_eq!(dispatch_inner(&agent, &agent.path, &config).status, 401);
    }

    #[test]
    fn loopback_panel_status_auth_and_cors() {
        let previous = state::read_config().clone();
        {
            let mut config = state::lock_config();
            config.token = "loopback-test-token-16".to_owned();
            config.camera_agent_token = "agent-local-loopback-test-long-token".to_owned();
            config.bind = "127.0.0.1:0".to_owned();
            config.cors_origin = Some("http://127.0.0.1:8080".to_owned());
            config.camera_player = "CameraBot".to_owned();
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let join = thread::spawn(move || run_listener(listener, thread_stop));

        let raw = |request: &str| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream.write_all(request.as_bytes()).unwrap();
            let mut text = String::new();
            let _ = stream.read_to_string(&mut text);
            text
        };

        let pilot_get = raw(
            "GET /v1/agent/camera/pose HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer agent-local-loopback-test-long-token\r\nOrigin: http://127.0.0.1:8080\r\n\r\n",
        );
        assert!(pilot_get.starts_with("HTTP/1.1 503"), "{pilot_get}");
        assert!(pilot_get.contains("server is not running"));
        assert!(pilot_get.contains("Cache-Control: no-store"));
        assert!(
            !pilot_get.contains("Access-Control-Allow-Origin"),
            "{pilot_get}"
        );
        let scoped_other = raw(
            "GET /v1/players HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer agent-local-loopback-test-long-token\r\n\r\n",
        );
        assert!(scoped_other.starts_with("HTTP/1.1 401"), "{scoped_other}");
        let spoofed = raw(
            "GET /v1/agent/camera/pose HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer agent-local-loopback-test-long-token\r\nForwarded: for=127.0.0.1\r\n\r\n",
        );
        assert!(spoofed.starts_with("HTTP/1.1 403"), "{spoofed}");
        assert!(!spoofed.contains("agent-local-loopback-test-long-token"));

        let panel = raw("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(panel.starts_with("HTTP/1.1 200"), "{panel}");
        assert!(panel.contains("Content-Type: text/html"), "{panel}");
        assert!(panel.contains("<title>Livecam Control</title>"));
        assert!(panel.contains("id=\"app\""));
        assert!(panel.contains("/assets/app.js"), "{panel}");
        assert!(panel.contains("/assets/app.css"), "{panel}");
        assert!(!panel.contains("loopback-test-token-16"));
        // Panel-only clickjacking/security headers on the HTML response.
        assert!(panel.contains("X-Frame-Options: DENY"), "{panel}");
        assert!(panel.contains("Content-Security-Policy: "), "{panel}");
        assert!(panel.contains("frame-ancestors 'none'"), "{panel}");
        assert!(panel.contains("script-src 'self'"), "{panel}");
        assert!(panel.contains("style-src 'self'"), "{panel}");
        assert!(!panel.contains("'unsafe-inline'"), "{panel}");
        assert!(panel.contains("frame-src http: https:"), "{panel}");
        assert!(panel.contains("X-Content-Type-Options: nosniff"), "{panel}");

        // Stable asset routes serve the built Vue bundle without auth,
        // with script/stylesheet content types and sniffing protection.
        let js = raw("GET /assets/app.js HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(js.starts_with("HTTP/1.1 200"), "{js}");
        assert!(
            js.contains("Content-Type: text/javascript; charset=utf-8"),
            "{js}"
        );
        assert!(js.contains("/v1/camera/teleport"), "{js}");
        assert!(js.contains("sticky-status-text"), "{js}");
        assert!(js.contains("X-Content-Type-Options: nosniff"), "{js}");
        assert!(!js.contains("loopback-test-token-16"), "{js}");

        let css = raw("GET /assets/app.css HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(css.starts_with("HTTP/1.1 200"), "{css}");
        assert!(
            css.contains("Content-Type: text/css; charset=utf-8"),
            "{css}"
        );
        assert!(css.contains(".workspace-header"), "{css}");
        assert!(css.contains("X-Content-Type-Options: nosniff"), "{css}");

        let asset_wrong_method = raw("POST /assets/app.js HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(
            asset_wrong_method.starts_with("HTTP/1.1 405"),
            "{asset_wrong_method}"
        );

        // Browsers automatically request /favicon.ico: an unauthenticated
        // empty 204 (not the generic 404 Chrome logs as a console error),
        // with asset sniffing/revalidation headers and no panel CSP,
        // framing header, CORS header, or token leak.
        let favicon = raw("GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(favicon.starts_with("HTTP/1.1 204 No Content"), "{favicon}");
        assert!(favicon.contains("Content-Length: 0"), "{favicon}");
        assert!(
            favicon.contains("X-Content-Type-Options: nosniff"),
            "{favicon}"
        );
        assert!(!favicon.contains("Content-Security-Policy"), "{favicon}");
        assert!(!favicon.contains("X-Frame-Options"), "{favicon}");
        assert!(
            !favicon.contains("Access-Control-Allow-Origin"),
            "{favicon}"
        );
        assert!(!favicon.contains("loopback-test-token-16"), "{favicon}");

        let favicon_svg = raw("GET /favicon.svg HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(
            favicon_svg.starts_with("HTTP/1.1 204 No Content"),
            "{favicon_svg}"
        );
        assert!(
            favicon_svg.contains("Content-Type: image/svg+xml"),
            "{favicon_svg}"
        );

        let favicon_wrong_method = raw("POST /favicon.ico HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(
            favicon_wrong_method.starts_with("HTTP/1.1 405"),
            "{favicon_wrong_method}"
        );

        // Arbitrary unknown paths are unchanged.
        let unknown = raw("GET /definitely-not-here HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(unknown.starts_with("HTTP/1.1 404"), "{unknown}");

        let unauthenticated = raw("GET /v1/status HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(
            unauthenticated.starts_with("HTTP/1.1 401"),
            "{unauthenticated}"
        );
        // Exact /v1 auth behaviour is unchanged and carries no panel headers.
        assert!(
            !unauthenticated.contains("X-Frame-Options"),
            "{unauthenticated}"
        );
        assert!(
            !unauthenticated.contains("Content-Security-Policy"),
            "{unauthenticated}"
        );
        assert!(
            unauthenticated.contains("WWW-Authenticate: Bearer"),
            "{unauthenticated}"
        );

        let status = raw(
            "GET /v1/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer loopback-test-token-16\r\n\r\n",
        );
        assert!(status.starts_with("HTTP/1.1 200"), "{status}");
        assert!(status.contains("\"tick\""), "{status}");
        assert!(!status.contains("X-Frame-Options"), "{status}");
        assert!(!status.contains("Content-Security-Policy"), "{status}");

        let options = raw(
            "OPTIONS /v1/status HTTP/1.1\r\nHost: localhost\r\nOrigin: http://127.0.0.1:8080\r\n\r\n",
        );
        assert!(options.starts_with("HTTP/1.1 204"), "{options}");
        assert!(options.contains("Access-Control-Allow-Origin: http://127.0.0.1:8080"));
        assert!(!options.contains("X-Frame-Options"), "{options}");
        assert!(!options.contains("Content-Security-Policy"), "{options}");

        let not_found = raw(
            "POST /v1/camera/teleport HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer loopback-test-token-16\r\nContent-Type: application/json\r\n{}\r\n\r\n",
        );
        // Empty JSON object fails validation before enqueueing (missing x/y/z).
        assert!(not_found.starts_with("HTTP/1.1 400"), "{not_found}");

        stop.store(true, Ordering::SeqCst);
        let _ = join.join();
        *state::lock_config() = previous;
    }

    #[test]
    fn bounded_line_reading_preserves_normal_lines_and_eof() {
        let mut reader = BufReader::new(Cursor::new(
            b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\npartial".to_vec(),
        ));
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut total = 0usize;
        assert_eq!(
            read_line_bounded(&mut reader, &mut total, deadline)
                .unwrap()
                .as_deref(),
            Some("GET / HTTP/1.1\r\n")
        );
        assert_eq!(
            read_line_bounded(&mut reader, &mut total, deadline)
                .unwrap()
                .as_deref(),
            Some("Host: localhost\r\n")
        );
        assert_eq!(
            read_line_bounded(&mut reader, &mut total, deadline)
                .unwrap()
                .as_deref(),
            Some("\r\n")
        );
        // EOF mid-line is a partial line; the following read is a clean EOF.
        assert_eq!(
            read_line_bounded(&mut reader, &mut total, deadline)
                .unwrap()
                .as_deref(),
            Some("partial")
        );
        assert_eq!(
            read_line_bounded(&mut reader, &mut total, deadline),
            Ok(None)
        );
        assert_eq!(
            total,
            "GET / HTTP/1.1\r\nHost: localhost\r\n\r\npartial".len()
        );
    }

    #[test]
    fn bounded_line_reading_rejects_overlong_unterminated_line_without_newline() {
        // No newline anywhere: rejection must not wait for one (or for EOF
        // to accumulate the whole line first).
        let mut cursor = Cursor::new(vec![b'a'; MAX_HEADER_BYTES + 1024]);
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut total = 0usize;
        assert_eq!(
            read_line_bounded(&mut cursor, &mut total, deadline),
            Err(431)
        );
        assert_eq!(total, 0);
        assert!(cursor.position() < (MAX_HEADER_BYTES + 1024) as u64);

        // The limit is cumulative across lines, not per line.
        let mut total = MAX_HEADER_BYTES - 2;
        let mut cursor = Cursor::new(b"abc\r\n".to_vec());
        assert_eq!(
            read_line_bounded(&mut cursor, &mut total, deadline),
            Err(431)
        );
    }

    #[test]
    fn total_deadline_is_enforced_for_lines_and_body() {
        let past = Instant::now();
        assert_eq!(remaining_until(past), Err(408));
        let future = Instant::now() + Duration::from_secs(5);
        let remaining = remaining_until(future).unwrap();
        assert!(remaining > Duration::from_secs(4) && remaining <= Duration::from_secs(5));

        // Even with data ready to read, an expired deadline is a 408 and no
        // bytes are consumed.
        let mut line_cursor = Cursor::new(b"GET / HTTP/1.1\r\n".to_vec());
        let mut total = 0usize;
        assert_eq!(
            read_line_bounded(&mut line_cursor, &mut total, past),
            Err(408)
        );
        assert_eq!(line_cursor.position(), 0);

        let mut drip = DripReader {
            data: b"hello".to_vec(),
            pos: 0,
        };
        assert_eq!(read_body_bounded(&mut drip, 5, past), Err(408));
        assert_eq!(drip.pos, 0);
    }

    #[test]
    fn body_reading_loops_over_partial_reads_and_rejects_short_body() {
        let deadline = Instant::now() + Duration::from_secs(5);
        // One byte per read must still assemble the full body (the loop the
        // old single `read_exact` performed internally).
        let mut drip = DripReader {
            data: b"hello".to_vec(),
            pos: 0,
        };
        assert_eq!(
            read_body_bounded(&mut drip, 5, deadline).unwrap(),
            b"hello".to_vec()
        );
        let mut short = DripReader {
            data: b"hi".to_vec(),
            pos: 0,
        };
        assert_eq!(read_body_bounded(&mut short, 5, deadline), Err(400));
        assert_eq!(
            read_body_bounded(&mut Cursor::new(Vec::new()), MAX_BODY_BYTES + 1, deadline),
            Err(413)
        );
    }

    #[test]
    fn loopback_overlong_unterminated_header_gets_431_without_newline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            handle_conn(stream);
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        // No newline at all, just past the header limit: the 431 must come
        // back without the client ever terminating the line.
        client
            .write_all(&vec![b'a'; MAX_HEADER_BYTES + 1024])
            .unwrap();
        let mut text = String::new();
        client.read_to_string(&mut text).unwrap();
        assert!(text.starts_with("HTTP/1.1 431"), "{text}");
        server.join().unwrap();
    }

    #[test]
    fn loopback_trickling_client_is_cut_off_at_total_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            handle_conn_with_deadline(stream, Duration::from_millis(300));
        });
        let started = Instant::now();
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n")
            .unwrap();
        // Keep trickling header bytes (never a newline) faster than any
        // per-read inactivity timeout could matter: only a total deadline
        // frees this connection slot.
        let stopped = Arc::new(AtomicBool::new(false));
        let writer = {
            let stopped = Arc::clone(&stopped);
            let mut writer = client.try_clone().unwrap();
            thread::spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    if writer.write_all(b"a").is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(25));
                }
            })
        };
        // Read until the server terminates the connection. Closing with
        // unread trickle bytes in its receive buffer can surface here as a
        // reset rather than a clean EOF (and may discard the in-flight 408),
        // so termination timing -- not the exact wire bytes -- is the
        // assertion; the 408 mapping itself is covered by the unit tests and
        // the code always attempts to write it before closing.
        let mut text = String::new();
        let mut buf = [0u8; 1024];
        loop {
            match client.read(&mut buf) {
                Ok(0) => break,
                Ok(read) => text.push_str(&String::from_utf8_lossy(&buf[..read])),
                Err(_) => break,
            }
        }
        let elapsed = started.elapsed();
        stopped.store(true, Ordering::SeqCst);
        let _ = writer.join();
        server.join().unwrap();
        assert!(
            text.is_empty() || text.starts_with("HTTP/1.1 408"),
            "{text}"
        );
        assert!(
            elapsed >= Duration::from_millis(200),
            "cut off too early: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "trickle held its slot too long: {elapsed:?}"
        );
    }
}
