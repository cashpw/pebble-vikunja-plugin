#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: scripts/publish.sh [--draft] [extra pebble publish flags...]

Runs tests, builds the .pbw, and publishes it live to the Pebble App Store.

Options:
  --draft    Upload as an unpublished draft instead of publishing live.
  -h, --help Show this help message.
EOF
}

DRAFT=false
EXTRA_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --draft) DRAFT=true ;;
    -h|--help) usage; exit 0 ;;
    *) EXTRA_ARGS+=("$arg") ;;
  esac
done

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

PUBLISH_ARGS=(
  --pbw "$PBW"
  --source "$SOURCE_URL"
  --release-notes "Release v${VERSION}"
  --icon-small "assets/icon-small.png"
  --icon-large "assets/icon-large.png"
)

if [ "$DRAFT" = false ]; then
  PUBLISH_ARGS+=(--is-published)
  echo "Publishing v${VERSION} live to the Pebble App Store..."
else
  echo "Uploading v${VERSION} as an unpublished draft..."
fi

exec "$PEBBLE_BIN" publish "${PUBLISH_ARGS[@]}" "${EXTRA_ARGS[@]}"
