#!/bin/bash
# up | down | status for the GitLab MCP loopback proxy (gitlab-mcp-proxy.mjs)
set -u
SELF=gitlab-mcp-proxy.mjs
PORT=${PORT:-3723}

# install-level env (PORT, GITLAB_MCP_URL, GITLAB_API, the policy knobs); set -a so plain assignments reach `nohup node`
CONFIG_DIR=${GITLAB_MCP_CONFIG_DIR:-$HOME/.config/gitlab-mcp-proxy}
if [ -n "${GITLAB_MCP_CONFIG_DIR:-}" ] && [ ! -r "$CONFIG_DIR/env" ]; then
  echo "GITLAB_MCP_CONFIG_DIR=$GITLAB_MCP_CONFIG_DIR has no readable env — create it, or unset the variable" >&2
  exit 1
fi
if [ -r "$CONFIG_DIR/env" ]; then
  set -a; . "$CONFIG_DIR/env"; set +a
fi

# per port, after the env: an instance on another PORT gets its own log
LOG=${XDG_STATE_HOME:-$HOME/.local/state}/gitlab-mcp-proxy/gitlab-mcp-proxy-$PORT.log

# a port has one owner; without an identifying tool every answer below would be a guess
need_lsof() {
  command -v lsof > /dev/null 2>&1 \
    || { echo "lsof missing: cannot identify the instance on :$PORT (Debian/Ubuntu: apt install lsof)" >&2; exit 1; }
}

# instance identity = the listener on $PORT whose args name the proxy; pgrep cannot tell two instances apart
listener() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1; }
is_proxy() { ps -ww -o args= -p "$1" 2>/dev/null | grep -q 'gitlab-mcp-proxy\.mjs'; }
pid() {
  local p
  p="$(listener)"
  [ -n "$p" ] && is_proxy "$p" && printf '%s' "$p"
}

# the proxy imports its policy tier as a sibling; a stale install otherwise dies in node
need_policy() {
  case "$(printf '%s' "${GITLAB_MCP_POLICY:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
    off | 0 | no | false) return 0 ;;
  esac
  [ -r "$HOME/.local/bin/gitlab-mcp-policy.mjs" ] \
    || { echo "missing ~/.local/bin/gitlab-mcp-policy.mjs — re-run the install, or set GITLAB_MCP_POLICY=off" >&2; exit 1; }
}

case "${1:-}" in
  up)
    need_lsof
    need_policy
    holder="$(listener)"
    if [ -n "$holder" ]; then
      if is_proxy "$holder"; then echo "already running (pid $holder)"; exit 0; fi
      echo "port $PORT is held by $(ps -ww -o args= -p "$holder" 2>/dev/null | cut -c1-60) — not starting" >&2
      exit 1
    fi
    mkdir -p "$(dirname "$LOG")"
    nohup node ~/.local/bin/"$SELF" >>"$LOG" 2>&1 &
    # the listener appears later than the process: wait for the port, not the pid
    for _ in {1..25}; do [ -n "$(pid)" ] && break; sleep 0.2; done
    p=$(pid)
    [ -n "$p" ] && echo "up (pid $p), log $LOG" || { echo "start failed, see $LOG"; exit 1; }
    ;;
  down)
    need_lsof
    p=$(pid)
    if [ -z "$p" ]; then echo "not running"; exit 0; fi
    kill "$p"
    # wait for the socket, else the next `up` reports "already running" and starts nothing
    for _ in {1..10}; do [ -z "$(pid)" ] && break; sleep 0.2; done
    echo "stopped"
    ;;
  status)
    need_lsof
    p=$(pid)
    if [ -z "$p" ]; then echo "down"; exit 1; fi
    printf 'up (pid %s), port %s: %s\n' "$p" "$PORT" \
      "$(curl -s -o /dev/null -m 3 -w '%{http_code}' -X POST http://127.0.0.1:$PORT/mcp || echo unreachable)"
    ;;
  *) echo "usage: $0 up|down|status" >&2; exit 2 ;;
esac
