#!/usr/bin/env python3
"""Focused pure-helper tests for tools/cinematic_probe.py.

These tests launch no browser and no server; they cover namespace
normalization, entity matching/filtering by kind+distance, movement
counting (including scene-filtered movement), the strict timelapse
pass criteria, the conservative browser-ready wait, screenshot
classification, and the seed-1234 fixture shape.
"""

import json
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

_TOOLS_DIR = Path(__file__).resolve().parent
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

import cinematic_probe as cp


class NormalizeKindTest(unittest.TestCase):
    def test_strips_minecraft_namespace(self):
        self.assertEqual(cp.normalize_kind("minecraft:cow"), "cow")
        self.assertEqual(cp.normalize_kind("minecraft:iron_golem"), "iron_golem")

    def test_lowercases_and_strips_whitespace(self):
        self.assertEqual(cp.normalize_kind("  Minecraft:COW  "), "cow")
        self.assertEqual(cp.normalize_kind("Sheep"), "sheep")

    def test_other_namespaces_and_empty(self):
        self.assertEqual(cp.normalize_kind("custom:pig"), "pig")
        self.assertEqual(cp.normalize_kind(""), "")
        self.assertEqual(cp.normalize_kind(None), "")


class EntityMatchingTest(unittest.TestCase):
    CENTER = [0, 70, 0]

    def payload(self):
        return {
            "count": 5,
            "near": [
                {"id": 1, "kind": "minecraft:cow", "pos": [3, 70, 4]},
                {"id": 2, "kind": "cow", "pos": [100, 70, 0]},
                {"id": 3, "kind": "minecraft:sheep", "pos": [-24, 70, 0]},
                {"id": 4, "kind": "minecraft:zombie", "pos": [1, 70, 1]},
                {"id": 5, "kind": "minecraft:pig"},
            ],
            "projectiles": [],
        }

    def test_filter_by_kind_and_distance(self):
        matched = cp.filter_entities_by_kind_and_distance(
            self.payload()["near"], ["cow", "sheep", "pig"], self.CENTER, radius=24
        )
        ids = [entry["id"] for entry in matched]
        # Far cow (100 away), zombie (wrong kind) and pos-less pig excluded;
        # sheep exactly at radius 24 is included.
        self.assertEqual(ids, [1, 3])

    def test_evaluate_reports_present_missing_and_pass(self):
        result = cp.evaluate_entity_visibility(self.payload(), ["cow", "sheep", "pig"], self.CENTER)
        self.assertEqual(result["present_kinds"], ["cow", "sheep"])
        self.assertEqual(result["missing_kinds"], ["pig"])
        self.assertFalse(result["passed"])
        self.assertEqual(result["count_by_kind"], {"cow": 1, "sheep": 1})
        self.assertEqual(result["total_tracked"], 5)

        passing = cp.evaluate_entity_visibility(self.payload(), ["minecraft:cow", "sheep"], self.CENTER)
        self.assertTrue(passing["passed"])
        self.assertEqual(passing["missing_kinds"], [])

    def test_dict_positions_and_list_payload(self):
        entries = [{"id": "a", "kind": "minecraft:bee", "pos": {"x": 1, "y": 72, "z": 2}}]
        result = cp.match_entities(entries, ["bee"], self.CENTER, radius=24)
        self.assertTrue(result["passed"])
        self.assertEqual(result["matched"][0]["pos"], [1.0, 72.0, 2.0])

    def test_horizontal_distance_ignores_y(self):
        self.assertEqual(cp.horizontal_distance([6, 999, 8], [0, 70, 0]), 10.0)
        big_y = [{"id": 1, "kind": "goat", "pos": [1, 999, 1]}]
        matched = cp.filter_entities_by_kind_and_distance(big_y, ["goat"], self.CENTER, radius=24)
        self.assertEqual(len(matched), 1)


