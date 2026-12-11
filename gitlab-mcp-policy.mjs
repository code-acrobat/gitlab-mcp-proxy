// Policy tier: merge-request ownership and comment scope; fails closed.
const SCOPES = new Set(["own", "any", "none"])
const MR_WRITE_TOOLS = new Set(["save_merge_request"])
const MR_COMMENT_TOOLS = new Set(["save_merge_request_review"])
const GUARDED = new Set([...MR_WRITE_TOOLS, ...MR_COMMENT_TOOLS])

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
  // A merge request is named by project_id + merge_request_iid, or by a web URL (a note anchor is fine).
  const target = (args) => {
    if (Number.isInteger(args.merge_request_iid) && args.project_id != null)
      return { project: String(args.project_id), iid: args.merge_request_iid }
    if (typeof args.url !== "string") return null
    const m = args.url.match(/^(https?:\/\/[^/]+)\/(.+?)\/-\/merge_requests\/(\d+)/)
    if (!m) return null
    return { project: m[2].replace(/^\/|\/$/g, ""), iid: Number(m[3]) }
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
    if (!active || !GUARDED.has(name)) return null
    const args = call?.params?.arguments ?? {}
    const comments = MR_COMMENT_TOOLS.has(name)
    const setting = comments ? "GITLAB_MCP_MR_COMMENTS" : "GITLAB_MCP_MR_WRITES"
    const scope = config[comments ? "comments" : "writes"]
    if (scope === "none") return `${setting}=none refuses ${name}`
    if (scope === "any") return null
    if (MR_WRITE_TOOLS.has(name) && args.merge_request_iid == null && args.url == null) return null
    if (MR_WRITE_TOOLS.has(name) && ownTodosOnly(args)) return null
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
