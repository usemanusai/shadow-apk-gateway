#!/bin/sh
# Supervisor for the device-service (bun). The sandbox OOM-killers and guest
# wedges can take the service down; this restarts it so the phone stack
# self-heals. The emulator itself is owned by supervise-emulator.sh — this
# only guards the bridge service.
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOG_DIR="${LOG_DIR:-$ROOT/logs}"
mkdir -p "$LOG_DIR"
LOG="${LOG_DIR}/device-service.log"
DIR="${ROOT}/mini-services/device-service"
N=0
while [ "$N" -lt 200 ]; do
  echo "[device-supervisor] starting attempt $((N + 1)) at $(date -Is)" >> "$LOG"
  cd "$DIR" || exit 1
  bun run start >> "$LOG" 2>&1
  CODE=$?
  echo "[device-supervisor] device-service exited code=$CODE at $(date -Is)" >> "$LOG"
  N=$((N + 1))
  sleep 3
done
echo "[device-supervisor] giving up after 200 attempts" >> "$LOG"