class MovementCountingTest(unittest.TestCase):
    def test_counts_only_entities_moved_beyond_threshold(self):
        before = [
            {"id": 1, "kind": "minecraft:cow", "pos": [0, 70, 0]},
            {"id": 2, "kind": "minecraft:sheep", "pos": [10, 70, 10]},
            {"id": 3, "kind": "minecraft:pig", "pos": [20, 70, 20]},
        ]
        after = [
            {"id": 1, "kind": "cow", "pos": [0.3, 70, 0]},      # moved 0.3 > 0.15
            {"id": 2, "kind": "sheep", "pos": [10.05, 70, 10]},  # moved 0.05
            {"id": 4, "kind": "chicken", "pos": [0, 70, 5]},     # new: ignored
        ]
        result = cp.count_moved_entities(before, after, threshold=0.15)
        self.assertEqual(result["moved_count"], 1)
        self.assertEqual(result["matched_count"], 2)
        self.assertEqual(result["moved"][0]["id"], "1")
        self.assertEqual(cp.count_moved_mobs(before, after, threshold=0.15), 1)

    def test_exact_threshold_is_not_moved_and_payloads_accepted(self):
        before = {"near": [{"id": 7, "kind": "pig", "pos": [0, 70, 0]}]}
        after = {"near": [{"id": 7, "kind": "pig", "pos": [0.15, 70, 0]}]}
        result = cp.count_moved_entities(before, after, threshold=0.15)
        self.assertEqual(result["moved_count"], 0)

    def test_no_id_match_by_kind_does_not_count(self):
        # No stable id on either side: proximity must not invent movement,
        # even though a nearest-same-kind fallback would see 1 block moved.
        before = [{"kind": "minecraft:rabbit", "pos": [0, 70, 0]}]
        after = [{"kind": "rabbit", "pos": [1, 70, 1]}]
        result = cp.count_moved_entities(before, after)
        self.assertEqual(result["moved_count"], 0)
        self.assertEqual(result["matched_count"], 0)

    def test_mismatched_ids_do_not_count_as_movement(self):
        # Cow id 1 untracked and cow id 2 newly tracked 10 blocks away:
        # neither entity was observed moving, so moved_count stays 0.
        before = [{"id": 1, "kind": "minecraft:cow", "pos": [0, 70, 0]}]
        after = [{"id": 2, "kind": "cow", "pos": [10, 70, 0]}]
        result = cp.count_moved_entities(before, after)
        self.assertEqual(result["moved_count"], 0)
        self.assertEqual(result["matched_count"], 0)

    def test_empty_id_does_not_count_as_stable_id(self):
        before = [{"id": "", "kind": "cow", "pos": [0, 70, 0]}]
        after = [{"id": "", "kind": "cow", "pos": [5, 70, 0]}]
        result = cp.count_moved_entities(before, after)
        self.assertEqual(result["moved_count"], 0)
        self.assertEqual(result["matched_count"], 0)


