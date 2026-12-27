#!/usr/bin/env bash
# Records the product walkthrough as a captioned 1080p MP4, with a matching subtitle file.
# Usage: npm run demo:video [output directory]
set -euo pipefail

cd "$(dirname "$0")/.."
OUT_DIR="${1:-artifacts}"
PORT="${DEMO_PORT:-8099}"

fallback() {
  cat >&2 <<EOF

The automatic recording cannot run: $1

To record by hand:
  1. Run "npm run demo" and open http://localhost:8080 in a private window at 1920x1080.
  2. Record that window with OBS, QuickTime or the Windows Snipping Tool.
  3. Follow docs/submission/demo-video-script.md. It lists every click with its timing.
EOF
  exit 1
}

command -v ffmpeg >/dev/null || fallback "ffmpeg is not installed"
[ -d node_modules/playwright ] || fallback "Playwright is not installed. Run \"npm ci\" first"

npm run --silent build
WORK="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# The key is cleared on purpose: the recording shows the simulator that judges will see.
env ANTHROPIC_API_KEY= OPENAI_API_KEY= DEMO_MODE=simulator PORT="$PORT" DATA_DIR="$WORK/data" LOG_LEVEL=warn node dist/server.js &
SERVER_PID=$!

mkdir -p "$OUT_DIR" "$WORK/frames"
node scripts/record-demo.mjs "http://127.0.0.1:$PORT" "$WORK/frames" "$OUT_DIR/veriflow-demo.srt" || fallback "the walkthrough stopped early, see the error above. If no browser is installed, run \"npx playwright install chromium\""

ffmpeg -loglevel error -y -f concat -safe 0 -i "$WORK/frames/list.txt" \
  -vf "fps=30,scale=1920:1080:flags=lanczos,format=yuv420p" -c:v libx264 -preset medium -crf 20 -movflags +faststart "$OUT_DIR/veriflow-demo.mp4"
echo "Saved $OUT_DIR/veriflow-demo.mp4 and $OUT_DIR/veriflow-demo.srt"
