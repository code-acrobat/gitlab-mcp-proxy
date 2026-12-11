#!/usr/bin/env node
// GitLab MCP -> loopback bridge (fork of github-mcp-proxy).
// Token stays on the host (glab web-login config); the omac sandbox only
// ever sees http://127.0.0.1:3723/mcp and never the credential.
// ponytail: plain nohup start; promote to a systemd user unit if it must survive reboots.
import http from "node:http"
import https from "node:https"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const PORT = Number(process.env.PORT || 3723)
// Override for self-managed: GITLAB_MCP_URL=https://gitlab.example.com/api/v4/mcp
const TARGET = new URL(process.env.GITLAB_MCP_URL || "https://gitlab.com/api/v4/mcp")
const HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
])

const token = () =>
  execFileSync("glab", ["config", "get", "token", "-h", TARGET.hostname], { encoding: "utf8" }).trim()

// lookup base = the endpoint without a trailing "mcp" segment; a bare API url passes through
const apiBase = (target) => {
  const u = new URL(target)
  u.pathname = u.pathname.replace(/\/+$/, "").replace(/\/mcp$/, "")
  return `${u.origin}${u.pathname}`
}
const API = process.env.GITLAB_API || apiBase(TARGET)
const policyOff = (v) => /^(0|off|no|false)$/i.test(String(v ?? "").trim())
const POLICY_OFF = policyOff(process.env.GITLAB_MCP_POLICY)
let policy = null
if (!POLICY_OFF) {
  try {
    const { createPolicy } = await import("./gitlab-mcp-policy.mjs")
    policy = createPolicy({ token, api: API })
  } catch (e) {
    console.error(`policy: ${e.message} — set GITLAB_MCP_POLICY=off to run without the policy tier`)
    process.exit(1)
  }
}

// Call rules, read once at start (edit file, then down + up to apply).
// Missing file = no rules = forward everything (forward-compat with older
// installs). Entries must be {tool: string, if?: object, reason?: string};
// `schema` records what upstream the rules were written against so a rule
// from the wrong generation gets spotted instead of silently never matching.
let denyCalls = []
const denyTools = new Set()
try {
  const cfg = JSON.parse(readFileSync(join(import.meta.dirname, "gitlab-mcp-proxy.rules.json"), "utf8"))
  const all = cfg.deny_calls ?? []
  denyCalls = all.filter((d) => typeof d?.tool === "string" && (d.if == null || typeof d.if === "object"))
  if (denyCalls.length < all.length) console.error(`rules: dropped ${all.length - denyCalls.length} malformed deny_calls entries`)
  const toolList = cfg.deny_tools ?? []
  for (const t of toolList) {
    if (typeof t === "string") denyTools.add(t)
    else console.error("rules: dropped malformed deny_tools entry")
  }
  if (denyCalls.length || denyTools.size)
    console.log(
      `rules: ${denyTools.size} deny_tools, ${denyCalls.length} deny_calls active (schema ${cfg.schema ?? "unspecified"})`,
    )
} catch (e) {
  if (e.code !== "ENOENT") console.error(`rules unusable (${e.message}); forwarding all calls`)
}

// Project scope: a group or group/project path list; ids and project-less calls are refused, meta tools exempt.
const SCOPE_SET = process.env.GITLAB_MCP_SCOPE !== undefined
const SCOPE = (process.env.GITLAB_MCP_SCOPE || "")
  .split(",")
  .map((e) => e.trim().toLowerCase().replace(/^\/|\/$/g, ""))
  .filter(Boolean)