class MovementForSceneTest(unittest.TestCase):
    CENTER = [0, 70, 0]

    def test_counts_only_filtered_scene_entities(self):
        before = {
            "near": [
                {"id": 1, "kind": "minecraft:cow", "pos": [1, 70, 1]},      # staged, moves
                {"id": 2, "kind": "cow", "pos": [100, 70, 0]},               # far: filtered out
                {"id": 3, "kind": "minecraft:zombie", "pos": [1, 70, 1]},    # wrong kind
                {"id": 4, "kind": "sheep", "pos": [5, 70, 5]},               # staged, stays
            ]
        }
        after = {
            "near": [
                {"id": 1, "kind": "cow", "pos": [2, 70, 1]},                 # moved 1.0
                {"id": 2, "kind": "cow", "pos": [105, 70, 0]},               # far cow moved 5.0
                {"id": 3, "kind": "zombie", "pos": [4, 70, 1]},              # wrong kind moved
                {"id": 4, "kind": "sheep", "pos": [5.05, 70, 5]},            # moved 0.05 only
            ]
        }
        result = cp.movement_for_scene(before, after, ["cow", "sheep"], self.CENTER)
        self.assertEqual(result["moved_count"], 1)
        self.assertEqual(result["moved"][0]["id"], "1")
        self.assertEqual(result["before_filtered_count"], 2)
        self.assertEqual(result["after_filtered_count"], 2)
        self.assertEqual(result["expected_kinds"], ["cow", "sheep"])
        self.assertEqual(result["radius"], cp.ENTITY_MATCH_RADIUS)

    def test_distant_or_wrong_kind_movement_alone_does_not_count(self):
        before = [
            {"id": 1, "kind": "cow", "pos": [1, 70, 1]},
            {"id": 2, "kind": "cow", "pos": [100, 70, 0]},
            {"id": 3, "kind": "zombie", "pos": [1, 70, 1]},
        ]
        after = [
            {"id": 1, "kind": "cow", "pos": [1.05, 70, 1]},   # staged cow barely moves
            {"id": 2, "kind": "cow", "pos": [110, 70, 0]},    # far cow moves a lot
            {"id": 3, "kind": "zombie", "pos": [9, 70, 1]},   # wrong kind moves a lot
        ]
        result = cp.movement_for_scene(before, after, ["minecraft:cow"], self.CENTER)
        self.assertEqual(result["moved_count"], 0)
        self.assertEqual(result["before_filtered_count"], 1)

    def test_radius_and_threshold_are_respected(self):
        before = [{"id": 1, "kind": "pig", "pos": [10, 70, 0]}]
        after = [{"id": 1, "kind": "pig", "pos": [11, 70, 0]}]
        # Pig is 10 from center: excluded by a radius of 5.
        self.assertEqual(
            cp.movement_for_scene(before, after, ["pig"], self.CENTER, radius=5)["moved_count"], 0
        )
        # Included at radius 24, but a 2.0 threshold swallows the 1.0 move.
        self.assertEqual(
            cp.movement_for_scene(before, after, ["pig"], self.CENTER, threshold=2.0)["moved_count"], 0
        )
        self.assertEqual(cp.movement_for_scene(before, after, ["pig"], self.CENTER)["moved_count"], 1)


class TimelapseCriteriaTest(unittest.TestCase):
    CENTER = [0, 70, 0]

    def passing_kwargs(self):
        before = [{"id": 1, "kind": "cow", "pos": [1, 70, 1]}]
        after = [{"id": 1, "kind": "cow", "pos": [2, 70, 1]}]
        return {
            "recording_active": True,
            "packet_count": 120,
            "status_available": True,
            "status_error": None,
            "after_evaluation": cp.evaluate_entity_visibility(after, ["cow"], self.CENTER),
            "movement": cp.movement_for_scene(before, after, ["cow"], self.CENTER),
            "mcpr_valid": True,
            "mcpr_error": None,
        }

    def evaluate(self, **overrides):
        kwargs = self.passing_kwargs()
        kwargs.update(overrides)
        return cp.evaluate_timelapse_criteria(**kwargs)

    def test_all_criteria_pass(self):
        result = self.evaluate()
        self.assertTrue(result["passed"])
        self.assertEqual(result["status"], "PASS")
        self.assertEqual(result["failure_reasons"], [])
        self.assertTrue(all(result["criteria"].values()))

    def test_valid_mcpr_alone_is_not_enough_without_recording_status(self):
        # Even with a valid .mcpr, an unavailable recording status fails.
        result = self.evaluate(status_available=False, status_error="control timed out")
        self.assertFalse(result["passed"])
        self.assertTrue(any("recording status unavailable" in r for r in result["failure_reasons"]))

        result = self.evaluate(recording_active=None, packet_count=None)
        self.assertFalse(result["passed"])
        self.assertTrue(any("recording status unavailable" in r for r in result["failure_reasons"]))

    def test_inactive_recording_with_zero_packets_fails(self):
        result = self.evaluate(recording_active=False, packet_count=0)
        self.assertFalse(result["passed"])
        self.assertFalse(result["criteria"]["recording_status_active_or_packets_gt0"])
        self.assertTrue(any("not active" in r for r in result["failure_reasons"]))

    def test_packet_count_alone_can_satisfy_recording_criterion(self):
        result = self.evaluate(recording_active=None, packet_count=7)
        self.assertTrue(result["criteria"]["recording_status_active_or_packets_gt0"])
        self.assertTrue(result["passed"])

    def test_missing_kind_after_timelapse_fails(self):
        after = [{"id": 1, "kind": "cow", "pos": [1, 70, 1]}]
        result = self.evaluate(
            after_evaluation=cp.evaluate_entity_visibility(after, ["cow", "pig"], self.CENTER)
        )
        self.assertFalse(result["passed"])
        self.assertFalse(result["criteria"]["expected_kinds_present_after"])
        self.assertTrue(any("pig" in r for r in result["failure_reasons"]))

    def test_unavailable_after_evaluation_fails(self):
        result = self.evaluate(after_evaluation=None)
        self.assertFalse(result["passed"])
        self.assertTrue(any("after-timelapse" in r for r in result["failure_reasons"]))

    def test_no_filtered_movement_fails(self):
        still = [{"id": 1, "kind": "cow", "pos": [1, 70, 1]}]
        result = self.evaluate(movement=cp.movement_for_scene(still, still, ["cow"], self.CENTER))
        self.assertFalse(result["passed"])
        self.assertFalse(result["criteria"]["filtered_entity_moved"])
        self.assertTrue(any("no filtered/staged entity moved" in r for r in result["failure_reasons"]))

        result = self.evaluate(movement=None)
        self.assertFalse(result["passed"])
        self.assertTrue(any("movement unavailable" in r for r in result["failure_reasons"]))

    def test_invalid_or_unrecovered_mcpr_fails(self):
        result = self.evaluate(mcpr_valid=False, mcpr_error="not a zip archive")
        self.assertFalse(result["passed"])
        self.assertFalse(result["criteria"]["mcpr_valid"])
        self.assertTrue(any(".mcpr" in r and "not a zip" in r for r in result["failure_reasons"]))

        result = self.evaluate(mcpr_valid=None, mcpr_error=None)
        self.assertFalse(result["passed"])
        self.assertTrue(any(".mcpr validity unavailable" in r for r in result["failure_reasons"]))


