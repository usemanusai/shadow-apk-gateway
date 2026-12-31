#!/bin/sh
# Supervisor for the Next.js dev server. The sandbox OOM-kills processes when
# QA Chrome + qemu + Next peak together — this restarts it automatically, and
# an RSS watchdog recycles the server before its caches can grow back to OOM
# size (dev-mode compile caches regrow; a periodic recycle is the ops answer).
LOG=/home/z/my-project/logs/next-dev.log
N=0
while [ "$N" -lt 200 ]; do
  echo "[next-supervisor] starting attempt $((N + 1)) at $(date -Is)" >> "$LOG"
  cd /home/z/my-project || exit 1
  NODE_OPTIONS=--max-old-space-size=640 bun run dev >> "$LOG" 2>&1 &
  DEV_PID=$!
  # RSS watchdog: recycle next-server when RSS exceeds 1500MB (dev baseline
  # after full compile is ~1.2GB; beyond that it's cache ballooning).
  while kill -0 "$DEV_PID" 2>/dev/null; do
    sleep 60
    for P in $(pgrep -f "next-server" 2>/dev/null); do
      RSS=$(awk '/VmRSS/{print int($2/1024)}' "/proc/$P/status" 2>/dev/null)
      if [ "${RSS:-0}" -gt 1500 ]; then
        echo "[next-supervisor] RSS watchdog: recycling next-server (pid $P, ${RSS}MB) at $(date -Is)" >> "$LOG"
        kill -9 "$P" 2>/dev/null
      fi
    done
  done
  wait "$DEV_PID"
  CODE=$?
  echo "[next-supervisor] dev server exited code=$CODE at $(date -Is)" >> "$LOG"
  N=$((N + 1))
  sleep 4
done
echo "[next-supervisor] giving up after 200 attempts" >> "$LOG"
