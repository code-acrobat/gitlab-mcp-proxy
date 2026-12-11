# gitlab-mcp-proxy

A small loopback bridge (one node file, no dependencies) that gives an
opencode session the GitLab MCP server without any credential in config,
environment, or sandbox. Fork of
[`github-mcp-proxy`](https://github.com/code-acrobat/github-mcp-proxy).

```
opencode / omac sandbox
        |  http://127.0.0.1:3723/mcp        (all it can reach)
        v
gitlab-mcp-proxy.mjs  (runs on the HOST)
        |  adds "Authorization: Bearer $(glab config get token)" per request
        v
https://gitlab.com/api/v4/mcp
```

The token comes from `glab` on the host (web login or otherwise), is read at
request time, and is never written to disk or passed into the sandbox.

## Files

| file | what it is |
|------|------------|
| `gitlab-mcp-proxy.mjs` | the proxy: node, no dependencies, listens on `127.0.0.1:3723/mcp` (override with `PORT`); the static filter |
| `gitlab-mcp-policy.mjs` | the policy tier: merge-request ownership and comment scope (see "Guards") |
| `gitlab-mcp-proxy.sh`  | control script: `up`, `down`, `status` |
| `gitlab-mcp-proxy.rules.json` | call-filtering rules (ships empty); read once at startup |
| `AGENTS.md` | invariants + how to fill rules once the endpoint answers |
| `tests/smoke.sh` | offline request-side policy smoke test |

## Install

Prerequisites: `node` >= 20.11, `lsof` (the control script identifies an instance by the
port it serves; macOS ships it, on Debian/Ubuntu it is `apt install lsof`), and
`glab` logged in (`glab auth status` must succeed on the host).

```sh
cp gitlab-mcp-proxy.mjs gitlab-mcp-policy.mjs gitlab-mcp-proxy.sh gitlab-mcp-proxy.rules.json ~/.local/bin/
chmod +x ~/.local/bin/gitlab-mcp-proxy.mjs ~/.local/bin/gitlab-mcp-proxy.sh

gitlab-mcp-proxy.sh up        # starts it in the background (nohup)
gitlab-mcp-proxy.sh status    # prints pid + probes the port (exit 1 = down)
gitlab-mcp-proxy.sh down
```

Install-level settings (`PORT`, `GITLAB_MCP_URL`, `GITLAB_API`, the policy
knobs) live in `~/.config/gitlab-mcp-proxy/env` (or `$GITLAB_MCP_CONFIG_DIR/env`),
read on every `up`/`down`/`status`; the file overrides the built-in defaults
*and* an exported `PORT`, so the file is the one place to set it.

Log: `~/.local/state/gitlab-mcp-proxy/gitlab-mcp-proxy-<port>.log` (startup lines and
blocked calls; one file per instance). Started by
hand on purpose: no systemd unit, it dies on reboot or logout, so run `up`
again after one.

Self-managed GitLab: put `GITLAB_MCP_URL=https://gitlab.example.com/api/v4/mcp`
into that env file (an exported value only wins while the file does not set the
key), then `down && up`; the `glab` token is looked up for that host too, so log
in once per host.

Quick check:

```sh
curl -s -X POST http://127.0.0.1:3723/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
# 200 with a JSON-RPC result          = everything works
# 403 "MCP server not enabled ..."    = proxy + token work, GitLab-side gate (see below)
# 401                                 = token rejected
# 502 "token lookup failed: ..."      = glab is not logged in on the host
```

## GitLab-side gate

The endpoint authenticates the token first, then checks a feature gate: if it
answers `403 "MCP server not enabled for any of your groups"`, the proxy is
fine and GitLab is not. Per the
[GitLab MCP docs](https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/),
your top-level group (or instance) needs GitLab Duo set to always on /
on by default, beta and experimental features allowed, and MCP server access
explicitly granted.

Note: the endpoint takes `Authorization: Bearer` only; the `PRIVATE-TOKEN`
header gets 401. The token is whatever `glab` holds, web-login OAuth or PAT
alike (`glab config get token -h <host>`, where `-h` is the hostname flag in
glab 1.36).

## Configure opencode.json

Disabled by default — enable it where you actually work on GitLab:

```json
"mcp": {
  "gitlab": {
    "type": "remote",
    "url": "http://127.0.0.1:3723/mcp",
    "enabled": false
  }
}
```

This is the entry in the standard user config `~/.config/opencode/opencode.json`.
No headers, no token, no OAuth: the URL is the whole entry. Flip `enabled` to
`true` when the proxy is up (per project if you prefer, see the
github-mcp-proxy README for that discussion).

## Making it reachable in omac (port forwarding)

The sandbox is network-filtered. The grant the loopback port needs is in the
machine policy `~/.config/omac/sandbox-profiles/default.json`:

```json
"network": {
  "open_port": [3723],
  "mode": "filtered"
}
```

`open_port` is the omac equivalent of a forwarded port: the sandboxed process
may connect to `127.0.0.1:3723` and nothing else on that port's terms.

## Why the session cannot use `glab` directly

1. **No credential in the sandbox.** `glab` keeps its token in
   `~/.config/glab-cli/config.yml`, which is not granted to the sandbox, and
   no `GITLAB_TOKEN`/`GLAB_TOKEN` is in `environment.allow_vars`.
2. **No network to GitLab.** `network.mode: filtered`; `gitlab.com` is not in
   `allow_domain`, so direct API calls are denied.
3. **No OAuth workaround.** An interactive `mcp auth` flow cannot complete in
   the sandbox (the callback server may not bind an OS-assigned port).

So the session reaches `127.0.0.1:3723` only, and the token is injected on
the host side, per request, where `glab` lives.

## Security notes

Same model as github-mcp-proxy, port 3723:

- Token read from host `glab` per request: never on disk, never in config,
  environment, or the sandbox.
- **The port is open to everything on this machine.** No authentication on
  `127.0.0.1:3723`: any process running as you can act with your GitLab
  identity. Requests carrying a browser `Origin` or `Sec-Fetch-Site` header
  are rejected with 403; that is header sniffing, not real authentication.
- Single-user machine assumption; do not run on shared hosts.
- The proxy runs with your privileges and calls `glab` from `PATH`. Only start
  it from a shell you trust.
- No rate or size limits; failure replies can contain `glab` error text.
- Kill switch: `gitlab-mcp-proxy.sh down` fails every GitLab tool closed
  (connection refused) for all sessions at once; a nested omac session cannot
  undo it (no token material inside the sandbox), anything outside a sandbox
  can.

In short: every MCP client you point at this port holds your GitLab identity
while it is connected. Keep that set small, keep the window short.

### A second instance

Two hosts side by side (gitlab.com and a self-managed one) means two instances,
each with its own config dir, port and log. Every action reads the config dir, so
export it for `down` and `status` too:

```sh
mkdir -p ~/.config/gitlab-mcp-proxy-self
printf 'PORT=3724\nGITLAB_MCP_URL=https://gitlab.example.com/api/v4/mcp\n' > ~/.config/gitlab-mcp-proxy-self/env
export GITLAB_MCP_CONFIG_DIR=~/.config/gitlab-mcp-proxy-self
gitlab-mcp-proxy.sh up && gitlab-mcp-proxy.sh status
```

Point the second entry at that port as well (`"url": "http://127.0.0.1:3724/mcp"`,
and `open_port` gains 3724). The rules file and the policy module are installed
next to the proxy and shared by both instances — only the env (port, endpoint,
policy knobs) is per instance. Log in once per host
(`glab auth login --hostname <host>`), since the token follows the endpoint.

## Call filtering

The proxy can rule on `tools/call` requests before they reach GitLab.
Rules live in `gitlab-mcp-proxy.rules.json`, next to the installed script,
and are read once at startup — edit the file, then
`gitlab-mcp-proxy.sh down && gitlab-mcp-proxy.sh up` to apply.

```json
{
  "schema": "gitlab.com/api/v4/mcp",
  "deny_tools": ["merge_merge_request"],
  "deny_calls": [
    { "tool": "some_tool", "if": { "action": "approve" }, "reason": "approvals are human-only" }
  ]
}
```

- `deny_tools` — tool blocked outright, checked first.
- `deny_calls` — exact tool name plus subset match on `if`: every listed
  pair must equal the call's arguments (extra arguments do not stop a
  match). First match wins; `reason` lands in the error and the log line.
