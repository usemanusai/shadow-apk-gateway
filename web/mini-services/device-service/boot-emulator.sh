#!/bin/sh
# Boots the REAL Android emulator (shadow-phone AVD) in software-emulation mode.
# No KVM is available in this sandbox -> TCG pure-emulation. Slow boot is REAL boot.
#
# Boot strategy (quickboot): when COLD=1 the emulator starts from a clean boot
# (-no-snapshot). Otherwise it loads the last saved guest snapshot and saves a
# fresh one on graceful exit (adb emu kill) — cutting restarts from ~15 minutes
# to a couple of minutes. The supervisor sets COLD=1 automatically whenever the
# previous attempt failed to reach a healthy boot (e.g. snapshot corruption,
# OOM mid-boot, config change).
#
# Environment:
#   ANDROID_SDK_ROOT   Android SDK path (default: $HOME/Android/Sdk)
#   ANDROID_AVD_HOME   AVD directory (default: $HOME/.android/avd)
#   AVD_NAME           AVD name (default: shadow-phone)
#   LOG_DIR            log directory (default: <repo>/logs)
#   EMULATOR_MEMORY    guest RAM in MB (default: 896)
#   EMULATOR_CORES     guest cores (default: 2)
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
export LD_LIBRARY_PATH="${ANDROID_SDK_ROOT}/emulator/lib64:${LD_LIBRARY_PATH:-}"
LOG_DIR="${LOG_DIR:-$ROOT/logs}"
mkdir -p "$LOG_DIR"

SNAPSHOT_FLAGS=""
if [ "${COLD:-0}" = "1" ]; then
  SNAPSHOT_FLAGS="-no-snapshot"
  echo "[boot-emulator] cold boot requested" >&2
else
  echo "[boot-emulator] quickboot (load/save snapshot)" >&2
fi

exec "${ANDROID_SDK_ROOT}/emulator/emulator" \
  -avd "${AVD_NAME:-shadow-phone}" \
  -no-window \
  -no-audio \
  -no-boot-anim \
  $SNAPSHOT_FLAGS \
  -accel off \
  -memory "${EMULATOR_MEMORY:-896}" \
  -cores "${EMULATOR_CORES:-2}" \
  -gpu swiftshader_indirect \
  -partition-size 2048 \
  -metrics-to-file "${LOG_DIR}/emulator-metrics.txt"
