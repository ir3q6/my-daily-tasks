#!/usr/bin/env bash
# Run HumanTapUITests on a connected iPhone from the terminal (macOS + Xcode).
#
#   ./run-xcuitest.sh <TapRunner.xcodeproj> <device-udid> [config.json]
#
# The JSON (same format as ../appium/config.example.json) is passed to the test
# as TAP_CONFIG: xcodebuild forwards any TEST_RUNNER_* variable to the test
# runner with the prefix removed.
# STOP: Ctrl+C here, or swipe Home on the phone.
set -euo pipefail

PROJECT="${1:?path to TapRunner.xcodeproj}"
UDID="${2:?device UDID (xcrun xctrace list devices)}"
CONFIG="${3:-}"

if [[ -n "$CONFIG" ]]; then
  # Validate the JSON first so a typo fails here, not on the phone.
  python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$CONFIG"
  export TEST_RUNNER_TAP_CONFIG="$(cat "$CONFIG")"
fi

exec xcodebuild test \
  -project "$PROJECT" \
  -scheme TapRunner \
  -destination "id=$UDID" \
  -only-testing:TapRunnerUITests/HumanTapUITests/testHumanTaps
