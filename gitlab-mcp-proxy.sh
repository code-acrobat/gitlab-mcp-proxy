#!/bin/bash
# up | down | status for the GitLab MCP loopback proxy (gitlab-mcp-proxy.mjs)
set -u
SELF=gitlab-mcp-proxy.mjs
PORT=${PORT:-3723}

# install-level env (PORT, GITLAB_MCP_URL, GITLAB_API, the policy knobs); set -a so plain assignments reach `nohup node`
if [ -r "$HOME/.config/gitlab-mcp-proxy/env" ]; then
  set -a; . "$HOME/.config/gitlab-mcp-proxy/env"; set +a
fi

# per port, after the env: an instance on another PORT gets its own log
LOG=${XDG_STATE_HOME:-$HOME/.local/state}/gitlab-mcp-proxy/gitlab-mcp-proxy-$PORT.log

# instance identity = the listener on $PORT whose cmdline is the proxy; a pgrep
# pattern cannot tell two instances apart, and one `down` would kill the other
pid() {
  local p
  command -v lsof > /dev/null 2>&1 || { echo "lsof missing: cannot identify the instance on :$PORT (Alpine: apk add lsof)" >&2; return 0; }
  p="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
  [ -n "${p:-}" ] || return 0
  ps -o command= -p "$p" 2>/dev/null | grep -q 'gitlab-mcp-proxy\.mjs' || return 0
  printf '%s' "$p"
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
    need_policy
    if [ -n "$(pid)" ]; then echo "already running (pid $(pid))"; exit 0; fi
    mkdir -p "$(dirname "$LOG")"
    nohup node ~/.local/bin/"$SELF" >>"$LOG" 2>&1 &
    sleep 0.3
    [ -n "$(pid)" ] && echo "up (pid $(pid)), log $LOG" || { echo "start failed, see $LOG"; exit 1; }
    ;;
  down)
    if [ -z "$(pid)" ]; then echo "not running"; exit 0; fi
    kill "$(pid)"; echo "stopped"
    ;;
  status)
    if [ -z "$(pid)" ]; then echo "down"; exit 1; fi
    printf 'up (pid %s), port %s: %s\n' "$(pid)" "$PORT" \
      "$(curl -s -o /dev/null -m 3 -w '%{http_code}' -X POST http://127.0.0.1:$PORT/mcp || echo unreachable)"
    ;;
  *) echo "usage: $0 up|down|status" >&2; exit 2 ;;
esac