const SCOPE_OK = new Set(["get_mcp_server_version"])
const SCOPE_SEARCH = new Set(["list_projects"])
const dotless = (p) => !p.split("/").some((s) => s === "." || s === "..")
const inScope = (path, scope) => dotless(path) && scope.some((e) => path === e || path.startsWith(`${e}/`))
const scopeReason = (name, args, scope) => {
  if (SCOPE_SEARCH.has(name) && args?.search != null)
    return `scope: ${name} takes a free-text search that can name any project`
  const subjects = []
  for (const key of ["project_id", "group_id", "target_project_id"]) {
    const v = args?.[key]
    if (v == null) continue
    if (typeof v === "number" || /^\d+$/.test(String(v)))
      return `scope: ${name} names ${key} by id — under GITLAB_MCP_SCOPE pass the full path`
    subjects.push(String(v).replace(/^\/|\/$/g, "").toLowerCase())
  }
  if (typeof args?.url === "string") {
    const m = args.url.match(/^https?:\/\/[^/]+\/(.+?)\/-\//)
    if (!m) return `scope: ${name} carries a url that names no project`
    subjects.push(m[1].toLowerCase())
  }
  if (!subjects.length)
    return SCOPE_OK.has(name) ? null : `scope: ${name} names no project and is outside GITLAB_MCP_SCOPE`
  if (subjects.some((p) => !dotless(p))) return `scope: ${name} names a path with . or .. segments`
  const outside = subjects.find((p) => !inScope(p, scope))
  return outside ? `scope: ${name} targets ${outside}, outside GITLAB_MCP_SCOPE` : null
}

// ponytail: exact match on the listed arg pairs only; add a `missing:` check when a rule needs absence
const blockedReason = (body, scopeSet = SCOPE_SET, scope = SCOPE) => {
  if (body?.method !== "tools/call") return null
  const name = body?.params?.name
  if (denyTools.has(name)) return `denied ${name}`
  const args = body?.params?.arguments
  for (const r of denyCalls) {
    if (r.tool !== name) continue
    if (r.if && !Object.entries(r.if).every(([k, v]) => args?.[k] === v)) continue
    return r.reason || `denied ${r.tool}`
  }
  if (scopeSet) {
    const scopeHit = scopeReason(name, args, scope)
    if (scopeHit) return scopeHit
  }
  return null
}
async function policyReason(pol, body) {
  if (pol == null || body == null || typeof body !== "object") return null
  const calls = Array.isArray(body)
    ? body.filter((m) => m && m.method === "tools/call")
    : body.method === "tools/call"
      ? [body]
      : []
  for (const c of calls) {
    if (typeof c?.params?.name !== "string")
      return Array.isArray(body) ? "batch hides a tools/call (no tool name)" : "tools/call without a tool name"
    let reason = null
    try {
      reason = await pol.decide(c)
    } catch (e) {
      reason = `policy check failed: ${e.message}`
    }
    if (reason != null) return Array.isArray(body) ? `batch hides a tools/call (${reason})` : reason
  }
  return null
}

if (process.argv.includes("--selftest")) {
  const { createPolicy, policyConfig } = await import("./gitlab-mcp-policy.mjs")
  const eq = (why, want, got) => {
    if (Boolean(got) !== want) {
      console.error(`FAIL ${why}: got ${JSON.stringify(got)}, want ${want ? "blocked" : "allowed"}`)
      process.exit(1)
    }
  }
  const route = (map) => async (url) => {
    const hit = map[new URL(url).pathname.replace(/^\/api\/v4/, "")]
    if (hit === undefined) return { ok: false, status: 404, json: async () => ({}) }
    if (typeof hit === "number") return { ok: false, status: hit, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => hit }
  }
  const call = (name, args) => ({ method: "tools/call", params: { name, arguments: args } })
  const guard = (cfg, map) =>
    createPolicy({ config: cfg, token: () => "t", api: "https://gl.example.com/api/v4", fetchImpl: route(map) })
  const refused = async (p, c) => Boolean(await p.decide(c))
  const own = { writes: "own", comments: "own" }
  const foreign = {
    "/user": { username: "bob" },
    "/projects/g%2Fp/merge_requests/7": { author: { username: "alice" } },
  }
  const mine = {
    "/user": { username: "bob" },
    "/projects/g%2Fp/merge_requests/7": { author: { username: "bob" } },
  }
  eq("api base: a root install keeps /api/v4", true,
    apiBase(new URL("https://gitlab.example.com/api/v4/mcp")) === "https://gitlab.example.com/api/v4")
  eq("api base: a subpath install keeps its prefix", true,
    apiBase(new URL("https://host.example.com/gitlab/api/v4/mcp")) === "https://host.example.com/gitlab/api/v4")
  eq("api base: a trailing slash is harmless", true,
    apiBase(new URL("https://gitlab.example.com/api/v4/mcp/")) === "https://gitlab.example.com/api/v4")
  eq("api base: a bare API url is kept as given", true,
    apiBase(new URL("https://gitlab.example.com/api/v4")) === "https://gitlab.example.com/api/v4")
  eq("policy switch: off/0/no/false disable the tier", true, ["off", "0", "no", "false", "OFF"].every(policyOff))
  eq("policy switch: anything else leaves it on", false, policyOff("on") || policyOff(""))
  eq("policy: any leaves calls alone", false,
    await refused(guard({ writes: "any", comments: "any" }, {}),
      call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" })))
  eq("policy: own refuses a foreign merge request", true,
    await refused(guard(own, foreign), call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" })))
  eq("policy: own allows your own merge request", false,
    await refused(guard(own, mine), call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" })))
  const refusal = await guard(own, foreign).decide(
    call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" }),
  )
  eq("policy: the refusal names the author and the setting", true,
    Boolean(refusal?.includes("created by alice") && refusal?.includes("GITLAB_MCP_MR_WRITES=own")))
  eq("policy: a URL-addressed own merge request is allowed", false,
    await refused(guard(own, mine),
      call("save_merge_request_review", { url: "https://gl.example.com/g/p/-/merge_requests/7", method: "create_note", body: "x" })))
  eq("policy: creating a merge request is not guarded", false,
    await refused(guard(own, {}),
      call("save_merge_request", { project_id: "g/p", title: "x", source_branch: "a", target_branch: "main" })))
  eq("policy: a to-do-only update is allowed", false,
    await refused(guard(own, {}),
      call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, todo_action: "mark_done" })))
  eq("policy: own refuses a note on a foreign merge request", true,
    await refused(guard(own, foreign),
      call("save_merge_request_review", { project_id: "g/p", merge_request_iid: 7, method: "create_note", body: "x" })))
  eq("policy: own allows a note on your own merge request", false,
    await refused(guard(own, mine),
      call("save_merge_request_review", { project_id: "g/p", merge_request_iid: 7, method: "create_note", body: "x" })))
  eq("policy: mr-comments=none refuses notes", true,
    await refused(guard({ writes: "any", comments: "none" }, {}),
      call("save_merge_request_review", { project_id: "g/p", merge_request_iid: 7, method: "create_note", body: "x" })))
  eq("policy: mr-writes=none refuses updates", true,
    await refused(guard({ writes: "none", comments: "any" }, {}),
      call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" })))
  eq("policy: a URL-addressed merge request is resolved", true,
    await refused(guard(own, foreign),
      call("save_merge_request_review", { url: "https://gl.example.com/g/p/-/merge_requests/7#note_3", method: "update_note", body: "x" })))
  eq("policy: a failed lookup is a refusal", true,
    await refused(guard(own, { "/user": { username: "bob" }, "/projects/g%2Fp/merge_requests/7": 500 }),
      call("save_merge_request", { project_id: "g/p", merge_request_iid: 7, title: "x" })))
  eq("policy: a string iid names no merge request", true,
    await refused(guard(own, {}), call("save_merge_request", { project_id: "g/p", merge_request_iid: "7" })))
  eq("policy: a tools/call without a name is refused", true,
    Boolean(await policyReason(guard(own, {}), { method: "tools/call", params: {} })))
  eq("policy: arguments that are not an object are refused", true,
    await refused(guard(own, {}), { method: "tools/call", params: { name: "accept_merge_request", arguments: "project_id=g/p" } }))
  eq("policy: addressing a merge request two ways is refused", true,
    await refused(guard(own, foreign),
      call("accept_merge_request", {
        project_id: "g/p",
        merge_request_iid: 7,
        url: "https://gl.example.com/x/y/-/merge_requests/9",
      })))
  eq("policy: own refuses merging a foreign merge request", true,
    await refused(guard(own, foreign), call("accept_merge_request", { project_id: "g/p", merge_request_iid: 7 })))
  eq("policy: applying a suggestion cannot be placed, so it is refused", true,
    await refused(guard(own, {}), call("apply_suggestion", { id: 42 })))
  eq("policy: own refuses a save_note on a foreign merge request", true,
    await refused(guard(own, foreign),
      call("save_note", { url: "https://gl.example.com/g/p/-/merge_requests/7", body: "x" })))
  eq("policy: a work-item note is outside the merge request scope", false,
    await refused(guard(own, {}), call("save_note", { project_id: "g/p", work_item_iid: 3, body: "x" })))
  const deny = (name, args) => blockedReason(call(name, args), true, ["acme"])
  eq("scope: a project under a group entry passes", false, deny("get_merge_request", { project_id: "acme/lib" }))
  eq("scope: a sibling group is refused", true, deny("get_merge_request", { project_id: "other/lib" }))
  eq("scope: the prefix boundary holds", true, deny("get_merge_request", { project_id: "acme-evil/lib" }))
  eq("scope: a numeric project id is refused", true, deny("get_merge_request", { project_id: 42 }))
  eq("scope: an in-scope url passes", false,
    deny("get_merge_request", { url: "https://gl.example.com/acme/lib/-/merge_requests/7" }))
  eq("scope: an out-of-scope url is refused", true,
    deny("get_merge_request", { url: "https://gl.example.com/other/lib/-/merge_requests/7" }))
  eq("scope: the meta tool needs no project", false, deny("get_mcp_server_version", {}))
  eq("scope: a project-less tool is refused", true, deny("list_issues", {}))
  eq("scope: a free-text project search is refused", true, deny("list_projects", { search: "secret" }))
  eq("scope: the target project is checked too", true,
    deny("save_merge_request", { project_id: "acme/lib", target_project_id: "other/lib" }))
  const emptyScope = (name, args) => blockedReason(call(name, args), true, [])
  eq("scope: a numeric group id is refused", true, deny("list_projects", { group_id: 12 }))
  eq("scope: a url without a project segment is refused", true,
    deny("get_merge_request", { url: "https://gl.example.com/dashboard" }))
  eq("scope: a project listing inside the group passes", false, deny("list_projects", { group_id: "acme" }))
  eq("scope: non-object arguments name no project", true, deny("save_merge_request", "project_id=acme/lib"))
  eq("scope: an empty list is deny-all", true, emptyScope("get_merge_request", { project_id: "acme/lib" }))
  eq("scope: an empty list still allows the meta tool", false, emptyScope("get_mcp_server_version", {}))
  eq("scope: no scope means no check", false,
    blockedReason(call("get_merge_request", { project_id: "other/lib" }), false, []))
  eq("scope: a dot segment is refused", true, deny("get_project", { project_id: "acme/../evil/lib" }))
  eq("policy: a work-item note stays allowed under mr-comments=none", false,
    await refused(guard({ writes: "any", comments: "none" }, {}),
      call("save_note", { project_id: "g/p", work_item_iid: 3, body: "x" })))
  let typo = false
  try {
    policyConfig({ GITLAB_MCP_MR_WRITES: "nope" })
  } catch {
    typo = true
  }
  eq("policy: a knob typo is refused at startup", true, typo)
  const batchStub = { active: true, decide: async (c) => (c.params.name === "save_merge_request_review" ? "refused" : null) }
  eq("policy: a refused call inside a batch blocks the batch", true,
    Boolean(await policyReason(batchStub, [call("get_merge_request", {}), call("save_merge_request_review", {})])))
  eq("policy: an allowed single call passes", false, Boolean(await policyReason(batchStub, call("get_merge_request", {}))))
  eq("policy: a throwing decision refuses instead of passing", true,
    Boolean(await policyReason({ active: true, decide: async () => { throw new Error("boom") } }, call("get_merge_request", {}))))
  console.log("selftest ok")
  process.exit(0)
}

http.createServer((req, res) => {
  // Browsers are not clients here: block requests carrying fetch metadata.
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    res.writeHead(403, { "content-type": "text/plain" })
    res.end("browser requests are not allowed")
    return
  }
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("error", (e) => {
    if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" })
    res.end(`request failed: ${e.message}`)
  })
  req.on("end", async () => {
    const raw = Buffer.concat(chunks)
    // Buffer requests only so tools/call can be ruled on; forward raw bytes.
    // Every tools/call must face policy on its own - a denied call must not
    // ride in past the rules hidden inside a batch or behind a bad body.
    let reason = null
    let id = null
    let body = null
    if (raw.length) {
      try {
        body = JSON.parse(raw.toString("utf8"))
      } catch {
        // Non-empty body that is not one JSON value: not a valid MCP request,
        // and unscannable = unverifiable. Refuse instead of forwarding blind.
        reason = "unparseable body"
      }
    }
    if (body && typeof body === "object") {
      if (Array.isArray(body)) {
        const calls = body.filter((m) => m && m.method === "tools/call")
        for (const c of calls) {
          const r = blockedReason(c)
          if (r) {
            reason = `batch hides a tools/call (${r})`
            break
          }
        }
      } else {
        reason = blockedReason(body)
        id = body?.id ?? null
      }
    }
    if (!reason) reason = await policyReason(policy, body)
    if (reason) {
      console.log(`${new Date().toISOString()} blocked tools/call: ${reason}`)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: `blocked by gitlab-mcp-proxy policy: ${reason}` },
        }),
      )
      return
    }
    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase()
      if (key === "host" || key === "authorization" || key === "private-token" || HOP.has(key)) continue
      headers[k] = v
    }
    try {
      // GitLab's MCP endpoint takes Authorization: Bearer only (PRIVATE-TOKEN -> 401).
      headers.authorization = `Bearer ${token()}`
    } catch (e) {
      res.writeHead(502, { "content-type": "text/plain" })
      res.end(`token lookup failed: ${e.message}`)
      return
    }
    headers["user-agent"] = "gitlab-mcp-proxy"

    let up
    try {
      up = https.request(
        {
          hostname: TARGET.hostname,
          port: 443,
          path: TARGET.pathname + TARGET.search,
          method: req.method,
          headers,
        },
        (ures) => {
          const rh = {}
          for (const [k, v] of Object.entries(ures.headers)) {
            if (!HOP.has(k.toLowerCase())) rh[k] = v
          }
          res.writeHead(ures.statusCode ?? 502, rh)
          ures.pipe(res) // streams SSE; never buffer
        },
      )
      up.end(raw)
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" })
      res.end(`upstream request failed: ${e.message}`)
      return
    }
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
      res.end(String(e))
    })
  })
}).listen(PORT, "127.0.0.1", () => {
  console.log(
    `gitlab mcp proxy on 127.0.0.1:${PORT} -> ${TARGET.href}${SCOPE_SET ? ` (scope: ${SCOPE.join(",") || "deny-all"})` : ""}${POLICY_OFF ? " (guards: off)" : policy?.active ? ` (guards: ${policy.label})` : ""}`,
  )
})
