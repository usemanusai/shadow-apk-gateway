#!/bin/sh
# Supervisor for the REAL Android emulator. Restarts qemu if it dies (e.g. OOM)
# and logs every exit so we can diagnose stability.
#
# Boot-quality tracking: after each attempt we check whether the device reached
# "online" (device-online.marker written/touched during this attempt). If not,
# the next attempt boots COLD (-no-snapshot) once to recover from snapshot
# corruption or a bad quickboot restore. Max 100 consecutive attempts.
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOG_DIR="${LOG_DIR:-$ROOT/logs}"
mkdir -p "$LOG_DIR"
LOG="${LOG_DIR}/emulator.log"
MARKER="${DEVICE_ONLINE_MARKER:-${LOG_DIR}/device-online.marker}"
BOOT="${ROOT}/mini-services/device-service/boot-emulator.sh"
N=0
COLD=1   # first attempt after a restart is cold — snapshots from a previous
         # uptime cannot be trusted (qemu/binary/config drift)
while [ "$N" -lt 100 ]; do
  echo "[supervisor] boot attempt $((N + 1)) at $(date -Is) cold=$COLD" >> "$LOG"
  MARKER_BEFORE=0
  if [ -f "$MARKER" ]; then
    MARKER_BEFORE=$(stat -c %Y "$MARKER" 2>/dev/null || echo 0)
  fi
  COLD="$COLD" "$BOOT" >> "$LOG" 2>&1
  CODE=$?
  MARKER_AFTER=0
  if [ -f "$MARKER" ]; then
    MARKER_AFTER=$(stat -c %Y "$MARKER" 2>/dev/null || echo 0)
  fi
  echo "[supervisor] emulator exited code=$CODE at $(date -Is)" >> "$LOG"
  if [ "$CODE" = "0" ] && [ "$MARKER_AFTER" -gt "$MARKER_BEFORE" ]; then
    # Reached a healthy online state this attempt — trust quickboot next time.
    COLD=0
  else
    COLD=1
  fi
  N=$((N + 1))
  sleep 5
done
echo "[supervisor] giving up after 100 attempts" >> "$LOG"
