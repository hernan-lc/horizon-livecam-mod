#!/usr/bin/env python3
"""Development harness for the multi-biome cinematic feasibility probe.

This is NOT part of the runtime mod. It reuses the browser/relay helpers in
``tools/validate_browser_recording.py`` to drive one long-lived Horizon Web
browser session through several scouted seed-1234 scenes: teleport the
camera body, stage entities with the dedicated server's admin API, prove
the browser client is tracking each expected kind via its ``mobs`` control,
screenshot each scene, exercise one timelapse/``.mcpr`` movement probe and
short camera paths elsewhere, then clean up and write ``summary.json``.

Both the livecam mod token and the server admin token are read without ever
being printed; every recorded error/log string is scrubbed. Visual quality
(screenshot brightness/variance) is evidence only -- a suspicious screenshot
alone does not fail a scene whose entities and chunk loading are proven.

Example (dev/test environments only):

    LIVECAM_TOKEN=... python3 tools/cinematic_probe.py \
        --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
        --web-root /path/to/horizon --resources /path/to/resources \
        --out-dir /tmp/cinematic-probe
"""

import argparse
import json
import math
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

_TOOLS_DIR = Path(__file__).resolve().parent
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

try:
    import validate_browser_recording as _vbr
except Exception:  # pragma: no cover - exercised only without the sibling file
    _vbr = None

if _vbr is not None:
    HarnessError = _vbr.HarnessError
    scrub = _vbr.scrub
    remember_secret = _vbr.remember_secret
else:  # pragma: no cover - the sibling harness is part of this repo
    _SECRETS = []

    class HarnessError(Exception):
        """Fatal harness failure with a user-facing message."""

    def scrub(text):
        out = str(text)
        for secret in _SECRETS:
            if secret:
                out = out.replace(secret, "***")
        return out

    def remember_secret(value):
        if value and value not in _SECRETS:
            _SECRETS.append(value)


MOVEMENT_THRESHOLD = 0.15
ENTITY_MATCH_RADIUS = 24
# Unique NBT tag carried only by entities summoned by this probe. Cleanup
# kills by this tag (never by kind+distance alone), so natural wildlife is
# never killed and staged entities that wandered off are still cleaned up.
PROBE_TAG = "livecam_probe"
READY_MIN_CONSECUTIVE_POLLS = 2
READY_MIN_ELAPSED_S = 4.0
SCENE_LOADED_TIMEOUT = 90
SCENE_SETTLE_SECONDS = 2
PATH_END_TOLERANCE = 0.5
NEAR_BLACK_MEAN = 10.0
LOW_VARIANCE_STDDEV = 2.5
SMALL_SCREENSHOT_BYTES = 4096

_ADMIN_FAILURE_MARKERS = (
    "not loaded",
    "no entity was found",
    "unknown command",
    "failed to",
    "could not",
    "invalid",
    "syntax",
    "error",
)


# ---------------------------------------------------------------------------
# Pure helpers (no browser/server; covered by test_cinematic_probe.py)
# ---------------------------------------------------------------------------


def normalize_kind(kind):
    """Normalize an entity kind: lowercase, strip whitespace/namespace."""
    if kind is None:
        return ""
    text = str(kind).strip().strip("\"'").lower()
    if ":" in text:
        text = text.rsplit(":", 1)[-1]
    return text.strip()


def _as_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _extract_pos(entry):
    """Best-effort [x, y, z] floats from a mob entry, else None."""
    if not isinstance(entry, dict):
        return None
    for key in ("pos", "position", "location"):
        pos = entry.get(key)
        if isinstance(pos, (list, tuple)) and len(pos) >= 3:
            values = [_as_float(pos[0]), _as_float(pos[1]), _as_float(pos[2])]
            if all(v is not None for v in values):
                return values
        if isinstance(pos, dict):
            values = [_as_float(pos.get("x")), _as_float(pos.get("y")), _as_float(pos.get("z"))]
            if all(v is not None for v in values):
                return values
    return None


def _entry_kind(entry):
    if not isinstance(entry, dict):
        return ""
    for key in ("kind", "type", "entity_type", "entityType", "name"):
        if entry.get(key):
            return normalize_kind(entry[key])
    return ""


def _entry_id(entry):
    if not isinstance(entry, dict):
        return None
    for key in ("id", "entity_id", "entityId", "uuid"):
        value = entry.get(key)
        if value is not None and str(value).strip() != "":
            return str(value)
    return None


def try_parse_json(text, fallback=None):
    if isinstance(text, (dict, list)):
        return text
    try:
        return json.loads(text)
    except Exception:
        return fallback


def extract_mob_entries(payload):
    """Normalize a `mobs` answer (dict/list/JSON string) to entry dicts."""
    if payload is None:
        return []
    if isinstance(payload, str):
        parsed = try_parse_json(payload, None)
        return extract_mob_entries(parsed) if parsed is not None else []
    if isinstance(payload, list):
        return [entry for entry in payload if isinstance(entry, dict)]
    if isinstance(payload, dict):
        for key in ("near", "entities", "mobs", "tracked", "nearby", "list"):
            value = payload.get(key)
            if isinstance(value, list):
                return [entry for entry in value if isinstance(entry, dict)]
        if _entry_kind(payload) or _entry_id(payload) is not None:
            return [payload]
    return []


def horizontal_distance(pos, center):
    """XZ-plane distance between pos and center (None if unusable)."""
    if pos is None or center is None or len(pos) < 3 or len(center) < 3:
        return None
    dx = _as_float(pos[0])
    dz = _as_float(pos[2])
    cx = _as_float(center[0])
    cz = _as_float(center[2])
    if None in (dx, dz, cx, cz):
        return None
    return math.hypot(dx - cx, dz - cz)


def distance_3d(pos_a, pos_b):
    if pos_a is None or pos_b is None:
        return None
    return math.sqrt(
        (_as_float(pos_a[0]) - _as_float(pos_b[0])) ** 2
        + (_as_float(pos_a[1]) - _as_float(pos_b[1])) ** 2
        + (_as_float(pos_a[2]) - _as_float(pos_b[2])) ** 2
    )


def filter_entities_by_kind_and_distance(entries, expected_kinds, center, radius=ENTITY_MATCH_RADIUS):
    """Entries whose normalized kind is expected and within radius of center.

    Distance is horizontal (XZ): entities summoned with motion_blocking sit
    on the local surface, whose Y may differ from the scouted center Y, so
    an XZ radius is the useful tracking criterion. Returned dicts are copies
    annotated with ``normalized_kind`` and ``distance_to_center``.
    """
    expected = {normalize_kind(k) for k in (expected_kinds or []) if normalize_kind(k)}
    matched = []
    for entry in extract_mob_entries(entries):
        kind = _entry_kind(entry)
        if kind not in expected:
            continue
        pos = _extract_pos(entry)
        dist = horizontal_distance(pos, center)
        if pos is None or dist is None or dist > radius:
            continue
        annotated = dict(entry)
        annotated["normalized_kind"] = kind
        annotated["distance_to_center"] = round(dist, 3)
        matched.append(annotated)
    return matched


def evaluate_entity_visibility(payload, expected_kinds, center, radius=ENTITY_MATCH_RADIUS):
    """Compare a `mobs` payload against expected kinds near center."""
    expected = []
    for kind in expected_kinds or []:
        normalized = normalize_kind(kind)
        if normalized and normalized not in expected:
            expected.append(normalized)
    entries = extract_mob_entries(payload)
    matched = filter_entities_by_kind_and_distance(entries, expected, center, radius=radius)
    present = []
    counts = {}
    for entry in matched:
        kind = entry["normalized_kind"]
        counts[kind] = counts.get(kind, 0) + 1
        if kind not in present:
            present.append(kind)
    missing = [kind for kind in expected if kind not in counts]
    sanitized = []
    for entry in matched:
        sanitized.append(
            {
                "id": _entry_id(entry),
                "kind": entry["normalized_kind"],
                "pos": _extract_pos(entry),
                "distance_to_center": entry.get("distance_to_center"),
            }
        )
    return {
        "expected_kinds": expected,
        "present_kinds": sorted(present),
        "missing_kinds": missing,
        "count_by_kind": counts,
        "matched": sanitized,
        "matched_count": len(sanitized),
        "total_tracked": len(entries),
        "radius": radius,
        "passed": bool(expected) and not missing,
    }


def match_entities(payload, expected_kinds, center, radius=ENTITY_MATCH_RADIUS):
    """Alias for evaluate_entity_visibility (matching + verdict in one)."""
    return evaluate_entity_visibility(payload, expected_kinds, center, radius=radius)


def count_moved_entities(before, after, threshold=MOVEMENT_THRESHOLD):
    """Count entities that moved, matched only by a stable entity id.

    Movement is the 3D distance between positions strictly greater than
    ``threshold`` blocks (default 0.15). A before/after pair counts only
    when both entries share the same non-empty entity id: a nearest
    same-kind fallback would invent movement when one entity is untracked
    and a different one is newly tracked. Unmatched before/after entries
    are ignored. Accepts raw payloads or entry lists.
    """
    before_entries = extract_mob_entries(before)
    after_entries = extract_mob_entries(after)
    by_id = {}
    for entry in before_entries:
        entry_id = _entry_id(entry)
        if entry_id is not None and entry_id not in by_id:
            by_id[entry_id] = entry
    used_ids = set()
    moved = []
    matched_count = 0
    for entry in after_entries:
        entry_id = _entry_id(entry)
        if entry_id is None or entry_id in used_ids:
            continue
        before_entry = by_id.get(entry_id)
        if before_entry is None:
            continue
        after_pos = _extract_pos(entry)
        before_pos = _extract_pos(before_entry)
        dist = distance_3d(before_pos, after_pos)
        if dist is None:
            continue
        used_ids.add(entry_id)
        matched_count += 1
        if dist > threshold:
            moved.append(
                {
                    "id": entry_id,
                    "kind": _entry_kind(entry) or _entry_kind(before_entry),
                    "before": before_pos,
                    "after": after_pos,
                    "distance": round(dist, 4),
                }
            )
    return {
        "moved_count": len(moved),
        "matched_count": matched_count,
        "threshold": threshold,
        "moved": moved,
    }


def count_moved_mobs(before, after, threshold=MOVEMENT_THRESHOLD):
    """Convenience int form of count_moved_entities."""
    return count_moved_entities(before, after, threshold=threshold)["moved_count"]


