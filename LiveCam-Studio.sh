#!/bin/sh
# Double-click after installing the project dependencies, or run in a terminal.
set -eu
cd "$(dirname "$0")"
export PATH="$PATH:$HOME/.bun/bin"
if ! command -v bun >/dev/null 2>&1 || [ ! -d node_modules ]; then
  printf '%s\n' 'Install Bun and run bun install --frozen-lockfile in this project first.' >&2
  exit 1
fi
if [ ! -s web/dist/index.html ] || [ ! -s web/dist/assets/app.js ] || [ ! -s web/dist/assets/app.css ]; then
  bun run build:web
fi
exec bun run studio:3d --open
