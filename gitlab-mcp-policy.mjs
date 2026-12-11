// Policy tier: merge-request ownership and comment scope; fails closed.
const SCOPES = new Set(["own", "any", "none"])
const GUARDED = {
  save_merge_request: "writes",
  accept_merge_request: "writes",
  apply_suggestion: "writes",
  save_merge_request_review: "comments",
  save_note: "comments",
  create_merge_request_note: "comments",
}
// save_note also writes work-item notes; only a call that names a merge request is in scope.
const MR_OPTIONAL = new Set(["save_note", "create_merge_request_note"])
const MR_URL = /^(https?:\/\/[^/]+)\/(.+?)\/-\/merge_requests\/(\d+)/
const mentionsMr = (args) => args.merge_request_iid != null || (typeof args.url === "string" && /\/-\/merge_requests\//.test(args.url))

export function policyConfig(env = process.env) {
  const scope = (name) => {
    const raw = String(env[name] ?? "").trim().toLowerCase()
    if (!raw) return "any"
    if (!SCOPES.has(raw)) throw new Error(`${name}=${raw} — use own, any or none`)
    return raw
  }
  return { writes: scope("GITLAB_MCP_MR_WRITES"), comments: scope("GITLAB_MCP_MR_COMMENTS") }
}

export function createPolicy({
  config = policyConfig(),
  token,
  fetchImpl = fetch,
  api = process.env.GITLAB_API || "https://gitlab.com/api/v4",
} = {}) {
  const active = config.writes !== "any" || config.comments !== "any"
  let identity = null

  const get = async (path) => {
    const r = await fetchImpl(`${api}${path}`, {
      headers: { authorization: `Bearer ${token()}`, accept: "application/json", "user-agent": "gitlab-mcp-proxy" },
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) throw new Error(`${path} lookup failed (HTTP ${r.status})`)
    return r.json()
  }
  const login = async () => {
    identity ??= get("/user")
      .then((j) => {
        if (!j?.username) throw new Error("identity lookup returned no username")
        return String(j.username).toLowerCase()
      })
      .catch((e) => {
        identity = null
        throw e
      })
    return identity
  }
  // A merge request is named by project + iid or by a web URL; both forms at once is ambiguous and refused.
  const target = (args) => {
    if (typeof args.url === "string") {
      if (args.merge_request_iid != null) return null
      const m = args.url.match(MR_URL)
      if (!m) return null
      return { project: m[2].replace(/^\/|\/$/g, ""), iid: Number(m[3]) }
    }
    if (Number.isInteger(args.merge_request_iid) && args.project_id != null)
      return { project: String(args.project_id), iid: args.merge_request_iid }
    return null
  }
  const author = async (project, iid) => {
    const j = await get(`/projects/${encodeURIComponent(project)}/merge_requests/${iid}`)
    const name = String(j?.author?.username ?? "").toLowerCase()
    if (!name) throw new Error("merge request lookup returned no author")
    return name
  }
  // A to-do update touches only the caller's own to-dos; GitLab documents it as needing read access alone
  const ownTodosOnly = (args) =>
    args.todo_action != null && Object.keys(args).every((k) => ["project_id", "merge_request_iid", "todo_action"].includes(k))

  async function decide(call) {
    const name = call?.params?.name
    const kind = GUARDED[name]
    if (!active || !kind) return null
    const setting = kind === "comments" ? "GITLAB_MCP_MR_COMMENTS" : "GITLAB_MCP_MR_WRITES"
    const args = call?.params?.arguments
    if (args === null || typeof args !== "object" || Array.isArray(args))
      return `${name} carries no argument object (${setting} is not any)`

    const scope = config[kind]
    if (scope === "none") return `${setting}=none refuses ${name}`
    if (scope === "any") return null
    if (name === "save_merge_request" && args.merge_request_iid == null && args.url == null) return null
    if (name === "save_merge_request" && ownTodosOnly(args)) return null
    if (MR_OPTIONAL.has(name) && !mentionsMr(args)) return null
    const mr = target(args)
    if (!mr) return `${name} names no merge request while ${setting}=own`
    try {
      const [me, owner] = await Promise.all([login(), author(mr.project, mr.iid)])
      if (owner !== me) return `${mr.project}!${mr.iid} was created by ${owner}, not by ${me} (${setting}=own)`
      return null
    } catch (e) {
      return `${name} on ${mr.project}!${mr.iid}: ${e.message}`
    }
  }

  return { active, label: `mr-writes=${config.writes},mr-comments=${config.comments}`, decide }
}