def movement_for_scene(
    before_payload,
    after_payload,
    expected_kinds,
    center,
    radius=ENTITY_MATCH_RADIUS,
    threshold=MOVEMENT_THRESHOLD,
):
    """Count moved entities among staged/expected scene entities only.

    Both payloads are first filtered by expected kind and distance to
    ``center`` (see :func:`filter_entities_by_kind_and_distance`), then
    :func:`count_moved_entities` runs on the filtered lists. Movement by
    unrelated client-tracked entities elsewhere, or by other kinds near
    the center, therefore cannot satisfy a scene/timelapse probe.
    """
    expected = []
    for kind in expected_kinds or []:
        normalized = normalize_kind(kind)
        if normalized and normalized not in expected:
            expected.append(normalized)
    before_filtered = filter_entities_by_kind_and_distance(
        before_payload, expected, center, radius=radius
    )
    after_filtered = filter_entities_by_kind_and_distance(
        after_payload, expected, center, radius=radius
    )
    result = count_moved_entities(before_filtered, after_filtered, threshold=threshold)
    result["expected_kinds"] = expected
    result["radius"] = radius
    result["before_filtered_count"] = len(before_filtered)
    result["after_filtered_count"] = len(after_filtered)
    return result


def pending_chunks_is_nonzero(value):
    """True when a pending-chunks value reports work still to stream."""
    if value is None or value is False:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, (list, tuple, dict, set, str)):
        return len(value) > 0
    return bool(value)


def evaluate_timelapse_criteria(
    recording_active=None,
    packet_count=None,
    status_available=None,
    status_error=None,
    after_evaluation=None,
    movement=None,
    mcpr_valid=None,
    mcpr_error=None,
    threshold=MOVEMENT_THRESHOLD,
):
    """Evaluate every timelapse PASS criterion; unavailable counts as fail.

    All of these must hold for a timelapse PASS (a structurally valid
    ``.mcpr`` alone is not enough):

    * recording status was available and shows recording active and/or
      packet_count > 0;
    * every expected kind is still present after the timelapse
      (``after_evaluation`` from :func:`evaluate_entity_visibility`);
    * at least one filtered/staged entity moved beyond ``threshold``
      (``movement`` from :func:`movement_for_scene`);
    * the ``.mcpr`` was recovered and is structurally valid.

    Each failing/unavailable criterion contributes an exact reason string
    to ``failure_reasons``; ``passed`` is True only when there are none.
    """
    failure_reasons = []
    criteria = {}

    # --- recording active / packet count ---------------------------------
    if isinstance(packet_count, bool):
        packet_count = None
    packet_gt0 = (
        packet_count is not None
        and _as_float(packet_count) is not None
        and float(packet_count) > 0
    )
    if status_available is None:
        status_available = not status_error and (
            recording_active is not None or packet_count is not None
        )
    status_available = bool(status_available) and not status_error
    if status_error:
        failure_reasons.append("recording status unavailable: %s" % scrub(status_error))
        recording_ok = False
    elif not status_available:
        failure_reasons.append("recording status unavailable")
        recording_ok = False
    elif recording_active is None and packet_count is None:
        failure_reasons.append(
            "recording status unavailable: status answer had no active flag or packet count"
        )
        recording_ok = False
    elif recording_active is True or packet_gt0:
        recording_ok = True
    elif recording_active is False:
        failure_reasons.append(
            "recording is not active and packet_count is not > 0 (packet_count=%r)"
            % (packet_count,)
        )
        recording_ok = False
    else:
        failure_reasons.append(
            "packet_count is not > 0 (packet_count=%r, recording_active=%r)"
            % (packet_count, recording_active)
        )
        recording_ok = False
    criteria["recording_status_active_or_packets_gt0"] = recording_ok

    # --- every expected kind still present after the timelapse ----------
    present_kinds = None
    missing_kinds = None
    kinds_ok = False
    if after_evaluation is None:
        failure_reasons.append(
            "after-timelapse entity evaluation unavailable: "
            "expected kinds still present could not be verified"
        )
    elif isinstance(after_evaluation, bool):
        missing_kinds = []
        if after_evaluation:
            kinds_ok = True
        else:
            failure_reasons.append(
                "expected kinds missing after timelapse: after evaluation did not pass"
            )
    elif isinstance(after_evaluation, dict):
        present_raw = after_evaluation.get("present_kinds")
        if isinstance(present_raw, list):
            present_kinds = [normalize_kind(k) for k in present_raw if normalize_kind(k)]
        missing_raw = after_evaluation.get("missing_kinds")
        if isinstance(missing_raw, list):
            missing_kinds = [normalize_kind(k) for k in missing_raw if normalize_kind(k)]
        elif present_kinds is not None and isinstance(after_evaluation.get("expected_kinds"), list):
            expected_norm = []
            for kind in after_evaluation["expected_kinds"]:
                normalized = normalize_kind(kind)
                if normalized and normalized not in expected_norm:
                    expected_norm.append(normalized)
            missing_kinds = [k for k in expected_norm if k not in present_kinds]
        if missing_kinds is None:
            if after_evaluation.get("passed") is True:
                missing_kinds = []
                kinds_ok = True
            else:
                failure_reasons.append(
                    "after-timelapse entity evaluation unavailable: "
                    "no missing_kinds/present_kinds to verify expected kinds"
                )
        elif missing_kinds:
            failure_reasons.append(
                "expected kinds missing after timelapse: %s" % ", ".join(missing_kinds)
            )
        elif after_evaluation.get("passed") is False:
            failure_reasons.append(
                "expected kinds missing after timelapse: after evaluation did not pass"
            )
        else:
            kinds_ok = True
    else:
        failure_reasons.append(
            "after-timelapse entity evaluation unavailable: unusable evaluation %r"
            % (after_evaluation,)
        )
    criteria["expected_kinds_present_after"] = kinds_ok

    # --- at least one filtered/staged entity moved -----------------------
    moved_count = None
    effective_threshold = threshold
    if isinstance(movement, dict):
        if movement.get("threshold") is not None:
            effective_threshold = movement["threshold"]
        raw_moved = movement.get("moved_count")
        if raw_moved is None and isinstance(movement.get("moved"), list):
            raw_moved = len(movement["moved"])
        if not isinstance(raw_moved, bool) and raw_moved is not None and _as_float(raw_moved) is not None:
            moved_count = int(float(raw_moved))
    elif isinstance(movement, (int, float)) and not isinstance(movement, bool):
        moved_count = int(movement)
    if movement is None or moved_count is None:
        failure_reasons.append(
            "filtered entity movement unavailable: moved_count could not be determined"
        )
        moved_ok = False
    elif moved_count > 0:
        moved_ok = True
    else:
        failure_reasons.append(
            "no filtered/staged entity moved beyond threshold %s (moved_count=0)"
            % (effective_threshold,)
        )
        moved_ok = False
    criteria["filtered_entity_moved"] = moved_ok

    # --- .mcpr recovered and structurally valid --------------------------
    if mcpr_error:
        failure_reasons.append(".mcpr not recovered or invalid: %s" % scrub(mcpr_error))
        mcpr_ok = False
    elif mcpr_valid is True:
        mcpr_ok = True
    elif mcpr_valid is False:
        failure_reasons.append(".mcpr not recovered or invalid")
        mcpr_ok = False
    else:
        failure_reasons.append(".mcpr validity unavailable: recording was not recovered/validated")
        mcpr_ok = False
    criteria["mcpr_valid"] = mcpr_ok

    passed = not failure_reasons and all(criteria.values())
    return {
        "passed": passed,
        "status": "PASS" if passed else "FAIL",
        "criteria": criteria,
        "failure_reasons": failure_reasons,
        "recording_active": recording_active,
        "packet_count": packet_count,
        "recording_status_available": status_available,
        "after_present_kinds": present_kinds,
        "after_missing_kinds": missing_kinds,
        "moved_count": moved_count,
        "threshold": effective_threshold,
        "mcpr_valid": mcpr_ok,
    }


# Alias with the other natural name for the same strict-criteria check.
evaluate_timelapse_pass = evaluate_timelapse_criteria


def classify_screenshot_metrics(mean_brightness=None, stddev=None, file_bytes=None):
    """Classify screenshot metrics as ok / near_black / low_variance / ...

    Thresholds are deliberately evidence-grade, not a beauty contest: a
    near-black mean (<10/255) or a flat frame (stddev <2.5) is suspicious.
    Without pixel metrics, only a tiny file is suspicious.
    """
    labels = []
    mean = _as_float(mean_brightness) if mean_brightness is not None else None
    spread = _as_float(stddev) if stddev is not None else None
    if mean is not None and mean < NEAR_BLACK_MEAN:
        labels.append("near_black")
    if spread is not None and spread < LOW_VARIANCE_STDDEV:
        labels.append("low_variance")
    if labels:
        return "_".join(labels)
    if mean is not None or spread is not None:
        return "ok"
    if file_bytes is not None and _as_float(file_bytes) is not None:
        if float(file_bytes) < SMALL_SCREENSHOT_BYTES:
            return "suspicious_small_file"
    return "unknown"


def is_suspicious_screenshot(metrics):
    """True when a metrics dict (or classification string) looks wrong."""
    if isinstance(metrics, str):
        return metrics not in ("ok", "unknown", "")
    if not isinstance(metrics, dict):
        return False
    classification = metrics.get("classification")
    if classification:
        return classification not in ("ok", "unknown")
    return (
        classify_screenshot_metrics(
            metrics.get("mean_brightness"), metrics.get("stddev"), metrics.get("bytes")
        )
        not in ("ok", "unknown")
    )


def analyze_screenshot(path):
    """Record size + (Pillow permitting) mean/stddev for a screenshot file.

    Pillow is optional: without it (or on an unreadable file) the result is
    a file-size-only heuristic with ``image_analysis: unavailable``.
    """
    target = Path(path)
    try:
        size = target.stat().st_size
    except OSError:
        size = 0
    info = {
        "path": str(target),
        "bytes": size,
        "mean_brightness": None,
        "stddev": None,
        "image_analysis": "unavailable",
    }
    if size <= 0:
        info["classification"] = classify_screenshot_metrics(file_bytes=size)
        info["suspicious"] = True
        return info
    try:
        from PIL import Image, ImageStat
    except Exception:
        info["classification"] = classify_screenshot_metrics(file_bytes=size)
        info["suspicious"] = is_suspicious_screenshot(info)
        return info
    try:
        with Image.open(target) as image:
            gray = image.convert("L")
            stats = ImageStat.Stat(gray)
            mean = float(stats.mean[0]) if stats.mean else 0.0
            spread = float(stats.stddev[0]) if stats.stddev else 0.0
    except Exception:
        info["classification"] = classify_screenshot_metrics(file_bytes=size)
        info["suspicious"] = is_suspicious_screenshot(info)
        return info
    info["mean_brightness"] = round(mean, 3)
    info["stddev"] = round(spread, 3)
    info["image_analysis"] = "pillow"
    info["classification"] = classify_screenshot_metrics(mean, spread, size)
    info["suspicious"] = is_suspicious_screenshot(info)
    return info


