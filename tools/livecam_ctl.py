#!/usr/bin/env python3
"""Operator CLI for the livecam Horizon server mod (Python stdlib only).

Examples:
    LIVECAM_TOKEN=... python3 tools/livecam_ctl.py status
    python3 tools/livecam_ctl.py teleport --x 100 --y 80 --z -40 --yaw 90
    python3 tools/livecam_ctl.py tick-rate --rate 200
    python3 tools/livecam_ctl.py timelapse-start --x 0 --y 80 --z 0 --tick-rate 200
    python3 tools/livecam_ctl.py timelapse-stop --player CameraBot
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def parse_points(text):
    points = []
    for chunk in text.split(";"):
        chunk = chunk.strip()
        if not chunk:
            continue
        parts = [float(part) for part in chunk.split(",")]
        if len(parts) != 5:
            raise argparse.ArgumentTypeError(
                "each point must be x,y,z,yaw,pitch (got %r)" % chunk
            )
        points.append(parts)
    if not points:
        raise argparse.ArgumentTypeError("at least one point is required")
    return points


def build_parser():
    parser = argparse.ArgumentParser(description="livecam server control CLI")
    parser.add_argument(
        "--base-url",
        default=os.environ.get("LIVECAM_BASE_URL", "http://127.0.0.1:8765"),
        help="livecam base URL (default: %(default)s)",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("LIVECAM_TOKEN", ""),
        help="bearer token (or set LIVECAM_TOKEN)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="GET /v1/status")

    teleport = sub.add_parser("teleport", help="POST /v1/camera/teleport")
    teleport.add_argument("--player")
    teleport.add_argument("--x", type=float, required=True)
    teleport.add_argument("--y", type=float, required=True)
    teleport.add_argument("--z", type=float, required=True)
    teleport.add_argument("--yaw", type=float)
    teleport.add_argument("--pitch", type=float)

    tick_rate = sub.add_parser("tick-rate", help="POST /v1/tick-rate")
    tick_rate.add_argument("--rate", type=int, required=True)

    start = sub.add_parser("timelapse-start", help="POST /v1/timelapse/start")
    start.add_argument("--player")
    start.add_argument("--x", type=float)
    start.add_argument("--y", type=float)
    start.add_argument("--z", type=float)
    start.add_argument("--yaw", type=float)
    start.add_argument("--pitch", type=float)
    start.add_argument("--tick-rate", type=int, required=True)
    start.add_argument("--duration-ms", type=int)
    start.add_argument(
        "--points",
        type=parse_points,
        help='semicolon-separated x,y,z,yaw,pitch points, e.g. "0,80,0,0,0;50,80,50,90,0"',
    )

    stop = sub.add_parser("timelapse-stop", help="POST /v1/timelapse/stop")
    stop.add_argument("--player")

    return parser


def request(base_url, token, method, path, body=None):
    data = None
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        base_url.rstrip("/") + path, data=data, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            return response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")
        print("HTTP %s: %s" % (error.code, detail), file=sys.stderr)
        raise SystemExit(1)
    except urllib.error.URLError as error:
        print("request failed: %s" % error.reason, file=sys.stderr)
        raise SystemExit(1)


def with_player(body, player):
    if player:
        body["player"] = player
    return body


def main(argv=None):
    args = build_parser().parse_args(argv)
    if not args.token:
        print(
            "no token: pass --token or set LIVECAM_TOKEN "
            "(the livecam listener requires a server token)",
            file=sys.stderr,
        )
        return 2

    if args.command == "status":
        print(request(args.base_url, args.token, "GET", "/v1/status"))
    elif args.command == "teleport":
        body = with_player({"x": args.x, "y": args.y, "z": args.z}, args.player)
        if args.yaw is not None:
            body["yaw"] = args.yaw
        if args.pitch is not None:
            body["pitch"] = args.pitch
        print(request(args.base_url, args.token, "POST", "/v1/camera/teleport", body))
    elif args.command == "tick-rate":
        print(
            request(
                args.base_url,
                args.token,
                "POST",
                "/v1/tick-rate",
                {"rate": args.rate},
            )
        )
    elif args.command == "timelapse-start":
        body = with_player({"tick_rate": args.tick_rate}, args.player)
        if args.points:
            body["points"] = args.points
            if args.duration_ms is not None:
                body["duration_ms"] = args.duration_ms
        else:
            if args.x is None or args.y is None or args.z is None:
                print(
                    "timelapse-start without --points requires --x, --y and --z",
                    file=sys.stderr,
                )
                return 2
            body.update({"x": args.x, "y": args.y, "z": args.z})
        if args.yaw is not None:
            body["yaw"] = args.yaw
        if args.pitch is not None:
            body["pitch"] = args.pitch
        print(
            request(args.base_url, args.token, "POST", "/v1/timelapse/start", body)
        )
    elif args.command == "timelapse-stop":
        body = with_player({}, args.player)
        print(
            request(args.base_url, args.token, "POST", "/v1/timelapse/stop", body)
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
