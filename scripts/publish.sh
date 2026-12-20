#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION=$(node -e "console.log(require('./package.json').version)")
NAME=$(node -e "console.log(require('./package.json').name)")
PBW="build/${NAME}.pbw"
SOURCE_URL="https://github.com/cashpw/pebble-vikunja-plugin"

echo "Running tests..."
npm test

echo "Building ${PBW} (v${VERSION})..."
npm run build

PEBBLE_BIN="${PEBBLE_BIN:-$(command -v pebble || echo "$HOME/.local/bin/pebble")}"
if [ ! -x "$PEBBLE_BIN" ]; then
  echo "Error: pebble CLI not found. Install pebble-tool first." >&2
  exit 1
fi

echo "Publishing v${VERSION} to the Pebble App Store..."
exec "$PEBBLE_BIN" publish \
  --pbw "$PBW" \
  --source "$SOURCE_URL" \
  --release-notes "Release v${VERSION}" \
  "$@"