def _fmt_num(value):
    number = float(value)
    if number.is_integer():
        return str(int(number))
    return ("%.3f" % number).rstrip("0").rstrip(".")


def _offset_xyz(raw):
    values = list(raw) if isinstance(raw, (list, tuple)) else []
    if len(values) == 2:
        return float(values[0]), 0.0, float(values[1])
    if len(values) >= 3:
        return float(values[0]), float(values[1]), float(values[2])
    return 0.0, 0.0, 0.0


def _kind_of(spec):
    if isinstance(spec, str):
        return normalize_kind(spec)
    if isinstance(spec, dict):
        for key in ("kind", "type", "entity_type"):
            if spec.get(key):
                return normalize_kind(spec[key])
    return ""


def _probe_nbt():
    """NBT fragment tagging a summoned entity as probe-staged."""
    return '{PersistenceRequired:1b,Tags:["%s"]}' % PROBE_TAG


def build_summon_commands(summons, center, direct=False):
    """Summon command lines for summon specs around center.

    Every summoned entity carries ``PersistenceRequired:1b`` plus the
    unique probe tag (``Tags:["livecam_probe"]``) so cleanup can kill
    exactly the staged entities wherever they have wandered.

    Default form places via motion_blocking (needs a loaded chunk)::

        execute positioned X 0 Z positioned over motion_blocking run
        summon minecraft:kind ~ ~ ~ {PersistenceRequired:1b,Tags:["livecam_probe"]}

    ``direct=True`` is the fallback with the configured Y::

        summon minecraft:kind X Y Z {PersistenceRequired:1b,Tags:["livecam_probe"]}
    """
    lines = []
    for spec in summons or []:
        kind = _kind_of(spec)
        if not kind:
            continue
        raw_offset = spec.get("offset") if isinstance(spec, dict) else [0, 0, 0]
        dx, dy, dz = _offset_xyz(raw_offset)
        x = float(center[0]) + dx
        y = float(center[1]) + dy
        z = float(center[2]) + dz
        if direct:
            lines.append(
                "summon minecraft:%s %s %s %s %s"
                % (kind, _fmt_num(x), _fmt_num(y), _fmt_num(z), _probe_nbt())
            )
        else:
            lines.append(
                "execute positioned %s 0 %s positioned over motion_blocking run "
                "summon minecraft:%s ~ ~ ~ %s"
                % (_fmt_num(x), _fmt_num(z), kind, _probe_nbt())
            )
    return lines


def build_tag_kill_command():
    """Single tag-only kill command for all probe-staged entities."""
    return "kill @e[tag=%s]" % PROBE_TAG


def build_kill_commands(expected_kinds=None, center=None, radius=None):
    """Tag-constrained kill commands, one per unique kind.

    ``center``/``radius`` are accepted only for backward compatibility and
    are intentionally unused: cleanup must kill only entities carrying the
    probe tag (never untagged natural entities near a scene center), and
    must not miss staged entities that wandered outside any radius. With
    no kinds, a single tag-only command is returned.
    """
    lines = []
    seen = []
    for kind in expected_kinds or []:
        normalized = normalize_kind(kind)
        if not normalized or normalized in seen:
            continue
        seen.append(normalized)
        lines.append("kill @e[type=minecraft:%s,tag=%s]" % (normalized, PROBE_TAG))
    if not lines:
        lines.append(build_tag_kill_command())
    return lines


def yaw_pitch_towards(from_pos, target):
    """Minecraft [yaw, pitch] aiming from_pos at target (pitch + = down)."""
    dx = float(target[0]) - float(from_pos[0])
    dy = float(target[1]) - float(from_pos[1])
    dz = float(target[2]) - float(from_pos[2])
    yaw = math.degrees(math.atan2(-dx, dz))
    horizontal = math.hypot(dx, dz)
    if horizontal == 0:
        pitch = 90.0 if dy < 0 else (-90.0 if dy > 0 else 0.0)
    else:
        pitch = -math.degrees(math.atan2(dy, horizontal))
    pitch = max(-90.0, min(90.0, pitch))
    return [round(yaw, 1), round(pitch, 1)]


def far_vantage_for_center(center, dx=320, dz=320, dy=40):
    """Body pose far from center, for the VM-54 view-center-only probe."""
    far = [float(center[0]) + dx, float(center[1]) + dy, float(center[2]) + dz]
    yaw, pitch = yaw_pitch_towards(far, center)
    return [far[0], far[1], far[2], yaw, pitch]


def evaluate_vm54(far_evaluation=None, near_evaluation=None, far_ready=None, near_passed=None):
    """Judge the VM-54 far/near comparison from entity evaluations.

    ``far_ready`` must be True before far tracking is interpreted at all:
    when it is explicitly False the result is BLOCKED/inconclusive, never
    a comparison. Labels are precise about the far result:

    * no expected kinds missing -> ``entities_present_when_body_far``;
    * near body did not pass (and far was not fully present) ->
      ``entities_incomplete_when_body_near``;
    * every expected kind missing far (``matched_count == 0``) and near
      passed -> ``entities_absent_when_body_far_present_when_body_near``;
    * only some kinds missing far and near passed ->
      ``entities_partially_absent_when_body_far_present_when_body_near``.
    """
    if far_ready is False:
        return {
            "status": "BLOCKED",
            "comparison": "inconclusive_far_body_not_loaded",
            "reason": "far readiness did not pass before far tracking; VM-54 inconclusive",
        }
    if not isinstance(far_evaluation, dict) or not far_evaluation:
        return {
            "status": "BLOCKED",
            "comparison": None,
            "reason": "far mobs query returned no evaluation; VM-54 inconclusive",
        }
    if near_passed is None:
        if isinstance(near_evaluation, bool):
            near_passed = near_evaluation
        elif isinstance(near_evaluation, dict):
            near_passed = near_evaluation.get("passed")
        else:
            near_passed = None
    far_missing = []
    for kind in far_evaluation.get("missing_kinds") or []:
        normalized = normalize_kind(kind)
        if normalized and normalized not in far_missing:
            far_missing.append(normalized)
    far_present = []
    for kind in far_evaluation.get("present_kinds") or []:
        normalized = normalize_kind(kind)
        if normalized and normalized not in far_present:
            far_present.append(normalized)
    # An evaluation with no present kinds recorded is not evidence of
    # presence; fall through to the near-completeness check below.
    comparison = "entities_present_when_body_far" if not far_missing and far_present else None
    if comparison is None:
        if near_passed is not True:
            comparison = "entities_incomplete_when_body_near"
        else:
            matched_count = far_evaluation.get("matched_count")
            if matched_count is None and isinstance(far_evaluation.get("matched"), list):
                matched_count = len(far_evaluation["matched"])
            expected = []
            for kind in far_evaluation.get("expected_kinds") or []:
                normalized = normalize_kind(kind)
                if normalized and normalized not in expected:
                    expected.append(normalized)
            total_absent = (
                matched_count == 0
                or (not far_present and bool(expected) and set(expected) <= set(far_missing))
                or (not far_present and not expected)
            )
            if total_absent:
                comparison = "entities_absent_when_body_far_present_when_body_near"
            else:
                comparison = "entities_partially_absent_when_body_far_present_when_body_near"
    return {
        "status": "DONE",
        "comparison": comparison,
        "reason": "far query completed; near comparison recorded after body-near query",
    }


def scene_failure_reasons(scene_result, expected_kinds=None, designated_timelapse=False, skip_recording=False):
    """Exact failure reasons for a scene result dict (empty list == PASS).

    ``staging_all_succeeded`` is a pass criterion in its own right:
    entity visibility can pass via natural entities even when a summon
    failed, and that must not pass the scene.
    """
    result = scene_result if isinstance(scene_result, dict) else {}
    expected = []
    for kind in expected_kinds if expected_kinds is not None else result.get("expected_kinds", []):
        normalized = normalize_kind(kind)
        if normalized and normalized not in expected:
            expected.append(normalized)
    reasons = []
    loaded = result.get("loaded") if isinstance(result.get("loaded"), dict) else {}
    if not loaded.get("passed"):
        reasons.append("browser did not report loaded/no-pending state within timeout")
    if not result.get("staging_all_succeeded"):
        reasons.append("staging_all_succeeded=False: staging did not fully succeed for all summoned entities")
    if not result.get("entity_visibility_passed"):
        entity_match = result.get("entity_match") if isinstance(result.get("entity_match"), dict) else {}
        missing = entity_match.get("missing_kinds") or expected
        reasons.append("missing expected kinds in browser tracking: %s" % ", ".join(missing))
    if designated_timelapse and not skip_recording:
        timelapse = result.get("timelapse") if isinstance(result.get("timelapse"), dict) else {}
        if not timelapse.get("passed"):
            reasons.append("timelapse/.mcpr probe failed")
    if not designated_timelapse:
        path = result.get("path") if isinstance(result.get("path"), dict) else {}
        if not path.get("passed"):
            reasons.append("camera path probe failed")
    return reasons


