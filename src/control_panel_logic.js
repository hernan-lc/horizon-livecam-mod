/* Livecam scouting cockpit: pure helpers + DOM wiring.
 *
 * This file is inlined into the served HTML page by src/http.rs
 * (control_panel_html()). It is also loaded directly by
 * tools/control_panel_logic.test.ts under Bun, where `document` is
 * undefined so only the pure helpers run.
 *
 * Security invariant: the bearer token lives ONLY in the page's token
 * input / in-memory fetch headers for this session. Nothing here ever
 * writes the token to localStorage, cookies, or the scout export.
 * localStorage is used only for non-secret bookmarks, keyframes, and
 * the external viewer URL, under the keys exported below.
 */
(function () {
  "use strict";

  var BOOKMARKS_KEY = "livecam.bookmarks.v1";
  var KEYFRAMES_KEY = "livecam.keyframes.v1";
  var VIEWER_URL_KEY = "livecam.viewerUrl.v1";
  var MAX_PATH_POINTS = 1024;
  var MAX_DURATION_MS = 86400000;
  var MAX_TICK_RATE = 10000;
  var MAX_COORD_XZ = 100000000;
  var MAX_COORD_Y = 100000;
  var VIEWER_OPEN_FEATURES = "noopener,noreferrer";
  var FEEDBACK_SUMMARY_MAX_LENGTH = 160;

  function fail(message) {
    throw new Error(message);
  }

  /* ---------------- pure validation / body building ---------------- */

  function isBlank(raw) {
    return raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "");
  }

  function toFiniteNumber(raw, label) {
    if (isBlank(raw)) fail(label + " is required: enter a number (blank is not zero)");
    var n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) fail(label + " must be a finite number");
    return n;
  }

  function parseCoordinate(raw, label, limit) {
    var n = toFiniteNumber(raw, label);
    if (Math.abs(n) > limit) fail(label + " out of range (max " + limit + ")");
    return n;
  }

  function parseOptionalNumber(raw, label) {
    if (isBlank(raw)) return undefined;
    return toFiniteNumber(raw, label);
  }

  function parsePitch(raw) {
    var n = parseOptionalNumber(raw, "pitch");
    if (n !== undefined && (n < -90 || n > 90)) fail("pitch must be within -90..=90");
    return n;
  }

  function parseYaw(raw) {
    var n = parseOptionalNumber(raw, "yaw");
    if (n !== undefined && Math.abs(n) > 1e9) fail("yaw out of range");
    return n;
  }

  function parseIntegerInRange(raw, label, min, max) {
    var n = toFiniteNumber(raw, label);
    if (!Number.isInteger(n)) fail(label + " must be an integer");
    if (n < min || n > max) fail(label + " must be within " + min + "..=" + max);
    return n;
  }

  function parseDurationMs(raw) {
    return parseIntegerInRange(raw, "duration_ms", 1, MAX_DURATION_MS);
  }

  function parseTickRate(raw) {
    return parseIntegerInRange(raw, "tick rate", 1, MAX_TICK_RATE);
  }

  function parseChunkRadius(raw) {
    return parseIntegerInRange(raw, "radius", 0, 32);
  }

  function parseRefreshIntervalSeconds(raw) {
    if (isBlank(raw)) return 2;
    return parseIntegerInRange(raw, "auto-refresh interval (seconds)", 1, 60);
  }

  /* Validate a pose from raw input values (strings from form fields or
   * numbers). yaw/pitch stay undefined when blank so teleport callers
   * can omit them (server keeps the current rotation component). */
  function validatePose(input) {
    if (!input || typeof input !== "object") fail("pose must be an object with x, y, z");
    var pose = {
      x: parseCoordinate(input.x, "x", MAX_COORD_XZ),
      y: parseCoordinate(input.y, "y", MAX_COORD_Y),
      z: parseCoordinate(input.z, "z", MAX_COORD_XZ),
      yaw: parseYaw(input.yaw),
      pitch: parsePitch(input.pitch),
    };
    return pose;
  }

  function withPlayer(body, player) {
    var name = isBlank(player) ? "" : String(player).trim();
    if (name) body.player = name;
    return body;
  }

  function buildTeleportBody(pose, player) {
    var p = validatePose(pose);
    var body = withPlayer({}, player);
    body.x = p.x; body.y = p.y; body.z = p.z;
    if (p.yaw !== undefined) body.yaw = p.yaw;
    if (p.pitch !== undefined) body.pitch = p.pitch;
    return body;
  }

  function buildTimelapseStartBody(pose, tickRate, player) {
    var body = buildTeleportBody(pose, player);
    body.tick_rate = parseTickRate(tickRate);
    return body;
  }

  /* A path point needs concrete numbers; blank yaw/pitch default to 0. */
  function poseToPathPoint(pose) {
    var p = validatePose(pose);
    return [p.x, p.y, p.z, p.yaw === undefined ? 0 : p.yaw, p.pitch === undefined ? 0 : p.pitch];
  }

  function validateKeyframe(keyframe) {
    var source = keyframe;
    if (Array.isArray(keyframe)) {
      if (keyframe.length !== 5) fail("keyframe point must have exactly 5 numbers [x,y,z,yaw,pitch]");
      source = { x: keyframe[0], y: keyframe[1], z: keyframe[2], yaw: keyframe[3], pitch: keyframe[4] };
    }
    var point = poseToPathPoint(source);
    var out = { x: point[0], y: point[1], z: point[2], yaw: point[3], pitch: point[4] };
    if (source && typeof source.name === "string" && source.name.trim()) out.name = source.name.trim();
    return out;
  }

  function buildPathBody(keyframes, durationMs, player) {
    if (!Array.isArray(keyframes)) fail("keyframes must be an array");
    if (keyframes.length < 2) fail("path needs at least 2 keyframes");
    if (keyframes.length > MAX_PATH_POINTS) fail("path exceeds maximum of " + MAX_PATH_POINTS + " points");
    var body = withPlayer({}, player);
    body.duration_ms = parseDurationMs(durationMs);
    body.points = keyframes.map(function (kf) {
      var v = validateKeyframe(kf);
      return [v.x, v.y, v.z, v.yaw, v.pitch];
    });
    return body;
  }

  /* Server player snapshot -> pose, or null when no usable position. */
  function playerPose(player) {
    if (!player || typeof player !== "object") return null;
    if (!Array.isArray(player.position) || player.position.length !== 3) return null;
    var rotation = Array.isArray(player.rotation) && player.rotation.length === 2 ? player.rotation : [0, 0];
    try {
      var p = validatePose({
        x: player.position[0], y: player.position[1], z: player.position[2],
        yaw: rotation[0], pitch: rotation[1],
      });
      return { x: p.x, y: p.y, z: p.z, yaw: p.yaw === undefined ? 0 : p.yaw, pitch: p.pitch === undefined ? 0 : p.pitch };
    } catch (e) {
      return null;
    }
  }

  function normalizeBookmark(input) {
    if (!input || typeof input !== "object") fail("bookmark must be an object");
    var name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) fail("bookmark name is required");
    if (name.length > 80) fail("bookmark name must be at most 80 characters");
    var p = validatePose(input);
    return {
      name: name, x: p.x, y: p.y, z: p.z,
      yaw: p.yaw === undefined ? 0 : p.yaw,
      pitch: p.pitch === undefined ? 0 : p.pitch,
    };
  }

  function upsertBookmark(list, bookmark) {
    var normalized = normalizeBookmark(bookmark);
    var out = Array.isArray(list) ? list.slice() : [];
    for (var i = 0; i < out.length; i++) {
      if (out[i] && out[i].name === normalized.name) { out[i] = normalized; return out; }
    }
    out.push(normalized);
    return out;
  }

  function deleteBookmark(list, name) {
    return (Array.isArray(list) ? list : []).filter(function (b) { return !b || b.name !== name; });
  }

  function moveItem(list, index, delta) {
    var out = Array.isArray(list) ? list.slice() : [];
    var target = index + delta;
    if (index < 0 || index >= out.length || target < 0 || target >= out.length) return out;
    var item = out.splice(index, 1)[0];
    out.splice(target, 0, item);
    return out;
  }

  function removeItemAt(list, index) {
    var out = Array.isArray(list) ? list.slice() : [];
    if (index >= 0 && index < out.length) out.splice(index, 1);
    return out;
  }

  function formatNumber(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return "-";
    return String(parseFloat(n.toFixed(2)));
  }

  function formatPose(pose) {
    if (!pose) return "-";
    var yaw = pose.yaw === undefined ? 0 : pose.yaw;
    var pitch = pose.pitch === undefined ? 0 : pose.pitch;
    return "x=" + formatNumber(pose.x) + ", y=" + formatNumber(pose.y) + ", z=" + formatNumber(pose.z) +
      ", yaw=" + formatNumber(yaw) + ", pitch=" + formatNumber(pitch);
  }

  /* ---------------- storage (non-secret data only) ---------------- */

  function memoryStorage() {
    var data = {};
    return {
      getItem: function (key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
      setItem: function (key, value) { data[key] = String(value); },
      removeItem: function (key) { delete data[key]; },
    };
  }

  function safeStorage() {
    try {
      var store = globalThis.localStorage;
      var probe = "__livecam_panel_probe__";
      store.setItem(probe, "1");
      store.removeItem(probe);
      return store;
    } catch (e) {
      return memoryStorage();
    }
  }

  function loadList(storage, key, normalize) {
    try {
      var raw = storage.getItem(key);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      var out = [];
      parsed.forEach(function (item) {
        try { out.push(normalize(item)); } catch (e) { /* skip malformed entries */ }
      });
      return out;
    } catch (e) {
      return [];
    }
  }

  function saveList(storage, key, list) {
    try {
      storage.setItem(key, JSON.stringify(list));
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadBookmarks(storage, key) {
    return loadList(storage, key || BOOKMARKS_KEY, normalizeBookmark);
  }

  function saveBookmarks(storage, key, list) {
    return saveList(storage, key || BOOKMARKS_KEY, Array.isArray(list) ? list : []);
  }

  function loadKeyframes(storage, key) {
    return loadList(storage, key || KEYFRAMES_KEY, validateKeyframe);
  }

  function saveKeyframes(storage, key, list) {
    return saveList(storage, key || KEYFRAMES_KEY, Array.isArray(list) ? list : []);
  }

  /* ---------------- external viewer URL ---------------- */

  function normalizeViewerUrl(raw) {
    if (isBlank(raw)) return "";
    var u;
    try {
      u = new URL(String(raw).trim());
    } catch (e) {
      fail("viewer URL must be a valid http(s) URL or blank");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      fail("viewer URL must be a valid http(s) URL or blank");
    }
    return u.href;
  }

  function loadViewerUrl(storage, key) {
    try {
      return normalizeViewerUrl(storage.getItem(key || VIEWER_URL_KEY) || "");
    } catch (e) {
      return "";
    }
  }

  function saveViewerUrl(storage, key, raw) {
    var url = normalizeViewerUrl(raw);
    try { storage.setItem(key || VIEWER_URL_KEY, url); } catch (e) { /* memory fallback still holds it via caller */ }
    return url;
  }

  /* Opening the external viewer in a new tab must keep `noopener` (and
   * `noreferrer`) so the opened page gets no `window.opener` handle to
   * navigate this cockpit tab (reverse tabnabbing). The catch: when a
   * severing feature is requested, browsers sever the handle and
   * `window.open` returns null even on success, so a null return cannot
   * distinguish "tab opened" from "popup blocked". Classify honestly
   * instead of reporting every successful open as blocked. */
  function hasOpenerSeveringFeature(features) {
    return String(features || "").split(",").some(function (raw) {
      var token = raw.trim().toLowerCase();
      return token === "noopener" || token === "noreferrer";
    });
  }

  function viewerOpenOutcome(opened, features) {
    if (opened) {
      return {
        status: "opened",
        message: "Opened the external viewer in a new tab. This mod page is only the control/scouting cockpit.",
      };
    }
    if (hasOpenerSeveringFeature(features)) {
      return {
        status: "requested",
        message: "Requested the external viewer in a new tab with noopener,noreferrer, so the browser severs the " +
          "handle and window.open returns null even when the tab opened — this page cannot confirm success from " +
          "that null return. If no new tab appeared, allow popups for this page and try again, or use “Show viewer iframe”.",
      };
    }
    return {
      status: "blocked",
      message: "The browser blocked the new tab/window — allow popups for this page, or use “Show viewer iframe”.",
    };
  }

  function openViewerInNewTab(url, opener) {
    var openFn = typeof opener === "function"
      ? opener
      : function (u, target, features) { return window.open(u, target, features); };
    var opened;
    try {
      opened = openFn(url, "_blank", VIEWER_OPEN_FEATURES);
    } catch (e) {
      return { status: "error", message: "error: " + (e && e.message ? e.message : e) };
    }
    return viewerOpenOutcome(opened, VIEWER_OPEN_FEATURES);
  }

  /* One-line, length-bounded text for the sticky feedback bar. The full
   * message still goes to the <pre id="out"> at the bottom; the sticky
   * bar only mirrors a summary so long API responses cannot push the
   * controls around. Auto-refresh never calls it (it passes showOut
   * false), so it causes neither scroll-jumping nor live-region chatter. */
  function feedbackSummary(text, maxLength) {
    var limit = FEEDBACK_SUMMARY_MAX_LENGTH;
    if (typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength >= 2) {
      limit = Math.floor(maxLength);
    }
    var raw = text === null || text === undefined ? "" : String(text);
    var firstLine = raw.split(/\r?\n/)[0].trim();
    if (firstLine.length <= limit) return firstLine;
    return firstLine.slice(0, limit - 1) + "…";
  }

  /* ---------------- scout export ---------------- */

  function buildScoutExport(options) {
    var opts = options || {};
    var bookmarks = (Array.isArray(opts.bookmarks) ? opts.bookmarks : []).map(normalizeBookmark);
    var keyframes = (Array.isArray(opts.keyframes) ? opts.keyframes : []).map(validateKeyframe);
    var data = {
      kind: "livecam-scouting-data",
      version: 1,
      exported_at: opts.exportedAt || new Date().toISOString(),
      note: "Scouting data for planning cinematic shots (bookmarks/keyframes/path points). " +
        "This is not a shot-config file and contains no token. The livecam mod server does not " +
        "render video; rendering happens in the external Horizon Web/native viewer.",
    };
    if (!isBlank(opts.player)) data.player = String(opts.player).trim();
    data.duration_ms = isBlank(opts.durationMs) ? null : parseDurationMs(opts.durationMs);
    if (!isBlank(opts.viewerUrl)) data.viewer_url = normalizeViewerUrl(opts.viewerUrl);
    data.bookmarks = bookmarks;
    data.keyframes = keyframes;
    data.points = keyframes.map(function (kf) { return [kf.x, kf.y, kf.z, kf.yaw, kf.pitch]; });
    return data;
  }

  var logic = {
    BOOKMARKS_KEY: BOOKMARKS_KEY,
    KEYFRAMES_KEY: KEYFRAMES_KEY,
    VIEWER_URL_KEY: VIEWER_URL_KEY,
    MAX_PATH_POINTS: MAX_PATH_POINTS,
    MAX_DURATION_MS: MAX_DURATION_MS,
    validatePose: validatePose,
    validateKeyframe: validateKeyframe,
    poseToPathPoint: poseToPathPoint,
    buildTeleportBody: buildTeleportBody,
    buildTimelapseStartBody: buildTimelapseStartBody,
    buildPathBody: buildPathBody,
    parseTickRate: parseTickRate,
    parseDurationMs: parseDurationMs,
    parseChunkRadius: parseChunkRadius,
    parseRefreshIntervalSeconds: parseRefreshIntervalSeconds,
    playerPose: playerPose,
    normalizeBookmark: normalizeBookmark,
    upsertBookmark: upsertBookmark,
    deleteBookmark: deleteBookmark,
    moveItem: moveItem,
    removeItemAt: removeItemAt,
    formatNumber: formatNumber,
    formatPose: formatPose,
    memoryStorage: memoryStorage,
    safeStorage: safeStorage,
    loadBookmarks: loadBookmarks,
    saveBookmarks: saveBookmarks,
    loadKeyframes: loadKeyframes,
    saveKeyframes: saveKeyframes,
    normalizeViewerUrl: normalizeViewerUrl,
    loadViewerUrl: loadViewerUrl,
    saveViewerUrl: saveViewerUrl,
    VIEWER_OPEN_FEATURES: VIEWER_OPEN_FEATURES,
    FEEDBACK_SUMMARY_MAX_LENGTH: FEEDBACK_SUMMARY_MAX_LENGTH,
    hasOpenerSeveringFeature: hasOpenerSeveringFeature,
    viewerOpenOutcome: viewerOpenOutcome,
    openViewerInNewTab: openViewerInNewTab,
    feedbackSummary: feedbackSummary,
    buildScoutExport: buildScoutExport,
  };
  globalThis.LivecamPanelLogic = logic;

  /* ---------------- DOM wiring (browser only) ---------------- */

  function initPanel() {
    var L = logic;
    var $ = function (id) { return document.getElementById(id); };
    var out = $("out");
    var stickyStatusText = $("sticky-status-text");
    var storage = L.safeStorage();
    var bookmarks = L.loadBookmarks(storage);
    var keyframes = L.loadKeyframes(storage);
    var viewerUrl = L.loadViewerUrl(storage);
    var autoTimer = null;
    var viewerFrameVisible = false;

    function val(id) { return $(id).value; }
    function setOut(text) {
      out.textContent = text;
      if (stickyStatusText) stickyStatusText.textContent = L.feedbackSummary(text);
    }
    function reportError(e) { setOut("error: " + (e && e.message ? e.message : e)); }
    function playerValue() { return val("player").trim(); }
    function playerField() { var p = playerValue(); return p ? { player: p } : {}; }

    function poseFromInputs() {
      return L.validatePose({ x: val("x"), y: val("y"), z: val("z"), yaw: val("yaw"), pitch: val("pitch") });
    }

    function setPoseInputs(pose) {
      $("x").value = String(pose.x);
      $("y").value = String(pose.y);
      $("z").value = String(pose.z);
      $("yaw").value = String(pose.yaw === undefined ? 0 : pose.yaw);
      $("pitch").value = String(pose.pitch === undefined ? 0 : pose.pitch);
    }

    async function api(path, body, showOut) {
      var opts = { headers: { "Authorization": "Bearer " + val("token").trim() } };
      if (body !== undefined) {
        opts.method = "POST";
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      var result = { status: 0, text: "", json: null };
      try {
        var res = await fetch(path, opts);
        result.status = res.status;
        result.text = await res.text();
        try { result.json = JSON.parse(result.text); } catch (e) { result.json = null; }
      } catch (e) {
        result.text = "error: " + e;
      }
      if (showOut !== false) setOut(result.status + " " + result.text);
      return result;
    }

    function send(path, build) {
      var body;
      try { body = build(); } catch (e) { reportError(e); return Promise.resolve(null); }
      return api(path, body);
    }

    function makeButton(label, onClick, disabled) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      if (disabled) btn.disabled = true;
      btn.addEventListener("click", onClick);
      return btn;
    }

    function emptyRow(colspan, message) {
      var tr = document.createElement("tr");
      var td = document.createElement("td");
      td.colSpan = colspan;
      td.textContent = message;
      tr.appendChild(td);
      return tr;
    }

    /* ----- players / status ----- */

    function savePlayerBookmark(player, pose) {
      var name = val("bookmark-name").trim() || (player.name + " pose");
      try {
        bookmarks = L.upsertBookmark(bookmarks, { name: name, x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch });
      } catch (e) { reportError(e); return; }
      L.saveBookmarks(storage, L.BOOKMARKS_KEY, bookmarks);
      renderBookmarks();
      setOut("Saved bookmark \"" + name + "\" (bookmarks are stored locally in this browser only; no token is stored).");
    }

    function addKeyframe(keyframe) {
      try { keyframe = L.validateKeyframe(keyframe); } catch (e) { reportError(e); return false; }
      if (keyframes.length >= L.MAX_PATH_POINTS) { setOut("error: path exceeds maximum of " + L.MAX_PATH_POINTS + " points"); return false; }
      keyframes.push(keyframe);
      L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes);
      renderKeyframes();
      return true;
    }

    function renderPlayers(players) {
      var tbody = $("players-body");
      tbody.textContent = "";
      if (!Array.isArray(players) || players.length === 0) {
        tbody.appendChild(emptyRow(8, "No players reported yet. Refresh status/players (the camera body must be online)."));
        return;
      }
      players.forEach(function (player) {
        var pose = L.playerPose(player);
        var tr = document.createElement("tr");

        var nameTd = document.createElement("td");
        nameTd.textContent = player.name || "-";
        tr.appendChild(nameTd);

        ["x", "y", "z"].forEach(function (axis, idx) {
          var td = document.createElement("td");
          var pos = Array.isArray(player.position) ? player.position[idx] : null;
          td.textContent = typeof pos === "number" ? L.formatNumber(pos) : "-";
          tr.appendChild(td);
        });

        var yawTd = document.createElement("td");
        yawTd.textContent = Array.isArray(player.rotation) && typeof player.rotation[0] === "number" ? L.formatNumber(player.rotation[0]) : "-";
        tr.appendChild(yawTd);
        var pitchTd = document.createElement("td");
        pitchTd.textContent = Array.isArray(player.rotation) && typeof player.rotation[1] === "number" ? L.formatNumber(player.rotation[1]) : "-";
        tr.appendChild(pitchTd);

        var modeTd = document.createElement("td");
        var mode = player.game_mode || "";
        if (player.spectator) mode = mode ? mode + " (spectator)" : "spectator";
        modeTd.textContent = mode || "-";
        tr.appendChild(modeTd);

        var actionTd = document.createElement("td");
        var disabled = !pose;
        actionTd.appendChild(makeButton("Use pose", function () {
          if (!pose) return;
          setPoseInputs(pose);
          $("player").value = player.name || "";
          setOut("Loaded pose for " + (player.name || "player") + ". Edit the pose fields, or teleport/bookmark/add it as a keyframe.");
        }, disabled));
        actionTd.appendChild(makeButton("Bookmark", function () {
          if (!pose) return;
          savePlayerBookmark(player, pose);
        }, disabled));
        actionTd.appendChild(makeButton("+ Path", function () {
          if (!pose) return;
          if (addKeyframe({ name: player.name, x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch })) {
            setOut("Added " + (player.name || "player") + " pose as a path keyframe.");
          }
        }, disabled));
        tr.appendChild(actionTd);

        tbody.appendChild(tr);
      });
    }

    function renderStatus(data) {
      var summary = $("status-summary");
      summary.textContent = "";
      if (!data || typeof data !== "object") {
        summary.textContent = "No status received yet.";
        return;
      }
      var pathText = "none";
      if (data.active_path) {
        var pct = typeof data.active_path.progress === "number" ? Math.round(data.active_path.progress * 100) + "%" : "?";
        pathText = (data.active_path.player || "?") + " " + pct +
          " (" + (data.active_path.elapsed_ticks || 0) + "/" + (data.active_path.duration_ticks || 0) + " ticks)";
      }
      var listener = data.listener ? (data.listener.bind || "?") + " enabled=" + !!data.listener.enabled : "?";
      summary.textContent =
        "tick=" + (data.tick !== undefined ? data.tick : "?") +
        " | server_active=" + !!data.server_active +
        " | tick_rate=" + (data.current_tick_rate !== undefined ? data.current_tick_rate : "?") +
        " | camera_player=" + (data.camera_player || "-") +
        " | active_path=" + pathText +
        " | listener=" + listener +
        " | last_error=" + (data.last_error || "none");
      if (Array.isArray(data.players)) renderPlayers(data.players);
    }

    async function refreshLive(showOut) {
      var result = await api("/v1/status", undefined, showOut);
      if (result.json) renderStatus(result.json);
      else if (showOut) { /* raw response already shown in #out */ }
      return result;
    }

    async function refreshPlayers() {
      var result = await api("/v1/players");
      if (result.json && Array.isArray(result.json.players)) renderPlayers(result.json.players);
      return result;
    }

    function restartAutoRefresh() {
      if (autoTimer !== null) { clearInterval(autoTimer); autoTimer = null; }
      if (!$("auto-refresh").checked) return;
      var seconds;
      try { seconds = L.parseRefreshIntervalSeconds(val("auto-interval")); }
      catch (e) { reportError(e); return; }
      autoTimer = setInterval(function () { refreshLive(false); }, seconds * 1000);
    }

    $("status").addEventListener("click", function () { refreshLive(true); });
    $("players").addEventListener("click", function () { refreshPlayers(); });
    $("auto-refresh").addEventListener("change", restartAutoRefresh);
    $("auto-interval").addEventListener("change", restartAutoRefresh);

    /* ----- direct camera controls ----- */

    $("teleport").addEventListener("click", function () {
      send("/v1/camera/teleport", function () { return L.buildTeleportBody(poseFromInputs(), playerValue()); });
    });
    $("viewcenter").addEventListener("click", function () {
      send("/v1/camera/view-center", function () {
        var p = poseFromInputs();
        var body = playerField(); body.x = p.x; body.z = p.z; return body;
      });
    });
    $("viewoff").addEventListener("click", function () {
      api("/v1/camera/view-center", Object.assign(playerField(), { off: true }));
    });
    $("camerastop").addEventListener("click", function () {
      api("/v1/camera/stop", playerField());
    });
    $("chunkarea").addEventListener("click", function () {
      send("/v1/camera/chunk-area", function () {
        var p = poseFromInputs();
        var body = playerField();
        body.x = p.x; body.z = p.z; body.radius = L.parseChunkRadius(val("chunk-radius")); body.ticking = false;
        return body;
      });
    });
    $("chunkoff").addEventListener("click", function () {
      api("/v1/camera/chunk-area", Object.assign(playerField(), { off: true }));
    });
    $("tickrate").addEventListener("click", function () {
      send("/v1/tick-rate", function () { return { rate: L.parseTickRate(val("rate")) }; });
    });
    $("tlstart").addEventListener("click", function () {
      send("/v1/timelapse/start", function () { return L.buildTimelapseStartBody(poseFromInputs(), val("rate"), playerValue()); });
    });
    $("tlstop").addEventListener("click", function () {
      api("/v1/timelapse/stop", playerField());
    });

    /* ----- bookmarks ----- */

    function renderBookmarks() {
      var list = $("bookmarks-list");
      list.textContent = "";
      if (bookmarks.length === 0) {
        var li = document.createElement("li");
        li.textContent = "No bookmarks yet. Frame a pose, name it, and choose “Save current pose” (or Bookmark a player row).";
        list.appendChild(li);
        return;
      }
      bookmarks.forEach(function (bookmark) {
        var li = document.createElement("li");
        var span = document.createElement("span");
        span.textContent = bookmark.name + " — " + L.formatPose(bookmark);
        li.appendChild(span);
        li.appendChild(document.createTextNode(" "));
        li.appendChild(makeButton("Use", function () {
          setPoseInputs(bookmark);
          setOut("Loaded bookmark \"" + bookmark.name + "\" into the pose fields.");
        }));
        li.appendChild(makeButton("Edit", function () {
          setPoseInputs(bookmark);
          $("bookmark-name").value = bookmark.name;
          setOut("Editing \"" + bookmark.name + "\": adjust the pose fields, then “Save current pose” overwrites this bookmark (same name).");
        }));
        li.appendChild(makeButton("+ Path", function () {
          if (addKeyframe({ name: bookmark.name, x: bookmark.x, y: bookmark.y, z: bookmark.z, yaw: bookmark.yaw, pitch: bookmark.pitch })) {
            setOut("Added bookmark \"" + bookmark.name + "\" as a path keyframe.");
          }
        }));
        li.appendChild(makeButton("Delete", function () {
          bookmarks = L.deleteBookmark(bookmarks, bookmark.name);
          L.saveBookmarks(storage, L.BOOKMARKS_KEY, bookmarks);
          renderBookmarks();
          setOut("Deleted bookmark \"" + bookmark.name + "\".");
        }));
        list.appendChild(li);
      });
    }

    $("bookmark-save").addEventListener("click", function () {
      var name = val("bookmark-name").trim();
      if (!name) { setOut("error: enter a bookmark name first"); return; }
      var pose;
      try {
        var p = poseFromInputs();
        bookmarks = L.upsertBookmark(bookmarks, { name: name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch });
      } catch (e) { reportError(e); return; }
      L.saveBookmarks(storage, L.BOOKMARKS_KEY, bookmarks);
      renderBookmarks();
      setOut("Saved bookmark \"" + name + "\" (stored locally in this browser only; no token is stored).");
    });

    /* ----- path builder ----- */

    function renderKeyframes() {
      var list = $("keyframes-list");
      list.textContent = "";
      if (keyframes.length === 0) {
        var li = document.createElement("li");
        li.textContent = "No keyframes yet. Add the current pose, use a player row’s “+ Path”, or a bookmark’s “+ Path”.";
        list.appendChild(li);
        return;
      }
      keyframes.forEach(function (kf, index) {
        var li = document.createElement("li");
        var span = document.createElement("span");
        span.textContent = "#" + (index + 1) + (kf.name ? " " + kf.name + " — " : " — ") + L.formatPose(kf);
        li.appendChild(span);
        li.appendChild(document.createTextNode(" "));
        li.appendChild(makeButton("Use", function () { setPoseInputs(kf); }));
        li.appendChild(makeButton("Up", function () {
          keyframes = L.moveItem(keyframes, index, -1);
          L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes); renderKeyframes();
        }, index === 0));
        li.appendChild(makeButton("Down", function () {
          keyframes = L.moveItem(keyframes, index, 1);
          L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes); renderKeyframes();
        }, index === keyframes.length - 1));
        li.appendChild(makeButton("Delete", function () {
          keyframes = L.removeItemAt(keyframes, index);
          L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes); renderKeyframes();
        }));
        list.appendChild(li);
      });
    }

    $("path-add-current").addEventListener("click", function () {
      try {
        var p = poseFromInputs();
        var point = L.poseToPathPoint(p);
        var name = val("bookmark-name").trim();
        if (addKeyframe({ name: name || undefined, x: point[0], y: point[1], z: point[2], yaw: point[3], pitch: point[4] })) {
          setOut("Added current pose as keyframe #" + keyframes.length + ".");
        }
      } catch (e) { reportError(e); }
    });

    $("path-send").addEventListener("click", function () {
      send("/v1/camera/path", function () {
        return L.buildPathBody(keyframes, val("path-duration"), playerValue());
      });
    });
    $("path-stop").addEventListener("click", function () {
      api("/v1/camera/stop", playerField());
    });
    $("path-clear").addEventListener("click", function () {
      keyframes = [];
      L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes);
      renderKeyframes();
      setOut("Cleared all path keyframes (this does not stop a running camera path; use Stop camera for that).");
    });

    /* ----- scout export ----- */

    function generateExport() {
      var data = L.buildScoutExport({
        bookmarks: bookmarks,
        keyframes: keyframes,
        durationMs: val("path-duration"),
        player: playerValue() || undefined,
        viewerUrl: viewerUrl || undefined,
      });
      $("export-out").value = JSON.stringify(data, null, 2);
      return data;
    }

    $("export-generate").addEventListener("click", function () {
      try { generateExport(); setOut("Generated scout export below (bookmarks + keyframes/path points; no token included)."); }
      catch (e) { reportError(e); }
    });

    $("export-copy").addEventListener("click", async function () {
      try {
        if (!$("export-out").value) generateExport();
        var text = $("export-out").value;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          setOut("Copied scout export to the clipboard.");
        } else {
          $("export-out").select();
          setOut("Clipboard API unavailable here — the export is selected; press Ctrl/Cmd+C to copy.");
        }
      } catch (e) { reportError(e); }
    });

    $("export-download").addEventListener("click", function () {
      try {
        if (!$("export-out").value) generateExport();
        var blob = new Blob([$("export-out").value], { type: "application/json" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "livecam-scouting.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setOut("Downloaded livecam-scouting.json.");
      } catch (e) { reportError(e); }
    });

    /* ----- external viewer ----- */

    function setViewerStatus(text) { $("viewer-status").textContent = text; }

    function persistViewerUrl() {
      viewerUrl = L.saveViewerUrl(storage, L.VIEWER_URL_KEY, val("viewer-url"));
      if (viewerUrl) $("viewer-url").value = viewerUrl;
      return viewerUrl;
    }

    $("viewer-save").addEventListener("click", function () {
      try {
        persistViewerUrl();
        setViewerStatus(viewerUrl
          ? "Saved viewer URL locally (non-secret). The viewer is external Horizon Web/native rendering — this mod page does not render video."
          : "Viewer URL cleared. This mod page is the control/scouting cockpit and does not render video.");
      } catch (e) { setViewerStatus("error: " + e.message); }
    });
    $("viewer-url").addEventListener("change", function () {
      try { persistViewerUrl(); } catch (e) { setViewerStatus("error: " + e.message); }
    });

    $("viewer-open").addEventListener("click", function () {
      try {
        var url = persistViewerUrl();
        if (!url) { setViewerStatus("Enter a viewer URL first (e.g. your Horizon Web page). This mod page does not render video — the viewer is external."); return; }
        setViewerStatus(L.openViewerInNewTab(url).message);
      } catch (e) { setViewerStatus("error: " + e.message); }
    });

    $("viewer-toggle").addEventListener("click", function () {
      try {
        var wrap = $("viewer-frame-wrap");
        var frame = $("viewer-frame");
        if (viewerFrameVisible) {
          viewerFrameVisible = false;
          wrap.hidden = true;
          frame.src = "";
          $("viewer-toggle").textContent = "Show viewer iframe";
          setViewerStatus("Viewer iframe hidden.");
          return;
        }
        var url = persistViewerUrl();
        if (!url) { setViewerStatus("Enter a viewer URL first (e.g. your Horizon Web page). This mod page does not render video — the viewer is external."); return; }
        frame.src = url;
        wrap.hidden = false;
        viewerFrameVisible = true;
        $("viewer-toggle").textContent = "Hide viewer iframe";
        setViewerStatus("Showing the external viewer in an iframe. Rendering is done by that external Horizon Web/native viewer, not by this mod server. If cross-origin or mixed-content rules block it, use “Open in new tab” instead.");
      } catch (e) { setViewerStatus("error: " + e.message); }
    });

    /* ----- init ----- */

    if (viewerUrl) {
      $("viewer-url").value = viewerUrl;
      setViewerStatus("Viewer URL restored from local storage. The viewer is external Horizon Web/native rendering — this mod page does not render video.");
    }
    renderPlayers([]);
    renderBookmarks();
    renderKeyframes();
  }

  if (typeof document !== "undefined" && document.getElementById && document.getElementById("token")) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initPanel);
    } else {
      initPanel();
    }
  }
})();