- A blocked call gets a local JSON-RPC error
  (`blocked by gitlab-mcp-proxy policy: ...`), one log line, and never
  reaches GitLab — the blocked path skips the token lookup.

**Rules fail open.** A missing file forwards everything, malformed
entries are dropped and logged at startup, and a renamed upstream tool
silently disarms its rule. Validate a rule against the live `tools/list`
schema before trusting it (the same initialize-handshake probe as in the
github-mcp-proxy rules skill), and record what you validated against in
`schema`.

**The shipped file is empty on purpose.** The GitLab-side gate (above)
currently answers `403 ... not enabled`, so the live tool names could not
be verified from this setup, and shipping unverified names would produce
rules that never match. Fill the file once `tools/list` answers.

Scope: MCP path only — shell `glab` calls bypass the proxy entirely.
Request bodies fail closed: a JSON-RPC batch containing any `tools/call`
is checked call by call (one denied call blocks the whole batch), and a
non-empty body that does not parse as JSON is refused.

### Guards: merge-request ownership

Deny rules are a pure function of the call. "Is this merge request mine?"
cannot be answered that way, so it lives in a second tier that may only add
refusals, never remove one, and fails closed:

```sh
GITLAB_MCP_MR_WRITES=own    # create merge requests, change only your own
GITLAB_MCP_MR_COMMENTS=own  # comment only on merge requests you authored
```