def run_with_cleanup(body, cleanup, on_error=None, on_cleanup_error=None):
    """Run ``body()`` then always attempt ``cleanup()``.

    Ordinary exceptions from the body are handed to ``on_error`` and
    ordinary cleanup errors to ``on_cleanup_error`` (both recorded by the
    caller, neither re-raised). Base exceptions such as
    ``KeyboardInterrupt`` still run the cleanup in the ``finally`` path
    and then propagate -- they are never swallowed here.
    """
    try:
        body()
    except Exception as error:
        if on_error is not None:
            on_error(error)
    finally:
        try:
            cleanup()
        except Exception as error:
            if on_cleanup_error is not None:
                on_cleanup_error(error)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def validate_scene_config(data):
    """Validate a scene fixture; raise ValueError with a plain message."""
    if not isinstance(data, dict) or not isinstance(data.get("scenes"), list) or not data["scenes"]:
        raise ValueError("scene config must be an object with a non-empty 'scenes' list")
    seen_ids = set()
    for scene in data["scenes"]:
        if not isinstance(scene, dict):
            raise ValueError("each scene must be an object")
        scene_id = scene.get("id")
        if not scene_id or not isinstance(scene_id, str):
            raise ValueError("each scene needs a string 'id'")
        if scene_id in seen_ids:
            raise ValueError("duplicate scene id %r" % scene_id)
        seen_ids.add(scene_id)
        center = scene.get("center")
        if not (isinstance(center, list) and len(center) == 3 and all(_is_number(v) for v in center)):
            raise ValueError("scene %r: 'center' must be [x, y, z] numbers" % scene_id)
        vantage = scene.get("vantage")
        if not (isinstance(vantage, list) and len(vantage) == 5 and all(_is_number(v) for v in vantage)):
            raise ValueError("scene %r: 'vantage' must be [x, y, z, yaw, pitch]" % scene_id)
        if not (-90 <= float(vantage[4]) <= 90):
            raise ValueError("scene %r: vantage pitch must be within -90..90" % scene_id)
        expected = scene.get("expected_kinds")
        if not (isinstance(expected, list) and expected and all(_kind_of(k) for k in expected)):
            raise ValueError("scene %r: 'expected_kinds' must be a non-empty list" % scene_id)
        summons = scene.get("summons")
        if not isinstance(summons, list) or not summons:
            raise ValueError("scene %r: 'summons' must be a non-empty list" % scene_id)
        for spec in summons:
            if not _kind_of(spec):
                raise ValueError("scene %r: a summon spec has no kind" % scene_id)
            offset = spec.get("offset") if isinstance(spec, dict) else None
            if not (
                isinstance(offset, list)
                and len(offset) in (2, 3)
                and all(_is_number(v) for v in offset)
            ):
                raise ValueError("scene %r: a summon 'offset' must be [dx, dy, dz] numbers" % scene_id)
        path = scene.get("path")
        if not (isinstance(path, list) and len(path) >= 2):
            raise ValueError("scene %r: 'path' needs at least two points" % scene_id)
        for point in path:
            if not (isinstance(point, list) and len(point) == 5 and all(_is_number(v) for v in point)):
                raise ValueError("scene %r: each path point must be [x, y, z, yaw, pitch]" % scene_id)
            if not (-90 <= float(point[4]) <= 90):
                raise ValueError("scene %r: path pitch must be within -90..90" % scene_id)
    return data


