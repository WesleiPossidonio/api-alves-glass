#!/usr/bin/env bash
set -euo pipefail

# Host-only forwarder: never give n8n a second network just to expose the UI.
container=feature006-n8n-local
network=feature006-n8n-api-private
pidfile="${XDG_RUNTIME_DIR:-/tmp}/feature006-n8n-editor-$(id -u).pid"
logfile="${XDG_RUNTIME_DIR:-/tmp}/feature006-n8n-editor-$(id -u).log"

case "${1:-}" in
  start)
    command -v socat >/dev/null || { echo 'socat is required on the local host' >&2; exit 1; }
    if [[ -f "$pidfile" ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      echo "Editor forwarder already running (PID $(cat "$pidfile"))"
      exit 0
    fi
    ip=$(docker inspect "$container" --format "{{with index .NetworkSettings.Networks \"$network\"}}{{.IPAddress}}{{end}}")
    [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'n8n is not attached to the private network' >&2; exit 1; }
    # Listen on loopback only; n8n still has no gateway to the host or DB.
    nohup socat TCP4-LISTEN:5678,bind=127.0.0.1,reuseaddr,fork "TCP4:$ip:5678" >"$logfile" 2>&1 </dev/null &
    pid=$!
    sleep 0.3
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || true
      echo "Unable to bind 127.0.0.1:5678; see $logfile" >&2
      exit 1
    fi
    printf '%s\n' "$pid" >"$pidfile"
    echo 'Editor forwarded on http://127.0.0.1:5678 (local host only)'
    ;;
  stop)
    if [[ -f "$pidfile" ]]; then
      pid=$(cat "$pidfile")
      # Do not kill an unrelated process if the PID has been recycled.
      if [[ -r "/proc/$pid/cmdline" ]] && tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q 'socat TCP4-LISTEN:5678,bind=127.0.0.1'; then
        kill "$pid"
      fi
      rm -f "$pidfile"
    fi
    ;;
  *) echo "Usage: $0 {start|stop}" >&2; exit 2 ;;
esac