Each takes `own`, `any` (the default) or `none`, is read at `up`, and a client
cannot lift it.

Under `own` the guard reads the merge request and compares its author with the
authenticated `glab` user. Writes: `save_merge_request` (a call without
`merge_request_iid` creates and is not guarded; a `todo_action`-only update
touches your own to-dos, so it passes), `accept_merge_request`, and
`apply_suggestion` - the last one names only a suggestion id, so it cannot be
placed and is refused under `own`; `create_commit` and `create_branch` reach the
same branch and stay a `deny_tools` job. Comments: `save_merge_request_review`
(notes, replies, diff notes, resolves, reviews, approvals), `save_note` - it also writes work-item notes, and only a call that names a
merge request is in scope.

A merge request can be named by `project_id` plus `merge_request_iid`, or by its
web `url`; both resolve to the same check, and a call that gives both is
refused rather than guessed. A `url` is not host-checked and its project path is
read from the first segment after the host, so on a self-managed install under a
subpath pass `project_id` instead.

A lookup failure refuses the call and says why. `GITLAB_MCP_POLICY=off` skips
the tier entirely, module included - the lever when a guard misbehaves and there
is no time to fix it. The authenticated identity is cached for the process, so
logging `glab` in as another user needs `down && up`.

The tool names come from GitLab's MCP server documentation
(<https://docs.gitlab.com/user/model_context_protocol/mcp_server_tools_merge_requests/>).
This endpoint is still behind the GitLab-side gate on gitlab.com, so no live
`tools/list` has confirmed them yet: once it answers, compare the inventory and
add any merge-request write tool missing here - a guard for a renamed tool
silently does nothing.


### Project scope

`GITLAB_MCP_SCOPE` bounds what a tool call can reach: a comma list of `group` or
`group/project` paths, read at `up`. Present - even empty - every `tools/call`
must name a project inside the list (other MCP methods are not inspected, and
inside a `url` only the project path counts, not its host):

- `project_id`, `group_id` and `target_project_id` are matched as paths; a
  numeric id is refused because it cannot be matched, so pass the full path
- a `url` counts as a subject; its project path is extracted and checked, and
  a url without a `/-/` project segment is refused
- a path with `.` or `..` segments is refused - the prefix test must not be
  satisfiable by a path that normalises elsewhere
- calls that name no project are refused, except `get_mcp_server_version`
- `list_projects` is refused when it carries a free-text `search`, which can
  name any project
- a bare `group` covers its subtree, prefix-boundary matched: `acme` covers
  `acme/lib` but not `acme-evil/lib`
- an empty value is deny-all, so a truncated config refuses instead of
  unscoping

Without the key nothing is checked. A client cannot lift it.


## Production safeguards

A hobby setup is one personal token and one human at the keyboard. For
production projects, keep a human approving each next step instead of
building hard tool denials:

- **Ask is already the default.** opencode asks before a tool runs when no
  permission rule matches, so no `permissions` block is needed: every
  create, merge, or push call waits for you. Prefer staying on `ask` over
  `deny` rules as long as a human approves the next step; add a deny only
  for something nobody should ever run.
- **Keep merge rights on the forge, not in the client.** On GitLab:
  protected branch `main` with "Allowed to merge" set to maintainers while
  the token behind the proxy stays a project access token with the
  Developer role, merge request approvals with "prevent approval by
  author", and merge checks requiring a successful pipeline. These hold
  even when an `ask` is clicked through without much thought.
- **Skip draft-only rules; keep CI in the loop.** Draft MRs often sit
  outside the pipeline checks that should pass before a human reviewer is
  bothered. Open a real MR, let CI go green, and state "human review
  required" in the description instead.
- **Token scope is the ceiling.** The OAuth token behind `glab` carries
  your full role on every project you can access. For production use a
  project access token with the Developer role scoped to the project;
  everything above narrows who may merge, not what the token can do
  elsewhere.
- **Ask before variable lookups.** CI/CD variable values come back in
  plaintext from `GET /projects/:id/variables` and `glab variable get` to
  anyone with Maintainer access and an `api` token. Masked, hidden, and
  protected only change job logs, the settings UI, and pipeline injection,
  not API readback. Unless you are sure every project keeps real secrets
  out of plain CI variables (with masked and hidden as the baseline for
  the rest), pin `{ "action": "shell", "resource": "glab variable *",
  "effect": "ask" }` and the same for `glab api *variables*` so a later
  broad `shell` allow rule cannot wave them through.
- **Ask before triggering pipelines.** A `when: manual` job is the human
  decision point; the agent must not press play itself. GitLab MCP exposes
  no pipeline tools today, but the shell does: pin
  `{ "action": "shell", "resource": "glab ci run *", "effect": "ask" }`,
  the same for `glab pipeline run *`, and `glab api *pipeline*` for play,
  retry, and cancel calls.

This is a baseline, not a final, thought-through process. It reflects one
setup and one set of assumptions; every enterprise has its own rules, and
each tool and permission your organization grants needs a thorough
inspection of its own before you rely on advice like this.

## Scope and maturity

Deliberately minimal, same as its sibling: no version pinning (whatever
`node` and `glab` are on your `PATH`), no update checks or releases (`git
pull` is the upgrade path), no release pipeline, no auto-restart, no npm package.

This is a concept study: `glab` already covers the GitLab API surface for
day-to-day work, and bespoke scripts wrapping that same API go further
still. The proxy exists only to give MCP clients a loopback endpoint with
host-side token injection inside sandboxes.

## Related projects

- [kubernetes-mcp-proxy](https://github.com/code-acrobat/kubernetes-mcp-proxy):
  the same loopback-policy idea for the Kubernetes MCP server, with a
  harder guarantee set (namespace scoping, response filtering, startup
  schema lock) and a thorough published adversarial test (its
  `ADVERSARIAL-TESTS.md`). This proxy and its GitHub sibling were set up
  on the same principles; an equivalent adversarial pass for both is
  planned.

## License

[MIT](./LICENSE) — free to use, copy, modify, merge, publish, distribute;
without warranty.
