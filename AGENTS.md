# AGENTS.md — gitlab-mcp-proxy

Loopback policy proxy in front of the GitLab MCP endpoint. A fork of
`github-mcp-proxy`; same request-handling discipline, GitLab-specific
token and target. Read the github-mcp-proxy AGENTS.md for the shared
rationale; this file records only what differs.

## Repo map

- `gitlab-mcp-proxy.mjs` — the proxy (node >= 20.11 for `import.meta.dirname`, zero deps); static filter + request path.
- `gitlab-mcp-policy.mjs` — the policy tier: merge-request ownership, comment scope, fail-closed lookups.
- `gitlab-mcp-proxy.sh` — `up` / `down` / `status` (port-scoped `pid()`; one instance per port).
- `gitlab-mcp-proxy.rules.json` — deny_tools / deny_calls (currently empty;
  the GitLab endpoint is 403-gated until MCP is enabled for a group, so no
  tools have been captured yet).
- `tests/smoke.sh` — offline request-side policy smoke test (no network).

## Invariants (do not regress)

- **Request flow:** buffer body -> browser guard (`Origin` or
  `Sec-Fetch-Site` -> 403) -> JSON parse -> static filter -> policy check
  (`gitlab-mcp-policy.mjs`, may call `/api/v4`) -> inject
  `Authorization: Bearer $(glab config get token -h <host>)` -> forward raw.
  The policy tier may only add refusals, never remove one, and a failed lookup
  refuses.
  SSE responses stream unbuffered. Blocked calls get a local `200`
  JSON-RPC error (`-32000`) and never reach upstream.
- **Batches and unparseable bodies fail closed** (same as the siblings);
  the empty-body `GET` (SSE) still forwards.
- **Token is Bearer-only.** GitLab's MCP endpoint rejects `PRIVATE-TOKEN`
  with a 401; the proxy strips any inbound `PRIVATE-TOKEN` and injects
  `Authorization: Bearer`. Token comes from `glab` on the host, never the
  sandbox.
- **`PORT` and `GITLAB_MCP_URL` are env-overridable**, and the wrapper sources
  `$GITLAB_MCP_CONFIG_DIR/env` (default `$HOME/.config/gitlab-mcp-proxy/env`)
  on every invocation — that is what makes `down`/`status` hit the right
  instance (defaults: `PORT` 3723;
  `GITLAB_MCP_URL` default `https://gitlab.com/api/v4/mcp`). Override the
  URL for self-managed GitLab.
- **Rules load once at startup** (edit file, then `down` + `up`). Missing
  rules file = forward everything; malformed entries dropped and logged.
- **The project scope fails closed.** `GITLAB_MCP_SCOPE` (present, even empty)
  makes every `tools/call` name an in-scope project; a numeric id cannot be
  matched and is refused, project-less calls are refused except
  `get_mcp_server_version`, and `list_projects` loses its free-text
  `search`. It is a pure function of the call, so it lives in the filter,
  not the policy tier.
- **The policy tier has a kill switch.** `GITLAB_MCP_POLICY=off` skips the
  module (not even imported) — the documented incident lever; the static filter
  still applies.
- **`pid()` identifies an instance by the port it serves** (`lsof` on
  `:$PORT`, then the cmdline check) — a pgrep pattern cannot tell two
  instances apart, and one `down` would stop the other.

## Filling rules (blocked on the feature gate)

The GitLab.com MCP endpoint currently answers
`403 Forbidden - MCP server not enabled for any of your groups`. Until MCP
is enabled for a group and `tools/list` answers:

- Leave `gitlab-mcp-proxy.rules.json` empty (forward-all). Do not invent
  tool names — a deny rule that names a nonexistent tool silently never
  matches. The policy tier's names come from GitLab's MCP server docs, not a
  live probe; re-check them against `tools/list` before relying on them.
- When the gate lifts: run the proxy live, `initialize` + `tools/list`
  through it, normalize the tool list, write the first deny rules against
  what is actually exposed, and record the endpoint version in the rules
  `schema` field. Mirror the github skill + `validate.sh` flow then.

## Verify

```
node --check gitlab-mcp-proxy.mjs
node --check gitlab-mcp-policy.mjs
bash -n gitlab-mcp-proxy.sh
sh -n tests/smoke.sh
node gitlab-mcp-proxy.mjs --selftest   # also the smoke test's first step
sh tests/smoke.sh
```

CI runs the syntax checks and the smoke suite on every push to `main` and on
pull requests.
