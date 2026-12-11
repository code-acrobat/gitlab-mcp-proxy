#!/bin/bash
# up | down | status for the GitLab MCP loopback proxy (gitlab-mcp-proxy.mjs)
set -u
SELF=gitlab-mcp-proxy.mjs
PORT=${PORT:-3723}
LOG=${XDG_STATE_HOME:-$HOME/.local/state}/gitlab-mcp-proxy/gitlab-mcp-proxy.log

# install-level env (PORT, GITLAB_MCP_URL, GITLAB_API, the policy knobs); set -a so plain assignments reach `nohup node`
if [ -r "$HOME/.config/gitlab-mcp-proxy/env" ]; then
  set -a; . "$HOME/.config/gitlab-mcp-proxy/env"; set +a
fi

# match the proxy process only: argv[0] ends in `node` (mise shim execs the
# real binary path), argv[1] is exactly this script; a shell running
# `node --check gitlab-mcp-proxy.mjs` or an editor mentioning the file never matches
pid() { pgrep -f "^(.*/)?node [^ ]*/gitlab-mcp-proxy\.mjs$"; }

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
    kill $(pid); echo "stopped"
    ;;
  status)
    if [ -z "$(pid)" ]; then echo "down"; exit 1; fi
    printf 'up (pid %s), port %s: %s\n' "$(pid)" "$PORT" \
      "$(curl -s -o /dev/null -m 3 -w '%{http_code}' -X POST http://127.0.0.1:$PORT/mcp || echo unreachable)"
    ;;
  *) echo "usage: $0 up|down|status" >&2; exit 2 ;;
esac