class _FakeControlClient:
    """Returns queued status answers, repeating the last one forever."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = 0

    def control(self, line, timeout=30):
        self.calls += 1
        if len(self.answers) > 1:
            return self.answers.pop(0)
        return self.answers[0]


def _ready_status(pending=0, loaded=True):
    return {
        "player": {"name": "CameraBot"},
        "server": {"loaded": loaded},
        "terrain_loading": False,
        "pending_chunks": pending,
    }


class WaitBrowserReadyTest(unittest.TestCase):
    def test_requires_two_consecutive_ready_and_min_elapsed(self):
        fake = _FakeControlClient([_ready_status()])
        ready, observation = cp._wait_browser_ready(
            fake, "CameraBot", timeout=5, min_consecutive_ready=2, min_elapsed_s=0.25, poll_interval_s=0.05
        )
        self.assertTrue(ready)
        self.assertGreaterEqual(fake.calls, 2)
        self.assertGreaterEqual(observation["elapsed_s"], 0.25)
        self.assertGreaterEqual(observation["consecutive_ready"], 2)
        self.assertEqual(observation["required_consecutive_ready"], 2)
        self.assertFalse(observation["pending_chunks_seen_nonzero"])
        self.assertEqual(len(observation["observations"]), observation["polls"])

    def test_first_ready_answer_alone_does_not_pass(self):
        # Always-ready answers, but the (default) 4s minimum elapsed and
        # the 2-consecutive requirement cannot both be met in 0.3s.
        fake = _FakeControlClient([_ready_status()])
        ready, observation = cp._wait_browser_ready(fake, "CameraBot", timeout=0.3, poll_interval_s=0.05)
        self.assertFalse(ready)
        self.assertEqual(observation["min_elapsed_s"], cp.READY_MIN_ELAPSED_S)
        self.assertGreaterEqual(observation["polls"], 1)

    def test_non_ready_poll_resets_consecutive_ready(self):
        fake = _FakeControlClient(
            [
                _ready_status(),
                _ready_status(pending=3, loaded=False),
                _ready_status(),
                _ready_status(),
            ]
        )
        ready, observation = cp._wait_browser_ready(
            fake, "CameraBot", timeout=5, min_consecutive_ready=2, min_elapsed_s=0, poll_interval_s=0.01
        )
        self.assertTrue(ready)
        self.assertEqual(fake.calls, 4)
        self.assertEqual(observation["observations"][1]["consecutive_ready"], 0)
        self.assertFalse(observation["observations"][1]["ready"])

    def test_pending_nonzero_is_recorded_but_not_required(self):
        # Pending chunks seen while streaming, then ready twice: passes,
        # and the nonzero sighting is in the observation.
        fake = _FakeControlClient([_ready_status(pending=5, loaded=False), _ready_status(), _ready_status()])
        ready, observation = cp._wait_browser_ready(
            fake, "CameraBot", timeout=5, min_consecutive_ready=2, min_elapsed_s=0, poll_interval_s=0.01
        )
        self.assertTrue(ready)
        self.assertTrue(observation["pending_chunks_seen_nonzero"])
        self.assertTrue(observation["pending_chunks_ever_nonzero"])

        # Never seeing pending chunks nonzero does not block readiness.
        fake = _FakeControlClient([_ready_status(), _ready_status()])
        ready, observation = cp._wait_browser_ready(
            fake, "CameraBot", timeout=5, min_consecutive_ready=2, min_elapsed_s=0, poll_interval_s=0.01
        )
        self.assertTrue(ready)
        self.assertFalse(observation["pending_chunks_seen_nonzero"])

    def test_pending_chunks_is_nonzero_helper(self):
        self.assertTrue(cp.pending_chunks_is_nonzero(3))
        self.assertTrue(cp.pending_chunks_is_nonzero([1, 2]))
        self.assertFalse(cp.pending_chunks_is_nonzero(0))
        self.assertFalse(cp.pending_chunks_is_nonzero(None))
        self.assertFalse(cp.pending_chunks_is_nonzero(False))
        self.assertFalse(cp.pending_chunks_is_nonzero([]))


class ScreenshotClassificationTest(unittest.TestCase):
    def test_near_black_and_low_variance(self):
        classification = cp.classify_screenshot_metrics(1.0, 0.2, file_bytes=10000)
        self.assertIn("near_black", classification)
        self.assertIn("low_variance", classification)
        self.assertTrue(cp.is_suspicious_screenshot({"classification": classification}))

    def test_near_black_alone_and_low_variance_alone(self):
        self.assertEqual(cp.classify_screenshot_metrics(5.0, 30.0), "near_black")
        self.assertEqual(cp.classify_screenshot_metrics(120.0, 0.5), "low_variance")

    def test_healthy_screenshot_is_ok(self):
        self.assertEqual(cp.classify_screenshot_metrics(120.0, 40.0, file_bytes=50000), "ok")
        self.assertFalse(
            cp.is_suspicious_screenshot(
                {"mean_brightness": 120.0, "stddev": 40.0, "bytes": 50000, "classification": "ok"}
            )
        )

    def test_size_only_heuristic_without_pixel_metrics(self):
        self.assertEqual(cp.classify_screenshot_metrics(file_bytes=100), "suspicious_small_file")
        self.assertEqual(cp.classify_screenshot_metrics(file_bytes=50000), "unknown")

    def test_analyze_missing_and_garbage_files_does_not_raise(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = cp.analyze_screenshot(Path(tmp) / "nope.png")
            self.assertEqual(missing["bytes"], 0)
            self.assertTrue(missing["suspicious"])

            garbage = Path(tmp) / "garbage.png"
            garbage.write_bytes(b"not a png")
            result = cp.analyze_screenshot(garbage)
            self.assertEqual(result["bytes"], 9)
            self.assertEqual(result["image_analysis"], "unavailable")
            self.assertTrue(result["suspicious"])

    def test_analyze_real_dark_png_with_pillow(self):
        try:
            from PIL import Image
        except Exception:
            self.skipTest("Pillow not available")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "dark.png"
            Image.new("L", (8, 8), color=0).save(path)
            result = cp.analyze_screenshot(path)
            self.assertLess(result["mean_brightness"], cp.NEAR_BLACK_MEAN)
            self.assertIn("near_black", result["classification"])
            self.assertTrue(result["suspicious"])


class CommandBuildingTest(unittest.TestCase):
    def test_summon_motion_blocking_and_direct_fallback(self):
        spec = {"kind": "minecraft:cow", "offset": [3, 1, -2]}
        execute = cp.build_summon_commands([spec], [100, 70, 200])[0]
        self.assertEqual(
            execute,
            "execute positioned 103 0 198 positioned over motion_blocking run "
            'summon minecraft:cow ~ ~ ~ {PersistenceRequired:1b,Tags:["livecam_probe"]}',
        )
        direct = cp.build_summon_commands([spec], [100, 70, 200], direct=True)[0]
        self.assertEqual(
            direct,
            'summon minecraft:cow 103 71 198 {PersistenceRequired:1b,Tags:["livecam_probe"]}',
        )

    def test_kill_commands_are_tag_only_without_positional_restriction(self):
        lines = cp.build_kill_commands(["minecraft:cow", "cow", "sheep"], [100, 70, 200], radius=24)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], "kill @e[type=minecraft:cow,tag=livecam_probe]")
        self.assertEqual(lines[1], "kill @e[type=minecraft:sheep,tag=livecam_probe]")
        for line in lines:
            # Tag-only: a natural untagged cow near the center must survive,
            # and a staged cow that wandered far away must still be killed.
            self.assertIn("tag=%s" % cp.PROBE_TAG, line)
            self.assertNotIn("distance=", line)
            self.assertNotIn("x=", line)
            self.assertNotIn("z=", line)
        self.assertEqual(cp.PROBE_TAG, "livecam_probe")
        self.assertEqual(cp.build_tag_kill_command(), "kill @e[tag=livecam_probe]")
        self.assertEqual(cp.build_kill_commands([]), ["kill @e[tag=livecam_probe]"])

    def test_server_api_base_forms(self):
        self.assertEqual(cp.server_api_base("127.0.0.1:8766"), "http://127.0.0.1:8766")
        self.assertEqual(cp.server_api_base("http://127.0.0.1:8766/"), "http://127.0.0.1:8766")
        self.assertEqual(cp.server_api_base(8766), "http://127.0.0.1:8766")

    def test_admin_failure_markers(self):
        self.assertTrue(cp.admin_output_indicates_failure("That position is not loaded"))
        self.assertTrue(cp.admin_output_indicates_failure("No entity was found"))
        self.assertFalse(cp.admin_output_indicates_failure("Summoned new Cow"))


class CanonicalPathTest(unittest.TestCase):
    def test_relative_web_paths_resolve_to_absolute(self):
        # Child processes run with cwd=web_root, so relative --web-root /
        # --resources must be canonicalized before they are reused there.
        web_root = cp._canonical_path("../horizon-web-web")
        self.assertTrue(web_root.is_absolute())
        self.assertEqual(web_root.name, "horizon-web-web")
        self.assertNotIn("..", web_root.parts)
        resources = cp._canonical_path("../horizon-web-web/.local/horizon-web-resources.zip")
        self.assertTrue(resources.is_absolute())
        self.assertEqual(resources.name, "horizon-web-resources.zip")
        self.assertEqual(resources.parent.name, ".local")

    def test_expanduser(self):
        expanded = cp._canonical_path("~/some-probe-dir")
        self.assertTrue(expanded.is_absolute())
        self.assertNotIn("~", expanded.parts)


class VM00HealthTest(unittest.TestCase):
    def snapshot(self, **overrides):
        snap = {
            "parseable": True,
            "ok": True,
            "tick": 100,
            "server_active": True,
            "current_tick_rate": 20,
            "listener_enabled": True,
        }
        snap.update(overrides)
        return snap

    def test_passing_when_all_requirements_met(self):
        result = cp.evaluate_vm00_health(self.snapshot(tick=10), self.snapshot(tick=50))
        self.assertTrue(result["passed"])
        self.assertTrue(result["tick_advanced"])
        self.assertEqual(set(result), {"passed", "tick_advanced", "criteria", "failure_reasons"})
        self.assertTrue(all(result["criteria"].values()))
        self.assertEqual(result["failure_reasons"], [])

    def test_accelerated_tick_rate_fails_even_when_tick_advances(self):
        result = cp.evaluate_vm00_health(
            self.snapshot(tick=10, current_tick_rate=80), self.snapshot(tick=500, current_tick_rate=80)
        )
        self.assertFalse(result["passed"])
        self.assertTrue(result["tick_advanced"])
        self.assertFalse(result["criteria"]["current_tick_rate_is_20"])
        self.assertTrue(any("current_tick_rate is not 20" in r for r in result["failure_reasons"]))

    def test_listener_disabled_and_inactive_server_fail(self):
        result = cp.evaluate_vm00_health(self.snapshot(tick=10), self.snapshot(tick=50, listener_enabled=False))
        self.assertFalse(result["passed"])
        self.assertTrue(any("listener_enabled" in r for r in result["failure_reasons"]))

        result = cp.evaluate_vm00_health(self.snapshot(tick=10), self.snapshot(tick=50, server_active=False))
        self.assertFalse(result["passed"])
        self.assertTrue(any("server_active" in r for r in result["failure_reasons"]))

        result = cp.evaluate_vm00_health(self.snapshot(tick=10), self.snapshot(tick=10))
        self.assertFalse(result["passed"])
        self.assertTrue(any("tick did not advance" in r for r in result["failure_reasons"]))

    def test_probe_vm00_health_accelerated_server_fails(self):
        first = {"ok": True, "tick": 10, "server_active": True, "current_tick_rate": 80, "listener": {"enabled": True}}
        second = {"ok": True, "tick": 400, "server_active": True, "current_tick_rate": 80, "listener": {"enabled": True}}
        with mock.patch.object(cp, "_mod_request", side_effect=[(200, first), (200, second)]), mock.patch.object(
            cp.time, "sleep", lambda _s: None
        ):
            result = cp._probe_vm00_health("http://127.0.0.1:8765", "token", "CameraBot")
        self.assertFalse(result["passed"])
        self.assertEqual(result["second"]["current_tick_rate"], 80)
        self.assertTrue(result["second"]["listener_enabled"])


class VM54ComparisonTest(unittest.TestCase):
    CENTER = [0, 70, 0]
    EXPECTED = ["cow", "villager"]

    def evaluation(self, entries):
        return cp.evaluate_entity_visibility(entries, self.EXPECTED, self.CENTER)

    def near_passing(self):
        return self.evaluation(
            [
                {"id": 1, "kind": "cow", "pos": [1, 70, 1]},
                {"id": 2, "kind": "villager", "pos": [2, 70, 2]},
            ]
        )

    def test_partial_absence_when_only_some_kinds_tracked_far(self):
        # Cow tracked far but villager missing: partial, not total, absence.
        far = self.evaluation([{"id": 1, "kind": "cow", "pos": [1, 70, 1]}])
        self.assertEqual(far["missing_kinds"], ["villager"])
        result = cp.evaluate_vm54(far, near_evaluation=self.near_passing(), far_ready=True)
        self.assertEqual(result["status"], "DONE")
        self.assertEqual(
            result["comparison"], "entities_partially_absent_when_body_far_present_when_body_near"
        )

    def test_total_absence_only_when_nothing_matched_far(self):
        far = self.evaluation([{"id": 9, "kind": "zombie", "pos": [1, 70, 1]}])
        self.assertEqual(far["matched_count"], 0)
        result = cp.evaluate_vm54(far, near_evaluation=self.near_passing(), far_ready=True)
        self.assertEqual(result["comparison"], "entities_absent_when_body_far_present_when_body_near")

    def test_present_when_body_far(self):
        result = cp.evaluate_vm54(self.near_passing(), near_evaluation=self.near_passing(), far_ready=True)
        self.assertEqual(result["comparison"], "entities_present_when_body_far")

    def test_incomplete_when_near_does_not_pass(self):
        far = self.evaluation([{"id": 1, "kind": "cow", "pos": [1, 70, 1]}])
        near = self.evaluation([{"id": 1, "kind": "cow", "pos": [1, 70, 1]}])
        result = cp.evaluate_vm54(far, near_evaluation=near, far_ready=True)
        self.assertEqual(result["comparison"], "entities_incomplete_when_body_near")

    def test_far_readiness_timeout_is_blocked_not_done(self):
        far = self.evaluation([])
        result = cp.evaluate_vm54(far, near_evaluation=self.near_passing(), far_ready=False)
        self.assertEqual(result["status"], "BLOCKED")
        self.assertIn("inconclusive", result["comparison"])


class SceneFailureReasonsTest(unittest.TestCase):
    def test_failed_staging_fails_scene_even_if_natural_entities_match(self):
        # Natural pig beside the scene makes visibility pass, but the pig
        # summon failed: the scene must still fail on staging.
        result = {
            "loaded": {"passed": True},
            "staging_all_succeeded": False,
            "entity_visibility_passed": True,
            "entity_match": {"present_kinds": ["pig"], "missing_kinds": []},
            "timelapse": {"passed": True},
            "path": {"passed": True},
        }
        reasons = cp.scene_failure_reasons(result, expected_kinds=["pig"], designated_timelapse=True)
        self.assertTrue(any("staging_all_succeeded" in r for r in reasons))

    def test_successful_staging_can_pass(self):
        result = {
            "loaded": {"passed": True},
            "staging_all_succeeded": True,
            "entity_visibility_passed": True,
            "entity_match": {"present_kinds": ["pig"], "missing_kinds": []},
            "timelapse": {"passed": True},
            "path": {"passed": True},
        }
        self.assertEqual(cp.scene_failure_reasons(result, designated_timelapse=True), [])
        self.assertEqual(cp.scene_failure_reasons(result, designated_timelapse=False), [])


class RunWithCleanupTest(unittest.TestCase):
    def test_keyboard_interrupt_still_cleans_up_and_propagates(self):
        calls = []

        def body():
            raise KeyboardInterrupt

        with self.assertRaises(KeyboardInterrupt):
            cp.run_with_cleanup(body, lambda: calls.append("cleaned"))
        self.assertEqual(calls, ["cleaned"])

    def test_ordinary_errors_are_recorded_and_cleanup_still_runs(self):
        errors = []
        cleanup_errors = []
        calls = []

        def body():
            raise ValueError("boom")

        def cleanup():
            calls.append("cleaned")
            raise RuntimeError("cleanup boom")

        cp.run_with_cleanup(body, cleanup, on_error=errors.append, on_cleanup_error=cleanup_errors.append)
        self.assertEqual(calls, ["cleaned"])
        self.assertEqual(len(errors), 1)
        self.assertEqual(len(cleanup_errors), 1)

    def test_successful_body_still_cleans_up(self):
        calls = []
        cp.run_with_cleanup(lambda: calls.append("body"), lambda: calls.append("cleaned"))
        self.assertEqual(calls, ["body", "cleaned"])


class SceneFixtureTest(unittest.TestCase):
    def test_seed1234_fixture_shape(self):
        path = _TOOLS_DIR / "cinematic_scenes_seed1234.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        cp.validate_scene_config(data)
        self.assertEqual(data["seed"], 1234)
        ids = [scene["id"] for scene in data["scenes"]]
        self.assertEqual(
            ids,
            ["village_plains", "forest_river", "ice_spikes", "cherry_meadow", "mountain", "desert_longjump"],
        )
        village = data["scenes"][0]
        self.assertTrue(village["probe_timelapse"])
        for kind in ("villager", "iron_golem", "cow", "sheep", "pig", "chicken"):
            self.assertIn(kind, village["expected_kinds"])
        for scene in data["scenes"]:
            self.assertEqual(len(scene["vantage"]), 5)
            self.assertGreaterEqual(len(scene["path"]), 2)


if __name__ == "__main__":
    unittest.main()
