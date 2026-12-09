//! Std-only HTTP control plane. Worker threads never touch the game host:
//! mutating requests are enqueued and executed on the server thread in
//! `server_tick` (see `host_ops`), then answered through an mpsc reply.

use crate::config::LivecamConfig;
use crate::state::{self, CommandAction, MAX_DURATION_MS, MAX_PATH_POINTS, PathPoint};
use mod_api::serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = 256 * 1024;
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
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
    let parts: Vec<&str> = line.trim().split_whitespace().collect();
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
    let position = if points.is_empty() {
        [
            check_coord(req_f64(obj, "x")?, "x", 100_000_000.0)?,
            check_coord(req_f64(obj, "y")?, "y", 100_000.0)?,
            check_coord(req_f64(obj, "z")?, "z", 100_000_000.0)?,
        ]
    } else if obj.contains_key("x") || obj.contains_key("y") || obj.contains_key("z") {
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

pub fn dispatch(request: &HttpRequest) -> Response {
    let config: LivecamConfig = state::read_config().clone();
    let route_path = request
        .path
        .split('?')
        .next()
        .unwrap_or(&request.path)
        .to_owned();
    let mut response = dispatch_inner(request, &route_path, &config);
    response.cors_origin = cors_allow_origin(
        header_value(&request.headers, "origin"),
        &config.cors_origin,
    );
    response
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
            body: CONTROL_PANEL.to_owned(),
            cors_origin: None,
            extra_headers: Vec::new(),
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

fn read_line_bounded(
    reader: &mut BufReader<TcpStream>,
    total: &mut usize,
) -> Result<Option<String>, u16> {
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => Ok(None),
        Ok(_) => {
            *total += line.len();
            if *total > MAX_HEADER_BYTES {
                return Err(431);
            }
            Ok(Some(line))
        }
        Err(_) => Err(400),
    }
}

fn handle_conn(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_nodelay(true);
    let Ok(read_half) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(read_half);
    let mut total = 0usize;

    let respond = |stream: &mut TcpStream, response: Response| {
        let _ = stream.write_all(&build_response(&response));
        let _ = stream.flush();
    };

    let first_line = match read_line_bounded(&mut reader, &mut total) {
        Ok(Some(line)) => line,
        Ok(None) => return,
        Err(status) => {
            respond(
                &mut stream,
                Response::error(status, "request header too large"),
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
        match read_line_bounded(&mut reader, &mut total) {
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
                    Response::error(status, "request header too large"),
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
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }

    let request = HttpRequest {
        method,
        path,
        headers,
        body,
    };
    let response = dispatch(&request);
    respond(&mut stream, response);
}

pub const CONTROL_PANEL: &str = r###"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Livecam Control</title>
<style>
body { font-family: system-ui, sans-serif; margin: 2rem; background: #111; color: #eee; }
input, button { margin: 0.2rem; padding: 0.35rem 0.5rem; }
input { background: #222; color: #eee; border: 1px solid #555; width: 9rem; }
button { cursor: pointer; }
fieldset { margin: 1rem 0; }
pre { background: #1a1a1a; border: 1px solid #444; padding: 1rem; white-space: pre-wrap; }
</style>
</head>
<body>
<h1>Livecam Control</h1>
<p>Server-side camera control. This panel never stores a token for you; paste it below per session.</p>
<label>Token <input id="token" type="password" autocomplete="off" placeholder="bearer token"></label>
<label>Player <input id="player" value="CameraBot"></label>
<fieldset>
<legend>Camera</legend>
<label>X <input id="x" type="number" value="0"></label>
<label>Y <input id="y" type="number" value="80"></label>
<label>Z <input id="z" type="number" value="0"></label>
<label>Yaw <input id="yaw" type="number" value="0"></label>
<label>Pitch <input id="pitch" type="number" value="0"></label>
<br>
<button id="status">Status</button>
<button id="players">Players</button>
<button id="teleport">Teleport</button>
<button id="viewcenter">View center</button>
<button id="viewoff">Clear view center</button>
<button id="camerastop">Stop camera</button>
</fieldset>
<fieldset>
<legend>Tick rate / timelapse</legend>
<label>Rate <input id="rate" type="number" value="20" min="1" max="10000"></label>
<button id="tickrate">Set tick rate</button>
<button id="tlstart">Timelapse start</button>
<button id="tlstop">Timelapse stop</button>
<p>Timelapse start teleports the player and sets the tick rate. <strong>Browser/client recording is still required</strong> &mdash; the server does not render video.</p>
</fieldset>
<pre id="out">Ready.</pre>
<script>
const out = document.getElementById("out");
const val = id => document.getElementById(id).value;
const num = id => Number(val(id));
async function api(path, body) {
  const opts = { headers: { "Authorization": "Bearer " + val("token") } };
  if (body !== undefined) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(path, opts);
    out.textContent = res.status + " " + (await res.text());
  } catch (e) { out.textContent = "error: " + e; }
}
function player() { const p = val("player").trim(); return p ? { player: p } : {}; }
document.getElementById("status").onclick = () => api("/v1/status");
document.getElementById("players").onclick = () => api("/v1/players");
document.getElementById("teleport").onclick = () =>
  api("/v1/camera/teleport", { ...player(), x: num("x"), y: num("y"), z: num("z"), yaw: num("yaw"), pitch: num("pitch") });
document.getElementById("viewcenter").onclick = () =>
  api("/v1/camera/view-center", { ...player(), x: num("x"), z: num("z") });
document.getElementById("viewoff").onclick = () =>
  api("/v1/camera/view-center", { ...player(), off: true });
document.getElementById("camerastop").onclick = () => api("/v1/camera/stop", player());
document.getElementById("tickrate").onclick = () => api("/v1/tick-rate", { rate: num("rate") });
document.getElementById("tlstart").onclick = () =>
  api("/v1/timelapse/start", { ...player(), x: num("x"), y: num("y"), z: num("z"), yaw: num("yaw"), pitch: num("pitch"), tick_rate: num("rate") });
document.getElementById("tlstop").onclick = () => api("/v1/timelapse/stop", player());
</script>
</body>
</html>
"###;

#[cfg(test)]
mod tests {
    use super::*;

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
    fn response_never_contains_the_token() {
        let mut response = Response::error(401, "unauthorized");
        response.cors_origin = Some("http://127.0.0.1:8080".to_owned());
        let text = String::from_utf8(build_response(&response)).unwrap();
        assert!(text.starts_with("HTTP/1.1 401 Unauthorized"));
        assert!(text.contains("Access-Control-Allow-Origin: http://127.0.0.1:8080"));
        assert!(text.contains("Connection: close"));
        assert!(!CONTROL_PANEL.contains("0123456789abcdef"));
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
    fn loopback_panel_status_auth_and_cors() {
        let previous = state::read_config().clone();
        {
            let mut config = state::lock_config();
            config.token = "loopback-test-token-16".to_owned();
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

        let panel = raw("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(panel.starts_with("HTTP/1.1 200"), "{panel}");
        assert!(panel.contains("<title>Livecam Control</title>"));
        assert!(!panel.contains("loopback-test-token-16"));

        let unauthenticated = raw("GET /v1/status HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(
            unauthenticated.starts_with("HTTP/1.1 401"),
            "{unauthenticated}"
        );

        let status = raw(
            "GET /v1/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer loopback-test-token-16\r\n\r\n",
        );
        assert!(status.starts_with("HTTP/1.1 200"), "{status}");
        assert!(status.contains("\"tick\""), "{status}");

        let options = raw(
            "OPTIONS /v1/status HTTP/1.1\r\nHost: localhost\r\nOrigin: http://127.0.0.1:8080\r\n\r\n",
        );
        assert!(options.starts_with("HTTP/1.1 204"), "{options}");
        assert!(options.contains("Access-Control-Allow-Origin: http://127.0.0.1:8080"));

        let not_found = raw(
            "POST /v1/camera/teleport HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer loopback-test-token-16\r\nContent-Type: application/json\r\n{}\r\n\r\n",
        );
        // Empty JSON object fails validation before enqueueing (missing x/y/z).
        assert!(not_found.starts_with("HTTP/1.1 400"), "{not_found}");

        stop.store(true, Ordering::SeqCst);
        let _ = join.join();
        *state::lock_config() = previous;
    }
}