def load_scene_config(path):
    """Load and validate a scene fixture JSON file."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HarnessError("scene config does not exist: %s" % path)
    except (OSError, ValueError) as error:
        raise HarnessError("could not load scene config %s: %s" % (path, scrub(error)))
    try:
        return validate_scene_config(data)
    except ValueError as error:
        raise HarnessError("invalid scene config %s: %s" % (path, scrub(error)))


def _canonical_path(path):
    """Absolute, symlink-resolved form of a CLI path.

    Child processes (web serve/relay) run with cwd inside the web root, so
    a relative ``--web-root``/``--resources`` would otherwise be resolved
    again from the wrong directory.
    """
    return Path(path).expanduser().resolve()


def resolve_scene_config_path(path):
    """Resolve --scene-config, falling back to the sibling fixture."""
    candidate = Path(path)
    if candidate.exists():
        return candidate
    sibling = _TOOLS_DIR / candidate.name
    if sibling.exists():
        return sibling
    repo_relative = _TOOLS_DIR.parent / candidate
    if repo_relative.exists():
        return repo_relative
    return candidate


def extract_admin_output(payload):
    """Normalize a server-admin answer to a list of output lines."""
    if payload is None:
        return []
    if isinstance(payload, str):
        parsed = try_parse_json(payload, None)
        if parsed is not None and parsed != payload:
            return extract_admin_output(parsed)
        return [line for line in payload.splitlines() if line.strip()]
    if isinstance(payload, list):
        lines = []
        for item in payload:
            lines.extend(extract_admin_output(item))
        return lines
    if isinstance(payload, dict):
        for key in ("output", "outputs", "lines", "result", "results", "message", "messages", "text", "value"):
            if key in payload:
                return extract_admin_output(payload[key])
        if payload.get("error"):
            return [str(payload["error"])]
    return []


def admin_output_indicates_failure(text):
    lowered = str(text).lower()
    return any(marker in lowered for marker in _ADMIN_FAILURE_MARKERS)


def summarize_prometheus_lines(payload, limit=60):
    """Keep metric lines likely to describe TPS/players/chunks/entities."""
    if isinstance(payload, bytes):
        text = payload.decode("utf-8", "replace")
    elif isinstance(payload, list):
        text = "\n".join(str(item) for item in payload)
    else:
        text = str(payload or "")
    lines = []
    for raw in text.splitlines():
        line = scrub(raw).strip()
        if not line or line.startswith("#"):
            continue
        lowered = line.lower()
        if any(token in lowered for token in ("tps", "player", "chunk", "entit", "tick", "server")):
            lines.append(line[:300])
            if len(lines) >= limit:
                break
    return lines


# ---------------------------------------------------------------------------
# Server admin API (SERVER_DIR/.horizon/api.json; token never printed)
# ---------------------------------------------------------------------------


def load_server_api_config(path):
    """Load {address, token} from api.json and remember the token."""
    api_path = Path(path)
    try:
        data = json.loads(api_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HarnessError("server api file does not exist: %s" % api_path)
    except (OSError, ValueError) as error:
        raise HarnessError("could not load server api file %s: %s" % (api_path, scrub(error)))
    if not isinstance(data, dict):
        raise HarnessError("server api file %s is not a JSON object" % api_path)
    address = data.get("address") or data.get("base_url") or data.get("url") or ""
    token = data.get("token") or ""
    if not address or not token:
        raise HarnessError(
            "server api file %s must contain 'address' and 'token' fields" % api_path
        )
    remember_secret(token)
    return {"address": str(address), "token": str(token)}


def server_api_base(address):
    """Turn an api.json address (with or without scheme) into a base URL."""
    if isinstance(address, dict):
        host = address.get("host") or address.get("address") or "127.0.0.1"
        port = address.get("port")
        text = "%s:%s" % (host, port) if port else str(host)
    else:
        text = str(address).strip()
    if text.isdigit():
        return "http://127.0.0.1:" + text
    if text.startswith(("http://", "https://")):
        return text.rstrip("/")
    return "http://" + text.rstrip("/")


def _http_text(base, token, method, path, body=None, timeout=20):
    headers = {"Accept": "application/json, text/plain"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(base.rstrip("/") + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise HarnessError(
            "server api request %s %s failed: %s"
            % (method, path, scrub(getattr(error, "reason", error)))
        )


def server_admin_command(api_cfg, line, timeout=20):
    """POST one command line to /api/v1/command; never raises for refusals."""
    base = server_api_base(api_cfg["address"])
    try:
        code, text = _http_text(base, api_cfg["token"], "POST", "/api/v1/command", {"line": line}, timeout=timeout)
    except Exception as error:
        return {
            "line": line,
            "http_status": None,
            "success": False,
            "output_lines": [],
            "output_text": "",
            "error": scrub(error),
        }
    payload = try_parse_json(text, text)
    output_lines = [scrub(item) for item in extract_admin_output(payload)]
    output_text = "\n".join(output_lines)
    return {
        "line": line,
        "http_status": code,
        "success": code == 200 and not admin_output_indicates_failure(output_text),
        "output_lines": output_lines[:20],
        "output_text": scrub(output_text)[:2000],
    }


def collect_server_metrics(api_cfg):
    """Best-effort GET /api/v1/metrics/prometheus summary (never raises)."""
    base = server_api_base(api_cfg["address"])
    try:
        code, text = _http_text(base, api_cfg["token"], "GET", "/api/v1/metrics/prometheus", timeout=15)
    except Exception as error:
        return {"available": False, "error": scrub(error)}
    if code != 200:
        return {"available": False, "http_status": code, "error": "metrics endpoint HTTP %s" % code}
    return {"available": True, "http_status": code, "lines": summarize_prometheus_lines(text)}


# ---------------------------------------------------------------------------
# Mod / browser helpers (thin wrappers over validate_browser_recording)
# ---------------------------------------------------------------------------


def _mod_request(mod_base, token, method, path, body=None, timeout=20):
    if _vbr is None:
        raise HarnessError("validate_browser_recording helpers are unavailable")
    return _vbr.mod_request(mod_base, token, method, path, body=body, timeout=timeout)


def _mod_call_checked(mod_base, token, method, path, body=None, label=None, timeout=20):
    code, payload = _mod_request(mod_base, token, method, path, body=body, timeout=timeout)
    if code != 200:
        raise HarnessError(
            "%s returned HTTP %s: %s" % (label or ("%s %s" % (method, path)), code, scrub(str(payload)[:500]))
        )
    return payload


def _mod_call_soft(mod_base, token, method, path, body=None, timeout=20):
    """(code, payload, error_str) -- errors are returned, not raised."""
    try:
        code, payload = _mod_request(mod_base, token, method, path, body=body, timeout=timeout)
    except Exception as error:
        return None, None, scrub(error)
    if code != 200:
        return code, payload, "HTTP %s: %s" % (code, scrub(str(payload)[:300]))
    return code, payload, None


def _try_json(value):
    if _vbr is not None:
        return _vbr.try_json(value, None) if isinstance(value, str) else value
    return try_parse_json(value, None)


def _deep_get(obj, *keys):
    if _vbr is not None:
        return _vbr.deep_get(obj, *keys)
    return None


def _status_snapshot(payload, name):
    parsed = _try_json(payload) if isinstance(payload, str) else payload
    if not isinstance(parsed, dict):
        return {"parseable": False}
    position = _vbr.position_from(parsed, name) if (_vbr is not None and _vbr.position_from) else None
    listener = parsed.get("listener")
    if isinstance(listener, dict) and "enabled" in listener:
        listener_enabled = listener.get("enabled")
    elif "listener_enabled" in parsed:
        listener_enabled = parsed.get("listener_enabled")
    else:
        listener_enabled = _deep_get(parsed, "listener.enabled", "enabled")
    return {
        "parseable": True,
        "ok": parsed.get("ok"),
        "tick": parsed.get("tick"),
        "server_active": parsed.get("server_active"),
        "current_tick_rate": parsed.get("current_tick_rate"),
        "listener_enabled": listener_enabled,
        "active_path": parsed.get("active_path"),
        "position": position,
    }


def evaluate_vm00_health(first_snapshot, second_snapshot):
    """Judge VM-00 from two status snapshots (see :func:`_status_snapshot`).

    The tick advancing is necessary but not sufficient: the second
    snapshot must also report ``current_tick_rate == 20`` (an accelerated
    server at e.g. 80 tps fails), ``ok`` true, ``server_active`` true and
    ``listener_enabled`` true.
    """
    snap1 = first_snapshot if isinstance(first_snapshot, dict) else {}
    snap2 = second_snapshot if isinstance(second_snapshot, dict) else {}
    tick1 = snap1.get("tick")
    tick2 = snap2.get("tick")
    advanced = (
        isinstance(tick1, (int, float))
        and not isinstance(tick1, bool)
        and isinstance(tick2, (int, float))
        and not isinstance(tick2, bool)
        and float(tick2) > float(tick1)
    )
    tick_rate = snap2.get("current_tick_rate")
    tick_rate_ok = (
        not isinstance(tick_rate, bool)
        and _as_float(tick_rate) is not None
        and float(tick_rate) == 20.0
    )
    ok_true = snap2.get("ok") is True
    server_active_true = snap2.get("server_active") is True
    listener_enabled_true = snap2.get("listener_enabled") is True
    criteria = {
        "tick_advanced": bool(advanced),
        "current_tick_rate_is_20": bool(tick_rate_ok),
        "ok_is_true": bool(ok_true),
        "server_active_is_true": bool(server_active_true),
        "listener_enabled_is_true": bool(listener_enabled_true),
    }
    failure_reasons = []
    if not advanced:
        failure_reasons.append("tick did not advance (tick=%r -> %r)" % (tick1, tick2))
    if not tick_rate_ok:
        failure_reasons.append("current_tick_rate is not 20 (current_tick_rate=%r)" % (tick_rate,))
    if not ok_true:
        failure_reasons.append("ok is not true (ok=%r)" % (snap2.get("ok"),))
    if not server_active_true:
        failure_reasons.append("server_active is not true (server_active=%r)" % (snap2.get("server_active"),))
    if not listener_enabled_true:
        failure_reasons.append(
            "listener_enabled is not true (listener_enabled=%r)" % (snap2.get("listener_enabled"),)
        )
    passed = not failure_reasons and all(criteria.values())
    return {
        "passed": passed,
        "tick_advanced": bool(advanced),
        "criteria": criteria,
        "failure_reasons": failure_reasons,
    }


def _probe_vm00_health(mod_base, token, name):
    """Two /v1/status reads a few seconds apart; see evaluate_vm00_health."""
    code1, first = _mod_request(mod_base, token, "GET", "/v1/status")
    if code1 != 200:
        raise HarnessError("VM-00 health: GET /v1/status returned HTTP %s: %s" % (code1, scrub(str(first)[:300])))
    time.sleep(2)
    code2, second = _mod_request(mod_base, token, "GET", "/v1/status")
    if code2 != 200:
        raise HarnessError("VM-00 health: second GET /v1/status returned HTTP %s" % code2)
    snap1 = _status_snapshot(first, name)
    snap2 = _status_snapshot(second, name)
    verdict = evaluate_vm00_health(snap1, snap2)
    verdict["first"] = snap1
    verdict["second"] = snap2
    return verdict


def _query_mobs(control_client):
    answer = control_client.control("mobs 100000", timeout=30)
    if _vbr is not None and _vbr.answer_is_error(answer):
        raise HarnessError("browser 'mobs 100000' failed: %s" % scrub(str(answer)[:500]))
    return answer


def _poll_mobs(control_client, scene, attempts=5, interval=2):
    payload = None
    evaluation = None
    errors = []
    for attempt in range(1, attempts + 1):
        try:
            payload = _query_mobs(control_client)
            evaluation = evaluate_entity_visibility(
                payload, scene.get("expected_kinds", []), scene["center"], radius=ENTITY_MATCH_RADIUS
            )
            if evaluation["passed"]:
                break
        except Exception as error:
            errors.append(scrub(error))
        if attempt < attempts:
            time.sleep(interval)
    info = {"attempts": attempts, "errors": errors}
    return payload, evaluation, info


def _wait_browser_ready(
    control_client,
    name,
    timeout,
    min_consecutive_ready=READY_MIN_CONSECUTIVE_POLLS,
    min_elapsed_s=READY_MIN_ELAPSED_S,
    poll_interval_s=1.0,
):
    """Wait until the browser status is ready -- conservatively.

    After a teleport, ``server.loaded`` can remain true and
    ``pending_chunks`` can stay 0 before the server has begun streaming
    the new area, so a single ready answer may be stale. Ready therefore
    requires at least ``min_consecutive_ready`` consecutive ready answers
    (default 2) *and* at least ``min_elapsed_s`` seconds elapsed since
    the wait began (default 4s), still bounded by ``timeout``. Every poll
    is recorded in the observation, including whether pending_chunks was
    ever observed nonzero (recorded as evidence only, never required:
    some connections may already have their data).
    """
    try:
        required_consecutive = max(1, int(min_consecutive_ready))
    except (TypeError, ValueError):
        required_consecutive = 1
    try:
        required_elapsed = max(0.0, float(min_elapsed_s))
    except (TypeError, ValueError):
        required_elapsed = 0.0
    try:
        poll_interval = float(poll_interval_s)
    except (TypeError, ValueError):
        poll_interval = 1.0

    deadline = time.time() + timeout
    polls = 0
    consecutive_ready = 0
    last = {"loaded": None, "terrain_loading": None, "pending_chunks": None}
    last_error = None
    ready = False
    started = time.time()
    pending_chunks_seen_nonzero = False
    observations = []

    def _sleep_before_next_poll():
        remaining = deadline - time.time()
        if remaining <= 0:
            return
        if poll_interval > 0:
            time.sleep(min(poll_interval, remaining))
        else:
            # Avoid a hot spin when a caller passes a zero interval.
            time.sleep(min(0.05, remaining))

    while time.time() < deadline:
        polls += 1
        try:
            status = control_client.control("status", timeout=min(15, max(1.0, deadline - time.time())))
        except Exception as error:
            last_error = scrub(error)
            consecutive_ready = 0
            observations.append(
                {
                    "poll": polls,
                    "elapsed_s": round(time.time() - started, 3),
                    "ready": False,
                    "consecutive_ready": 0,
                    "loaded": last.get("loaded"),
                    "terrain_loading": last.get("terrain_loading"),
                    "pending_chunks": last.get("pending_chunks"),
                    "error": last_error,
                }
            )
            _sleep_before_next_poll()
            continue
        parsed = _try_json(status) if isinstance(status, str) else status
        last = {
            "loaded": _deep_get(parsed, "server.loaded", "loaded"),
            "terrain_loading": _deep_get(parsed, "terrain_loading", "terrainLoading"),
            "pending_chunks": _deep_get(parsed, "pending_chunks", "pendingChunks"),
        }
        if pending_chunks_is_nonzero(last.get("pending_chunks")):
            pending_chunks_seen_nonzero = True
        is_ready = bool(_vbr is not None and _vbr.status_is_ready(status, name))
        if is_ready:
            consecutive_ready += 1
        else:
            consecutive_ready = 0
        elapsed_now = time.time() - started
        observations.append(
            {
                "poll": polls,
                "elapsed_s": round(elapsed_now, 3),
                "ready": is_ready,
                "consecutive_ready": consecutive_ready,
                "loaded": last.get("loaded"),
                "terrain_loading": last.get("terrain_loading"),
                "pending_chunks": last.get("pending_chunks"),
            }
        )
        if is_ready and consecutive_ready >= required_consecutive and elapsed_now >= required_elapsed:
            ready = True
            break
        _sleep_before_next_poll()
    observation = {
        "ready": ready,
        "polls": polls,
        "elapsed_s": round(time.time() - started, 3),
        "last_loaded": last.get("loaded"),
        "last_terrain_loading": last.get("terrain_loading"),
        "last_pending_chunks": last.get("pending_chunks"),
        "timeout_s": timeout,
        "required_consecutive_ready": required_consecutive,
        "min_consecutive_ready": required_consecutive,
        "consecutive_ready": consecutive_ready,
        "min_elapsed_s": required_elapsed,
        "pending_chunks_seen_nonzero": pending_chunks_seen_nonzero,
        "pending_chunks_ever_nonzero": pending_chunks_seen_nonzero,
        "observations": observations,
    }
    if last_error:
        observation["last_error"] = last_error
    return ready, observation


def _stage_entities(api_cfg, scene, staging_log):
    """Stage every summon spec; motion_blocking first, direct-Y fallback."""
    all_ok = True
    for spec in scene.get("summons", []):
        kind = _kind_of(spec)
        succeeded = False
        for direct in (False, True):
            command = build_summon_commands([spec], scene["center"], direct=direct)[0]
            result = server_admin_command(api_cfg, command)
            entry = {
                "kind": kind,
                "offset": spec.get("offset") if isinstance(spec, dict) else None,
                "mode": "direct_y" if direct else "execute_motion_blocking",
                "command": command,
                "http_status": result.get("http_status"),
                "success": bool(result.get("success")),
                "output_lines": result.get("output_lines", []),
            }
            if result.get("error"):
                entry["error"] = result["error"]
            staging_log.append(entry)
            if entry["success"]:
                succeeded = True
                break
        if not succeeded:
            all_ok = False
    return all_ok


# ---------------------------------------------------------------------------
# CLI / main flow
# ---------------------------------------------------------------------------


def build_parser():
    parser = argparse.ArgumentParser(
        description="Multi-biome cinematic feasibility probe (dev harness)"
    )
    parser.add_argument("--server", required=True, help="game server HOST:PORT")
    parser.add_argument(
        "--server-api",
        required=True,
        help="path to SERVER_DIR/.horizon/api.json (address+token; never printed)",
    )
    parser.add_argument("--web-root", required=True, help="Horizon web checkout root")
    parser.add_argument("--resources", required=True, help="resources directory for web/serve.py")
    parser.add_argument("--out-dir", required=True, help="directory for summary.json/artifacts")
    parser.add_argument("--mod-base", default="http://127.0.0.1:8765", help="livecam mod base URL")
    parser.add_argument(
        "--mod-token",
        default=os.environ.get("LIVECAM_TOKEN", ""),
        help="livecam bearer token (default: $LIVECAM_TOKEN)",
    )
    parser.add_argument("--name", default="CameraBot", help="camera player name")
    parser.add_argument(
        "--scene-config",
        default="tools/cinematic_scenes_seed1234.json",
        help="scene fixture JSON (default: %(default)s)",
    )
    parser.add_argument(
        "--join-timeout",
        type=float,
        default=240,
        help="seconds to wait for browser join (default: %(default)s)",
    )
    parser.add_argument(
        "--keep-staged-entities",
        action="store_true",
        help="do not kill staged entities during cleanup (default: cleanup)",
    )
    parser.add_argument(
        "--skip-recording",
        action="store_true",
        help="skip the designated timelapse/.mcpr recording probe",
    )
    return parser


def _run_probe(args, summary, out_dir):
    if _vbr is None or getattr(_vbr, "sync_playwright", None) is None or getattr(_vbr, "_ws_connect", None) is None:
        raise HarnessError(
            "missing optional dependencies: this harness requires the "
            "'playwright' and 'websockets' Python packages "
            "(pip install playwright websockets; playwright install chromium)"
        )
    if ":" not in args.server:
        raise HarnessError("--server must be HOST:PORT, got %r" % args.server)
    remember_secret(args.mod_token)
    if not args.mod_token:
        raise HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN")

    api_cfg = load_server_api_config(args.server_api)
    scene_path = resolve_scene_config_path(args.scene_config)
    scene_data = load_scene_config(scene_path)

    web_root = _canonical_path(args.web_root)
    resources = _canonical_path(args.resources)
    for label, path in (
        ("web-root/web/serve.py", web_root / "web" / "serve.py"),
        ("web-root/target/debug/horizon-web-relay", web_root / "target" / "debug" / "horizon-web-relay"),
        ("web-root/web/dist", web_root / "web" / "dist"),
        ("resources", resources),
    ):
        if not path.exists():
            raise HarnessError("required path does not exist: %s (%s)" % (label, path))

    scenes = scene_data["scenes"]
    summary.update(
        {
            "seed": scene_data.get("seed"),
            "scene_config": str(scene_path),
            "scene_ids": [scene["id"] for scene in scenes],
            "mod_base": args.mod_base,
            "name": args.name,
            "skip_recording": bool(args.skip_recording),
            "keep_staged_entities": bool(args.keep_staged_entities),
            "server_api_loaded": True,
        }
    )

    # Metrics before (best effort), deterministic world state, VM-00 health.
    summary["metrics_before"] = collect_server_metrics(api_cfg)

    world_setup = []
    for line in ("time set day", "weather clear 1000"):
        result = server_admin_command(api_cfg, line)
        world_setup.append(
            {
                "line": line,
                "http_status": result.get("http_status"),
                "success": bool(result.get("success")),
                "output_lines": result.get("output_lines", []),
            }
        )
        if result.get("error"):
            world_setup[-1]["error"] = result["error"]
        if not result.get("success"):
            summary["world_setup"] = world_setup
            raise HarnessError(
                "server admin setup command %r failed (HTTP %s): %s"
                % (line, result.get("http_status"), scrub(result.get("output_text") or result.get("error") or "")[:400])
            )
    summary["world_setup"] = world_setup

    health = _probe_vm00_health(args.mod_base, args.mod_token, args.name)
    summary["health_probe"] = health
    if not health["passed"]:
        raise HarnessError(
            "VM-00 health probe failed (tick_advanced=%r, ok=%r, server_active=%r, "
            "current_tick_rate=%r, listener_enabled=%r)"
            % (
                health.get("tick_advanced"),
                health["second"].get("ok"),
                health["second"].get("server_active"),
                health["second"].get("current_tick_rate"),
                health["second"].get("listener_enabled"),
            )
        )

    camera_token = secrets.token_urlsafe(24)
    remember_secret(camera_token)

    serve = relay = None
    browser = None
    control_client = None
    try:
        serve, serve_port = _vbr.start_serve(web_root, resources)
        serve_base = "http://127.0.0.1:%d" % serve_port
        _vbr.wait_for_http(serve, serve_base + "/", timeout=30)

        relay, relay_port = _vbr.start_relay(web_root, args.server, camera_token)
        _vbr.wait_for_tcp(relay, "127.0.0.1", relay_port, timeout=30)

        relay_ws = "ws://127.0.0.1:%d/" % relay_port
        quoted_token = urllib.parse.quote(camera_token, safe="")
        browser_control_ws = f"ws://127.0.0.1:{relay_port}/?camera=main&token={quoted_token}"
        operator_ws = f"ws://127.0.0.1:{relay_port}/?operator=main&token={quoted_token}"
        game_args = (
            "--server %s --name %s --render-distance 4 --width 640 --height 360"
            % (args.server, args.name)
        )
        page_query = urllib.parse.urlencode(
            {"autoplay": "1", "camera": "1", "relay": relay_ws, "args": game_args, "control": browser_control_ws}
        )
        page_url = serve_base + "/?" + page_query

        page_messages = []
        with _vbr.sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                channel="chromium",
                headless=not os.environ.get("DISPLAY"),
                args=_vbr.CHROMIUM_ARGS,
            )
            page = browser.new_page(viewport={"width": 640, "height": 360})
            page.on("console", lambda msg: page_messages.append("console: %s" % msg.text))
            page.on("pageerror", lambda err: page_messages.append("pageerror: %s" % err))
            page.goto(page_url, wait_until="load", timeout=120_000)

            last_error = None
            for _attempt in range(20):
                try:
                    control_client = _vbr.ControlClient(operator_ws)
                    break
                except Exception as error:
                    last_error = error
                    time.sleep(1)
            if control_client is None:
                raise HarnessError("could not connect operator websocket: %s" % scrub(last_error))

            ready, join_observation = _wait_browser_ready(control_client, args.name, args.join_timeout)
            summary["join"] = join_observation
            if not ready:
                hint = ""
                if page_messages:
                    hint = "\nlast browser messages:\n" + "\n".join(scrub(m) for m in page_messages[-20:])
                raise HarnessError(
                    "browser player %r did not reach ready state within %ss%s"
                    % (args.name, args.join_timeout, hint)
                )

            # -- per-scene nested helpers (closure over page/control/api) --
            def soft_mod(method, path, body, error_sink, label):
                _code, payload, error = _mod_call_soft(args.mod_base, args.mod_token, method, path, body=body)
                if error:
                    error_sink.append("%s: %s" % (label, error))
                return payload

            def clear_scene_state(sink):
                soft_mod("POST", "/v1/timelapse/stop", {"player": args.name}, sink, "pre-clear timelapse/stop")
                soft_mod("POST", "/v1/camera/stop", {"player": args.name}, sink, "pre-clear camera/stop")
                soft_mod(
                    "POST", "/v1/camera/chunk-area", {"player": args.name, "off": True}, sink, "pre-clear chunk-area off"
                )
                soft_mod(
                    "POST",
                    "/v1/camera/view-center",
                    {"player": args.name, "off": True},
                    sink,
                    "pre-clear view-center off",
                )
                soft_mod("POST", "/v1/tick-rate", {"rate": 20}, sink, "pre-clear tick-rate 20")

            def place_body_at(pose, center, radius):
                _mod_call_checked(
                    args.mod_base,
                    args.mod_token,
                    "POST",
                    "/v1/camera/teleport",
                    {
                        "player": args.name,
                        "x": pose[0],
                        "y": pose[1],
                        "z": pose[2],
                        "yaw": pose[3],
                        "pitch": pose[4],
                    },
                    label="camera/teleport",
                )
                _mod_call_checked(
                    args.mod_base,
                    args.mod_token,
                    "POST",
                    "/v1/camera/view-center",
                    {"player": args.name, "x": center[0], "z": center[2]},
                    label="camera/view-center",
                )
                _mod_call_checked(
                    args.mod_base,
                    args.mod_token,
                    "POST",
                    "/v1/camera/chunk-area",
                    {"player": args.name, "x": center[0], "z": center[2], "radius": radius, "ticking": True},
                    label="camera/chunk-area",
                )

            def run_timelapse_probe(scene, scene_result):
                timelapse_cfg = scene.get("timelapse") if isinstance(scene.get("timelapse"), dict) else {}
                tick_rate = int(timelapse_cfg.get("tick_rate", 80))
                duration_ms = int(timelapse_cfg.get("duration_ms", 5000))
                info = {
                    "status": "FAIL",
                    "passed": False,
                    "tick_rate": tick_rate,
                    "duration_ms": duration_ms,
                    "points": scene.get("path", []),
                    "failure_reasons": [],
                }
                recording_started = False
                recording_stopped = False
                timelapse_attempted = False
                # Criterion inputs, kept in scope so the error path can
                # still record an exact per-criterion verdict.
                record_status_available = False
                record_status_error = None
                after_evaluation = None
                movement = None
                mcpr_valid = False
                mcpr_error = None
                try:
                    _before_payload, before_evaluation, before_poll = _poll_mobs(
                        control_client, scene, attempts=1, interval=0
                    )
                    if _before_payload is None:
                        raise HarnessError("mobs query before timelapse failed: %s" % "; ".join(before_poll["errors"]))
                    before_entries = extract_mob_entries(_before_payload)
                    info["before_count"] = len(before_entries)
                    info["before_evaluation"] = before_evaluation
                    info["before_present_kinds"] = (before_evaluation or {}).get("present_kinds", [])

                    start_answer = control_client.control("studio record start cinematicprobe", timeout=30)
                    if _vbr.answer_is_error(start_answer):
                        raise HarnessError("studio record start failed: %s" % scrub(str(start_answer)[:500]))
                    recording_started = True

                    timelapse_attempted = True
                    code, body = _mod_request(
                        args.mod_base,
                        args.mod_token,
                        "POST",
                        "/v1/timelapse/start",
                        {
                            "player": args.name,
                            "tick_rate": tick_rate,
                            "duration_ms": duration_ms,
                            "points": scene.get("path", []),
                        },
                    )
                    if code != 200:
                        raise HarnessError("POST /v1/timelapse/start returned HTTP %s: %s" % (code, scrub(str(body)[:500])))
                    if not (isinstance(body, dict) and body.get("recording_note")):
                        raise HarnessError("timelapse/start response has no recording_note: %s" % scrub(str(body)[:500]))
                    info["recording_note_present"] = True

                    wall_seconds = (duration_ms / 1000.0) * (20.0 / float(tick_rate))
                    time.sleep(max(2.0, wall_seconds + 2.0))

                    try:
                        record_status = control_client.control("studio record status", timeout=30)
                        record_status_available = True
                        info["packet_count"] = _vbr.extract_packet_count(record_status)
                        info["recording_active"] = _vbr.recording_is_active(record_status)
                    except Exception as error:
                        record_status_error = scrub(error)
                        info["record_status_error"] = record_status_error

                    after_payload, after_evaluation, after_poll = _poll_mobs(
                        control_client, scene, attempts=1, interval=0
                    )
                    if after_payload is None:
                        raise HarnessError("mobs query after timelapse failed: %s" % "; ".join(after_poll["errors"]))
                    after_entries = extract_mob_entries(after_payload)
                    info["after_count"] = len(after_entries)
                    info["after_evaluation"] = after_evaluation
                    info["after_present_kinds"] = (after_evaluation or {}).get("present_kinds", [])
                    info["after_missing_kinds"] = (after_evaluation or {}).get("missing_kinds", [])
                    # Filtered/staged scene entities only: unrelated
                    # client-tracked entities must not count as movement.
                    movement = movement_for_scene(
                        _before_payload,
                        after_payload,
                        scene.get("expected_kinds", []),
                        scene["center"],
                        radius=ENTITY_MATCH_RADIUS,
                        threshold=MOVEMENT_THRESHOLD,
                    )
                    info["movement"] = movement
                    info["moved_count"] = movement["moved_count"]

                    stop_answer = control_client.control("studio record stop", timeout=60)
                    if _vbr.answer_is_error(stop_answer):
                        raise HarnessError("studio record stop failed: %s" % scrub(str(stop_answer)[:500]))
                    recording_stopped = True
                    recording_path = _vbr.extract_recording_path(stop_answer)
                    if not recording_path:
                        raise HarnessError("studio record stop returned no .mcpr path: %s" % scrub(str(stop_answer)[:500]))
                    try:
                        data = _vbr.read_opfs_file(page, _vbr.normalize_opfs_recording_path(recording_path))
                        mcpr_path = out_dir / ("%s.mcpr" % scene["id"])
                        mcpr_path.write_bytes(data)
                        info["mcpr_path"] = str(mcpr_path)
                        info["mcpr_bytes"] = len(data)
                        _vbr.validate_mcpr(data)
                        mcpr_valid = True
                    except Exception as error:
                        mcpr_valid = False
                        mcpr_error = scrub(error)
                        info["mcpr_error"] = mcpr_error

                    # PASS requires every criterion, not just .mcpr
                    # validity: recording status, expected kinds still
                    # present after, filtered movement, valid .mcpr.
                    criteria_result = evaluate_timelapse_criteria(
                        recording_active=info.get("recording_active"),
                        packet_count=info.get("packet_count"),
                        status_available=record_status_available,
                        status_error=record_status_error,
                        after_evaluation=after_evaluation,
                        movement=movement,
                        mcpr_valid=mcpr_valid,
                        mcpr_error=mcpr_error,
                        threshold=MOVEMENT_THRESHOLD,
                    )
                    info["criteria"] = criteria_result["criteria"]
                    info["failure_reasons"] = criteria_result["failure_reasons"]
                    info["passed"] = criteria_result["passed"]
                    info["status"] = criteria_result["status"]
                    if not criteria_result["passed"]:
                        for reason in criteria_result["failure_reasons"]:
                            scene_result["errors"].append("timelapse probe: %s" % reason)
                    return info
                except Exception as error:
                    info["error"] = scrub(error)
                    info["passed"] = False
                    info["status"] = "FAIL"
                    if not info.get("failure_reasons"):
                        try:
                            criteria_result = evaluate_timelapse_criteria(
                                recording_active=info.get("recording_active"),
                                packet_count=info.get("packet_count"),
                                status_available=record_status_available,
                                status_error=record_status_error,
                                after_evaluation=after_evaluation,
                                movement=movement,
                                mcpr_valid=mcpr_valid,
                                mcpr_error=mcpr_error,
                                threshold=MOVEMENT_THRESHOLD,
                            )
                            info["criteria"] = criteria_result["criteria"]
                            info["failure_reasons"] = criteria_result["failure_reasons"] or [info["error"]]
                        except Exception:
                            info["failure_reasons"] = [info["error"]]
                    scene_result["errors"].append("timelapse probe: %s" % info["error"])
                    return info
                finally:
                    if recording_started and not recording_stopped:
                        try:
                            cleanup_answer = control_client.control("studio record stop", timeout=30)
                            info["recording_stop_cleanup"] = "attempted: %s" % scrub(str(cleanup_answer)[:200])
                        except Exception as error:
                            info["recording_stop_cleanup_error"] = scrub(error)
                    if timelapse_attempted:
                        code, _body, error = _mod_call_soft(
                            args.mod_base, args.mod_token, "POST", "/v1/timelapse/stop", body={"player": args.name}
                        )
                        info["timelapse_stop_http_status"] = code
                        if error:
                            info["timelapse_stop_error"] = error
                            _c, _b, rate_error = _mod_call_soft(
                                args.mod_base, args.mod_token, "POST", "/v1/tick-rate", body={"rate": 20}
                            )
                            if rate_error:
                                info["tick_rate_reset_error"] = rate_error
                        _code2, status_payload, _err2 = _mod_call_soft(
                            args.mod_base, args.mod_token, "GET", "/v1/status"
                        )
                        if isinstance(status_payload, dict):
                            info["tick_rate_after_stop"] = status_payload.get("current_tick_rate")
                            info["active_path_after_stop"] = status_payload.get("active_path")

            def run_camera_path_probe(scene, scene_result):
                duration_ms = int(scene.get("path_duration_ms", 4000))
                points = scene.get("path", [])
                info = {
                    "status": "FAIL",
                    "passed": False,
                    "mode": "camera_path",
                    "duration_ms": duration_ms,
                    "points": points,
                    "tolerance": PATH_END_TOLERANCE,
                }
                try:
                    code, body = _mod_request(
                        args.mod_base,
                        args.mod_token,
                        "POST",
                        "/v1/camera/path",
                        {"player": args.name, "duration_ms": duration_ms, "points": points},
                    )
                    if code != 200:
                        raise HarnessError("POST /v1/camera/path returned HTTP %s: %s" % (code, scrub(str(body)[:500])))
                    time.sleep(duration_ms / 1000.0 + 1.0)
                    deadline = time.time() + 15
                    snapshot = {}
                    position = None
                    while time.time() < deadline:
                        _code, status_payload, _err = _mod_call_soft(
                            args.mod_base, args.mod_token, "GET", "/v1/status"
                        )
                        snapshot = _status_snapshot(status_payload, args.name) if isinstance(status_payload, dict) else {}
                        position = snapshot.get("position")
                        if snapshot.get("active_path") is None and position is not None:
                            break
                        time.sleep(1)
                    info["end_snapshot"] = snapshot
                    if position is None:
                        raise HarnessError("could not determine body position after camera/path")
                    expected = [float(points[-1][0]), float(points[-1][1]), float(points[-1][2])]
                    dist = math.sqrt(sum((float(position[i]) - expected[i]) ** 2 for i in range(3)))
                    info["end_position"] = position
                    info["expected_end"] = expected
                    info["distance_to_end"] = round(dist, 3)
                    info["passed"] = dist <= PATH_END_TOLERANCE and snapshot.get("active_path") is None
                    info["status"] = "PASS" if info["passed"] else "FAIL"
                    if not info["passed"]:
                        sink = []
                        soft_mod("POST", "/v1/camera/stop", {"player": args.name}, sink, "camera/stop after path")
                        if sink:
                            info["stop_errors"] = sink
                    return info
                except Exception as error:
                    info["error"] = scrub(error)
                    scene_result["errors"].append("camera path probe: %s" % info["error"])
                    sink = []
                    soft_mod("POST", "/v1/camera/stop", {"player": args.name}, sink, "camera/stop after path error")
                    if sink:
                        info["stop_errors"] = sink
                    return info

            def cleanup_scene(scene, scene_result):
                cleanup = {"keep_staged_entities": bool(args.keep_staged_entities)}
                errors = []
                if not args.keep_staged_entities:
                    attempts = []
                    for command in build_kill_commands(scene.get("expected_kinds", [])):
                        result = server_admin_command(api_cfg, command)
                        attempt = {
                            "command": command,
                            "http_status": result.get("http_status"),
                            "success": bool(result.get("success")),
                            "output_lines": result.get("output_lines", []),
                        }
                        if result.get("error"):
                            attempt["error"] = result["error"]
                        attempts.append(attempt)
                        if not attempt["success"]:
                            detail = result.get("output_text") or result.get("error") or ""
                            errors.append(
                                "kill cleanup %r HTTP %s: %s" % (command, result.get("http_status"), scrub(detail)[:200])
                            )
                    cleanup["kill_attempts"] = attempts
                else:
                    cleanup["kill_attempts"] = []
                    cleanup["kill_skipped"] = "--keep-staged-entities"
                sink = []
                soft_mod(
                    "POST", "/v1/camera/chunk-area", {"player": args.name, "off": True}, sink, "cleanup chunk-area off"
                )
                soft_mod(
                    "POST", "/v1/camera/view-center", {"player": args.name, "off": True}, sink, "cleanup view-center off"
                )
                errors.extend(sink)
                _code, status_payload, status_error = _mod_call_soft(
                    args.mod_base, args.mod_token, "GET", "/v1/status"
                )
                snapshot = _status_snapshot(status_payload, args.name) if isinstance(status_payload, dict) else {}
                cleanup["final_status"] = snapshot
                if status_error:
                    errors.append("cleanup final status: %s" % status_error)
                elif snapshot.get("current_tick_rate") not in (None, 20):
                    code, _body, error = _mod_call_soft(
                        args.mod_base, args.mod_token, "POST", "/v1/timelapse/stop", body={"player": args.name}
                    )
                    cleanup["extra_timelapse_stop_http_status"] = code
                    if error:
                        errors.append("cleanup timelapse/stop: %s" % error)
                scene_result["cleanup"] = cleanup
                scene_result["cleanup_errors"] = errors
                return cleanup

            def probe_scene(scene, index):
                expected = []
                for kind in scene.get("expected_kinds", []):
                    normalized = normalize_kind(kind)
                    if normalized and normalized not in expected:
                        expected.append(normalized)
                designated_timelapse = bool(scene.get("probe_timelapse")) or scene["id"] == "village_plains"
                scene_result = {
                    "id": scene["id"],
                    "label": scene.get("label", scene["id"]),
                    "center": scene["center"],
                    "vantage": scene["vantage"],
                    "expected_kinds": expected,
                    "designated_timelapse": designated_timelapse,
                    "staging": [],
                    "staging_all_succeeded": False,
                    "loaded": {"passed": False},
                    "entity_match": {},
                    "entity_visibility_passed": False,
                    "screenshot": {},
                    "timelapse": {},
                    "path": {},
                    "cleanup": {},
                    "cleanup_errors": [],
                    "pre_clear_errors": [],
                    "errors": [],
                    "verdict": "FAIL",
                    "passed": False,
                }
                summary["scenes"].append(scene_result)
                started = time.time()
                radius = int(scene.get("chunk_area_radius", 2))
                staged = False

                def _scene_body():
                    nonlocal staged

                    clear_scene_state(scene_result["pre_clear_errors"])

                    # VM-54 attempt on the first scene only: stage while the
                    # body is far away (view-center + ticking area only),
                    # query tracked mobs, then compare after body-near.
                    if index == 0:
                        far_pose = far_vantage_for_center(scene["center"])
                        vm54 = {
                            "status": "BLOCKED",
                            "reason": "not attempted",
                            "far_body_pose": far_pose,
                            "far_entity_match": {},
                            "near_present_kinds": [],
                            "comparison": None,
                        }
                        scene_result["vm54"] = vm54
                        try:
                            place_body_at(far_pose, scene["center"], radius)
                            far_ready, far_observation = _wait_browser_ready(control_client, args.name, 30)
                            vm54["far_loaded"] = {"passed": far_ready, "observation": far_observation}
                            time.sleep(SCENE_SETTLE_SECONDS)
                            far_staging_ok = _stage_entities(api_cfg, scene, scene_result["staging"])
                            vm54["staging_all_succeeded"] = far_staging_ok
                            if far_staging_ok:
                                staged = True
                                time.sleep(2)
                                _far_payload, far_evaluation, far_poll = _poll_mobs(
                                    control_client, scene, attempts=3, interval=2
                                )
                                vm54["far_poll"] = far_poll
                                if far_evaluation is not None:
                                    vm54["far_entity_match"] = far_evaluation
                                    if far_ready:
                                        vm54["status"] = "DONE"
                                        vm54["reason"] = (
                                            "far query completed; near comparison recorded after body-near query"
                                        )
                                    else:
                                        # Far tracking is only interpretable once
                                        # the far area actually loaded; a timed-out
                                        # readiness wait makes VM-54 inconclusive.
                                        vm54["status"] = "BLOCKED"
                                        vm54["comparison"] = "inconclusive_far_body_not_loaded"
                                        vm54["reason"] = (
                                            "far readiness did not pass before far tracking; "
                                            "VM-54 inconclusive"
                                        )
                                else:
                                    vm54["reason"] = "entities staged far but far mobs query returned no evaluation"
                            else:
                                vm54["reason"] = "staging failed while body was far; falling back to body-near staging"
                        except Exception as error:
                            vm54["status"] = "BLOCKED"
                            vm54["reason"] = scrub(error)
                            staged = False

                    place_body_at(scene["vantage"], scene["center"], radius)
                    loaded_ok, loaded_observation = _wait_browser_ready(
                        control_client, args.name, SCENE_LOADED_TIMEOUT
                    )
                    scene_result["loaded"] = {"passed": loaded_ok, "observation": loaded_observation}
                    time.sleep(SCENE_SETTLE_SECONDS)

                    if not staged:
                        scene_result["staging_all_succeeded"] = _stage_entities(
                            api_cfg, scene, scene_result["staging"]
                        )
                        time.sleep(2)
                    else:
                        scene_result["staging_all_succeeded"] = bool(
                            scene_result.get("vm54", {}).get("staging_all_succeeded")
                        )

                    _payload, evaluation, poll_info = _poll_mobs(control_client, scene, attempts=5, interval=2)
                    scene_result["mobs_poll"] = poll_info
                    if evaluation is not None:
                        scene_result["entity_match"] = evaluation
                        scene_result["entity_visibility_passed"] = bool(evaluation["passed"])
                    else:
                        scene_result["entity_match"] = {"passed": False, "missing_kinds": expected}

                    if index == 0 and isinstance(scene_result.get("vm54"), dict):
                        vm54 = scene_result["vm54"]
                        near_present = (scene_result["entity_match"] or {}).get("present_kinds", [])
                        vm54["near_present_kinds"] = near_present
                        if vm54.get("status") == "DONE":
                            far_loaded = vm54.get("far_loaded") if isinstance(vm54.get("far_loaded"), dict) else {}
                            verdict = evaluate_vm54(
                                vm54.get("far_entity_match") or {},
                                near_evaluation=scene_result["entity_match"],
                                far_ready=bool(far_loaded.get("passed")),
                                near_passed=bool(scene_result["entity_visibility_passed"]),
                            )
                            vm54["status"] = verdict["status"]
                            vm54["comparison"] = verdict["comparison"]
                            if verdict["reason"]:
                                vm54["reason"] = verdict["reason"]

                    screenshot_path = out_dir / ("%s.png" % scene["id"])
                    try:
                        page.screenshot(path=str(screenshot_path))
                        scene_result["screenshot"] = analyze_screenshot(screenshot_path)
                    except Exception as error:
                        scene_result["screenshot"] = {
                            "path": str(screenshot_path),
                            "bytes": 0,
                            "error": scrub(error),
                            "image_analysis": "unavailable",
                            "classification": "capture_failed",
                            "suspicious": True,
                        }

                    if designated_timelapse:
                        if args.skip_recording:
                            scene_result["timelapse"] = {
                                "status": "SKIPPED",
                                "passed": True,
                                "reason": "--skip-recording",
                            }
                        else:
                            scene_result["timelapse"] = run_timelapse_probe(scene, scene_result)
                    else:
                        scene_result["path"] = run_camera_path_probe(scene, scene_result)
                # Cleanup runs in a finally-style path (via run_with_cleanup)
                # even on BaseException/KeyboardInterrupt after staging, so
                # persistent summoned entities are never left behind just
                # because the operator interrupted the probe. The interrupt
                # itself still propagates.
                run_with_cleanup(
                    _scene_body,
                    lambda: cleanup_scene(scene, scene_result),
                    on_error=lambda error: scene_result["errors"].append(scrub(error)),
                    on_cleanup_error=lambda error: scene_result["cleanup_errors"].append(scrub(error)),
                )

                reasons = scene_failure_reasons(
                    scene_result,
                    expected_kinds=expected,
                    designated_timelapse=designated_timelapse,
                    skip_recording=bool(args.skip_recording),
                )
                # A suspicious screenshot alone is evidence, not a failure.
                scene_result["failure_reasons"] = reasons
                scene_result["passed"] = not reasons
                scene_result["verdict"] = "PASS" if not reasons else "FAIL"
                scene_result["duration_s"] = round(time.time() - started, 1)
                return scene_result

            for index, scene in enumerate(scenes):
                probe_scene(scene, index)

            # Final reset state + metrics after, before the browser closes.
            final_sink = []
            soft_mod("POST", "/v1/camera/chunk-area", {"player": args.name, "off": True}, final_sink, "final chunk-area off")
            soft_mod("POST", "/v1/camera/view-center", {"player": args.name, "off": True}, final_sink, "final view-center off")
            _code, status_payload, _err = _mod_call_soft(args.mod_base, args.mod_token, "GET", "/v1/status")
            final_snapshot = _status_snapshot(status_payload, args.name) if isinstance(status_payload, dict) else {}
            if final_snapshot.get("current_tick_rate") not in (None, 20):
                soft_mod("POST", "/v1/timelapse/stop", {"player": args.name}, final_sink, "final timelapse/stop")
                _code, status_payload, _err = _mod_call_soft(args.mod_base, args.mod_token, "GET", "/v1/status")
                final_snapshot = _status_snapshot(status_payload, args.name) if isinstance(status_payload, dict) else {}
            summary["cleanup"] = {
                "errors": final_sink,
                "final_status": final_snapshot,
                "tick_rate": final_snapshot.get("current_tick_rate"),
                "active_path": final_snapshot.get("active_path"),
            }
            summary["metrics_after"] = collect_server_metrics(api_cfg)
    finally:
        if control_client is not None:
            control_client.close()
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        if relay is not None:
            relay.terminate()
        if serve is not None:
            serve.terminate()

    all_passed = bool(scenes) and all((s.get("passed") for s in summary["scenes"])) and bool(health.get("passed"))
    summary["overall"] = "PASS" if all_passed else "FAIL"
    summary["exit_code"] = 0 if all_passed else 1


def run(args):
    out_dir = Path(args.out_dir)
    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "out_dir": str(out_dir),
        "summary_path": str(out_dir / "summary.json"),
        "scenes": [],
        "errors": [],
        "overall": "FAIL",
        "exit_code": 1,
    }
    remember_secret(args.mod_token)
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise HarnessError("could not create out-dir %s: %s" % (out_dir, scrub(error)))
    try:
        _run_probe(args, summary, out_dir)
    except HarnessError as error:
        summary["errors"].append(scrub(error))
        if summary.get("overall") != "PASS":
            summary["overall"] = "CORE_FAILED"
            summary["exit_code"] = 1
    except Exception as error:
        summary["errors"].append("%s: %s" % (type(error).__name__, scrub(error)))
        if summary.get("overall") != "PASS":
            summary["overall"] = "CORE_FAILED"
            summary["exit_code"] = 1
    finally:
        summary["finished_at"] = datetime.now(timezone.utc).isoformat()
        if "exit_code" not in summary or summary.get("exit_code") is None:
            summary["exit_code"] = 0 if summary.get("overall") == "PASS" else 1
        try:
            (out_dir / "summary.json").write_text(
                json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
        except OSError as error:
            print("error: could not write summary.json: %s" % scrub(error), file=sys.stderr)
    return summary


def main(argv=None):
    args = build_parser().parse_args(argv)
    remember_secret(args.mod_token)
    try:
        result = run(args)
    except HarnessError as error:
        print("error: %s" % scrub(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("error: interrupted", file=sys.stderr)
        return 1
    except Exception as error:
        print("error: %s: %s" % (type(error).__name__, scrub(error)), file=sys.stderr)
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return int(result.get("exit_code", 1))


if __name__ == "__main__":
    raise SystemExit(main())
