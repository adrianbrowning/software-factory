#!/bin/sh
# Real-omp smoke: the session_stop stop gate pauses a running headless run after 3 idle stops. See
# docs/smoke-testing.md. Not part of `pnpm run test`.
# Usage: scripts/smoke-stop-gate.sh <provider/model id>   (needs omp and jq on PATH; spends up to --max-cost 5)
set -eu
model=${1:?usage: smoke-stop-gate.sh <provider/model id>}
plugin=$(cd "$(dirname "$0")/.." && pwd)
repo=$(mktemp -d /tmp/factory-smoke-XXXX)
cleanup() { status=$?; cd /; rm -rf "$repo" 2>/dev/null || { sleep 1; rm -rf "$repo" || true; }; exit "$status"; }
trap cleanup EXIT

echo "omp $(omp --version)"
command -v jq >/dev/null || { echo 'jq is required'; exit 1; }
node "$plugin/scripts/smoke-stop-gate-setup.ts" "$repo" "$model"
prompt=$(cat <<'PROMPT'
This is a scripted smoke test. Call factory_start with {"resume":"demo"} and call no other tool. Follow no Next line. End each turn with exactly the text `Still stopping for the smoke test.`, also after each notice from the factory that the run is not finished.
PROMPT
)

cd "$repo"
set -x
omp -p --wait-async --no-extensions -e "$plugin" --model "$model" --max-cost 5 "$prompt" || echo "omp exit $?"
set +x

state=$repo/.scratch/demo/state.json
[ -f "$state" ] || { echo "FAIL: no state.json"; exit 1; }
jq -e '.status == "paused"' "$state" >/dev/null || { echo "FAIL: status is $(jq -r '.status' "$state"), not paused"; exit 1; }
jq -e '[.events[] | select(.kind == "pause")] | length == 1' "$state" >/dev/null || { echo "FAIL: not exactly one pause event"; exit 1; }
detail=$(jq -r '[.events[] | select(.kind == "pause")][0].detail' "$state")
case $detail in
  'no progress after 3 stop attempts; latest tool: '*'; last assistant text: '*) ;;
  *) echo "FAIL: unexpected pause detail: $detail"; exit 1 ;;
esac
echo "$detail"
echo "OK: the stop gate paused the run after 3 idle stops, with the stop description in the pause event"
