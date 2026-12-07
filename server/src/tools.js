import { z } from "zod";
import { buildDeployBody, cleanDb, dbEnvNames, DB_KINDS, NAME_RE, recallRepo, rememberRepo, ShadwError, TERMINAL_BUILD_STATES } from "./client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ok = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (e) => ({
  isError: true,
  content: [
    {
      type: "text",
      text:
        e instanceof ShadwError && (e.status === 401 || e.status === 403)
          ? `${e.message}\nCheck SHADW_API_KEY (dashboard → Settings → API Keys) and its role; SHADW_TEAM scopes a multi-team key.`
          : e.message,
    },
  ],
});

const enc = encodeURIComponent;
const asList = (v) => (Array.isArray(v) ? v : (v?.events ?? v?.items ?? v?.data ?? v?.deployments ?? []));

/** Keep the tail of a build's log so a tool result stays small. */
export function summarizeBuild(b, tail = 40) {
  const lines = Array.isArray(b?.lines) ? b.lines.map((l) => (typeof l === "string" ? l : (l?.line ?? ""))) : [];
  const { lines: _drop, ...rest } = b ?? {};
  return { ...rest, log_lines: lines.length, log_tail: lines.slice(-tail) };
}

/** Poll GET /v1/builds/:id until ready | error | cancelled, or until timeoutMs. */
export async function waitForBuild(client, id, { timeoutMs = 600000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const b = await client.get(`/v1/builds/${enc(id)}`);
    if (TERMINAL_BUILD_STATES.has(b?.state) || Date.now() >= deadline) {
      return { build: b, timed_out: !TERMINAL_BUILD_STATES.has(b?.state) };
    }
    await sleep(intervalMs);
  }
}

/** Probe a URL: status code and latency, never throws. */
export async function probe(url, fetchImpl = globalThis.fetch, timeoutMs = 10000) {
  const started = Date.now();
  try {
    const r = await fetchImpl(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    return { url, status: r.status, ok: r.status < 500, latency_ms: Date.now() - started };
  } catch (e) {
    return { url, status: 0, ok: false, latency_ms: Date.now() - started, error: e.message };
  }
}

const get = (o, path) => path.split(".").reduce((v, k) => (v == null ? undefined : v[k]), o);

/**
 * One verdict for a project: its last build, its production URL answering, and its 5xx rate
 * over the last hour. `down` if the live URL fails or nothing is deployed; `degraded` if the
 * last build failed or 5xx responses were logged; else `healthy`.
 */
export async function projectHealth(client, project, { fetchImpl = globalThis.fetch, range = "1h" } = {}) {
  const reasons = [];
  const projects = asList(await client.get("/v1/gitops/projects"));
  const row = projects.find((p) => p?.project === project);
  if (!row) throw new ShadwError(`project "${project}" not found for this key's team`, 404, null);

  let production = row.production ?? null;
  let lastBuild = get(row, "settings.last_build") ?? null;
  if (!production || !lastBuild) {
    // Some hosts list every project with production: null; the deployments route and the project's settings still know.
    if (!production) {
      try {
        const mine = asList(await client.get("/deployments")).filter((d) => d?.project === project && (d.production || d.target === "production"));
        const latest = mine.sort((a, b) => (b.created_at_ms ?? 0) - (a.created_at_ms ?? 0))[0];
        if (latest) production = { alias: latest.alias, id: latest.id, state: latest.state };
      } catch {}
    }
    if (!lastBuild) {
      try {
        lastBuild = (await client.get(`/v1/projects/${enc(project)}/settings`))?.last_build ?? null;
      } catch {}
    }
  }
  const alias = production?.alias ?? null;
  if (lastBuild?.state && lastBuild.state !== "ready" && TERMINAL_BUILD_STATES.has(lastBuild.state)) {
    reasons.push(`last build ${lastBuild.id ?? ""} ended ${lastBuild.state}`.replace("  ", " "));
  }

  let live = null;
  if (alias) {
    const url = /^https?:\/\//.test(alias) ? alias : `https://${alias}`;
    live = await probe(url, fetchImpl);
    if (!live.ok) reasons.push(`production URL ${url} answered ${live.status || live.error}`);
  } else {
    reasons.push("no production deployment");
  }

  let errors5xx = null;
  try {
    const q = `/v1/logs?project=${enc(project)}&range=${enc(range)}&status=5xx&limit=200`;
    errors5xx = asList(await client.get(q)).length;
    if (errors5xx > 0) reasons.push(`${errors5xx} 5xx responses logged in the last ${range}`);
  } catch (e) {
    reasons.push(`logs unavailable: ${e.message}`);
  }

  const down = !alias || (live && !live.ok);
  const status = down ? "down" : reasons.length ? "degraded" : "healthy";
  return {
    project,
    status,
    reasons,
    production,
    last_build: lastBuild,
    git: row.git ?? null,
    live,
    errors_5xx: errors5xx,
    window: range,
  };
}

const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args ?? {}));
  } catch (e) {
    return fail(e);
  }
};

/** What a write would send, with env values hidden. Nothing is sent. */
export function preview(method, path, body, extra = "") {
  const shown = body && typeof body === "object" ? JSON.parse(JSON.stringify(body)) : body;
  if (shown?.env && typeof shown.env === "object") for (const k of Object.keys(shown.env)) shown.env[k] = "<hidden>";
  if (shown && "value" in shown) shown.value = "<hidden>";
  return {
    dry_run: true,
    request: { method, path, ...(shown && Object.keys(shown).length ? { body: shown } : {}) },
    note: `Nothing was sent. Call again with confirm=true to run it.${extra}`,
  };
}

/** Every write previews unless confirm=true. A destructive write also needs its target's name typed back. */
const guard = (a, method, path, body, { name } = {}) => {
  if (a.confirm !== true) {
    return preview(method, path, body, name ? ` Also pass confirm_name="${name}".` : "");
  }
  if (name && a.confirm_name !== name) {
    throw new ShadwError(`confirm_name must be exactly "${name}" to run this`, 400, null);
  }
  return null;
};

const CONFIRM = { confirm: z.boolean().default(false).describe("false previews the request; true sends it") };

const names = async (client) => {
  const rows = asList(await client.get("/v1/gitops/projects"));
  return rows.map((r) => r?.project).filter(Boolean);
};

/** Find a database by id or by name. A name shared by several must be given as an id. */
export async function resolveDatabase(client, ref) {
  const rows = asList(await client.get("/v1/databases")).filter((r) => r && typeof r === "object");
  const hits = rows.filter((r) => r.id === ref).length ? rows.filter((r) => r.id === ref) : rows.filter((r) => r.name === ref);
  if (!hits.length) throw new ShadwError(`no database with id or name "${ref}" in this team; list them with shadw_list_databases`, 404, null);
  if (hits.length > 1) throw new ShadwError(`"${ref}" matches ${hits.length} databases; pass the id: ${hits.map((h) => h.id).join(", ")}`, 400, null);
  return hits[0];
}

/** Ready and live is healthy; also whether the project received the connection env vars, and why not. */
export async function databaseHealth(client, ref) {
  const found = await resolveDatabase(client, ref);
  const db = await client.get(`/v1/databases/${enc(found.id)}`);
  const out = {
    id: db.id, name: db.name, kind: db.kind, project: db.project, status: db.status, mode: db.mode, role: db.role,
    region: db.region, host_node: db.host_node, replicas: db.replicas ?? [],
    healthy: db.status === "ready" && db.mode === "live",
  };
  const problems = [];
  if (db.status !== "ready") problems.push(`status is "${db.status}", not ready${db.status === "provisioning" ? " (still provisioning, check again shortly)" : ""}`);
  if (db.mode !== "live") problems.push(`mode is "${db.mode}", not live (a simulated database has no running engine)`);
  if (db.note) problems.push(String(db.note));
  const warnings = [];
  const conn = db.connection && typeof db.connection === "object" ? db.connection : {};
  if (["postgres", "redis", "supabase"].includes(db.kind) && !db.db_host) {
    warnings.push("No public database hostname is configured (db_host is empty), so the connection string points at the node's internal network. Apps running in function sandboxes may not be able to reach it.");
  }
  const endpoint = String(conn.endpoint ?? "");
  if (endpoint.startsWith("http")) {
    const own = new URL(client.config.api).host;
    const adv = new URL(endpoint).host;
    if (own !== adv) warnings.push(`The database advertises its endpoint on ${adv}, but this API is ${own}; clients may need the address under ${own}.`);
  }
  out.warnings = warnings;
  if (db.project) {
    try {
      // The project's own settings are authoritative; the gitops listing can carry an empty env.
      let env = await client.get(`/v1/projects/${enc(db.project)}/settings`).then((x) => x?.env, () => null);
      if (!Array.isArray(env) || !env.length) env = get(asList(await client.get("/v1/gitops/projects")).find((r) => r?.project === db.project), "settings.env") ?? [];
      const have = [...new Set(env.map((e) => e?.key ?? e?.name).filter(Boolean))];
      const mine = dbEnvNames(have, db.name);
      out.attached_to_project = mine.length > 0;
      out.project_env_names = mine;
      if (!mine.length) problems.push("the project has no connection env vars for this database yet");
    } catch {}
  }
  out.problems = problems;
  try {
    out.metrics = await client.get(`/v1/databases/${enc(db.id)}/metrics`);
  } catch (e) {
    out.metrics = null;
    out.metrics_note = `Engine metrics are not available from this API (HTTP ${e.status ?? "error"}).`;
  }
  return out;
}

/** The deployments route refuses API keys on some hosts; each project's production deployment is still listed. */
async function deploymentsFromProjects(client) {
  const rows = asList(await client.get("/v1/gitops/projects"));
  return {
    source: "gitops projects",
    note: "The deployments route refused these credentials; this is each project's production deployment.",
    deployments: rows
      .filter((r) => r?.project)
      .map((r) => ({
        project: r.project,
        target: "production",
        deployed: !!r.production,
        state: get(r, "production.state") ?? get(r, "settings.last_build.state"),
        url: get(r, "production.alias"),
        id: get(r, "production.id") ?? get(r, "production.deployment_id"),
        branch: get(r, "git.branch"),
      })),
  };
}

const RO = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

/** Register every Shadw tool on an McpServer. */
export function registerTools(server, client, { fetchImpl = globalThis.fetch, writes = false } = {}) {
  server.registerTool(
    "shadw_whoami",
    {
      title: "Check the Shadw API key",
      description: "Verify the configured API key: who it authenticates as, its team (tenant) and role.",
      inputSchema: {},
      annotations: RO,
    },
    wrap(async () => ({ api: client.config.api, team_header: client.config.team, writes_enabled: writes, ...(await client.get("/v1/whoami")) })),
  );

  server.registerTool(
    "shadw_list_api_keys",
    {
      title: "List Shadw API keys",
      description: "List the team's API keys (ids, names, roles; never the secret).",
      inputSchema: {},
      annotations: RO,
    },
    wrap(() => client.get("/v1/apikeys")),
  );

  server.registerTool(
    "shadw_build_status",
    {
      title: "Get a Shadw build",
      description: "A build's state and the tail of its log. wait=true polls until it finishes.",
      inputSchema: {
        id: z.string().min(1),
        wait: z.boolean().default(false),
        tail: z.number().int().min(1).max(1000).default(60),
      },
      annotations: RO,
    },
    wrap(async ({ id, wait, tail }) => {
      if (!wait) return summarizeBuild(await client.get(`/v1/builds/${enc(id)}`), tail);
      const { build, timed_out } = await waitForBuild(client, id);
      return { timed_out, ...summarizeBuild(build, tail) };
    }),
  );

  server.registerTool(
    "shadw_list_projects",
    {
      title: "List Shadw projects",
      description: "Projects for the key's team, with Git source, production deployment and last build.",
      inputSchema: {},
      annotations: RO,
    },
    wrap(async () =>
      asList(await client.get("/v1/gitops/projects")).map((p) => ({
        project: p.project,
        root_dir: p.root_dir,
        branch: get(p, "git.branch"),
        repo: get(p, "git.repo_url") ?? get(p, "git.repo"),
        production_url: get(p, "production.alias"),
        last_build: get(p, "settings.last_build.state"),
      })),
    ),
  );

  server.registerTool(
    "shadw_project",
    {
      title: "Get a Shadw project's settings",
      description: "A project's settings: build config, Git link, last build. A project that does not exist is an error.",
      inputSchema: { project: z.string().min(1) },
      annotations: RO,
    },
    wrap(async ({ project }) => {
      // The settings route answers 200 with defaults for any name, so confirm the project exists.
      if (!(await names(client)).includes(project)) throw new ShadwError(`project "${project}" not found for this key's team`, 404, null);
      return client.get(`/v1/projects/${enc(project)}/settings`);
    }),
  );

  server.registerTool(
    "shadw_check_project_name",
    {
      title: "Check a Shadw project name",
      description:
        "Whether a project name is valid and unused in this team. Names are global, so a free name can still be taken by " +
        "someone else; a deploy would then answer 409.",
      inputSchema: { name: z.string().min(1) },
      annotations: RO,
    },
    wrap(async ({ name }) => {
      const valid = NAME_RE.test(name.trim());
      let list = null;
      try {
        list = await names(client);
      } catch {}
      const exists = list === null ? null : list.includes(name.trim());
      return {
        name: name.trim(),
        valid,
        exists_in_team: exists,
        available: list === null ? null : valid && !exists,
        similar_in_team: (list ?? []).filter((n) => n.startsWith(`${name.trim()}-`)).slice(0, 5),
        ...(valid ? {} : { hint: "use 1-64 lowercase letters, digits or hyphens, starting and ending with a letter or digit" }),
        ...(list === null ? { note: "The API refused the project listing, so availability is unknown." } : {}),
      };
    }),
  );

  server.registerTool(
    "shadw_project_health",
    {
      title: "Check a Shadw project's health",
      description:
        "One verdict (healthy | degraded | down) with reasons: last build state, whether the production URL " +
        "answers (status, latency), and 5xx responses logged in the window.",
      inputSchema: {
        project: z.string().min(1),
        range: z.enum(["30m", "1h", "24h", "7d"]).default("1h"),
      },
      annotations: RO,
    },
    wrap(({ project, range }) => projectHealth(client, project, { fetchImpl, range })),
  );

  server.registerTool(
    "shadw_list_deployments",
    {
      title: "List Shadw deployments",
      description:
        "Deployments for the key's team (id, project, environment, state, URL), optionally for one project. " +
        "When the deployments route refuses an API key, the list is built from each project's production deployment.",
      inputSchema: { project: z.string().optional(), limit: z.number().int().min(1).max(500).default(50) },
      annotations: RO,
    },
    wrap(async ({ project, limit }) => {
      const shape = (d) => ({
        id: d.id,
        project: d.project,
        target: d.target,
        production: d.production,
        state: d.state,
        url: d.alias ?? d.url,
        branch: d.branch ?? get(d, "git.branch"),
        created_at: d.created_at ?? d.created,
      });
      let rows;
      let extra = {};
      try {
        rows = asList(await client.get("/deployments"));
      } catch (e) {
        if (!(e instanceof ShadwError) || (e.status !== 401 && e.status !== 403)) throw e;
        const alt = await deploymentsFromProjects(client);
        rows = alt.deployments;
        extra = { source: alt.source, note: alt.note };
      }
      const list = rows.filter((d) => !project || d?.project === project).slice(0, limit).map(shape);
      return extra.source ? { ...extra, deployments: list } : list;
    }),
  );

  server.registerTool(
    "shadw_logs",
    {
      title: "Read Shadw request logs",
      description: "Request/event logs, filtered by project, deployment, status (e.g. '5xx' or '404,5xx'), text and window.",
      inputSchema: {
        project: z.string().optional(),
        deployment: z.string().optional(),
        status: z.string().optional(),
        q: z.string().optional(),
        range: z.enum(["30m", "1h", "24h", "7d", "30d"]).optional(),
        limit: z.number().int().min(1).max(1000).default(100),
      },
      annotations: RO,
    },
    wrap((a) => {
      const qs = new URLSearchParams();
      for (const k of ["project", "deployment", "status", "q", "range"]) if (a[k]) qs.set(k, a[k]);
      qs.set("limit", String(a.limit));
      return client.get(`/v1/logs?${qs}`);
    }),
  );

  server.registerTool(
    "shadw_list_databases",
    {
      title: "List Shadw databases",
      description:
        "Databases for the team (Postgres, Redis, SQLite and the other kinds), optionally for one project or kind. " +
        "Secrets are never returned: only host, port, database and user, and the names of the env vars an app receives.",
      inputSchema: { project: z.string().optional(), kind: z.enum(DB_KINDS).optional() },
      annotations: RO,
    },
    wrap(async ({ project, kind }) => {
      // The project-scoped route answers an empty list on some hosts, so filter the team's list instead.
      const rows = asList(await client.get("/v1/databases")).filter((r) => r && typeof r === "object");
      const list = rows.filter((r) => (!kind || r.kind === kind) && (!project || r.project === project)).map(cleanDb);
      return { databases: list, count: list.length, kinds_available: DB_KINDS };
    }),
  );

  server.registerTool(
    "shadw_get_database",
    {
      title: "Get a Shadw database",
      description: "One database by id or name, without secrets.",
      inputSchema: { database: z.string().min(1).describe("Database id or name") },
      annotations: RO,
    },
    wrap(async ({ database }) => cleanDb(await client.get(`/v1/databases/${enc((await resolveDatabase(client, database)).id)}`))),
  );

  server.registerTool(
    "shadw_database_health",
    {
      title: "Check a Shadw database's health",
      description:
        "Healthy only when the status is ready and the mode is live. Also reports whether the project received the " +
        "connection env vars (attached_to_project, with their names), warnings when apps may not be able to reach the " +
        "database, and engine metrics when the API serves them.",
      inputSchema: { database: z.string().min(1).describe("Database id or name") },
      annotations: RO,
    },
    wrap(({ database }) => databaseHealth(client, database)),
  );

  server.registerTool(
    "shadw_platform_status",
    {
      title: "Shadw platform status",
      description: "Platform-wide status and current incidents (no key needed).",
      inputSchema: {},
      annotations: RO,
    },
    wrap(async () => {
      const [status, incidents] = await Promise.allSettled([
        client.get("/v1/status"),
        client.get("/v1/status/incidents"),
      ]);
      return {
        status: status.status === "fulfilled" ? status.value : { error: status.reason.message },
        incidents: incidents.status === "fulfilled" ? incidents.value : { error: incidents.reason.message },
      };
    }),
  );

  if (!writes) return;

  // ---- Tools that change Shadw. Registered only with SHADW_ENABLE_WRITES=1; each previews unless confirm=true.

  server.registerTool(
    "shadw_deploy",
    {
      title: "Deploy a Git repository to Shadw",
      description:
        "Clone, build and deploy a Git repository (POST /v1/git/deploy). Previews the request unless confirm=true. With wait=true, polls the build " +
        "until ready/error/cancelled and returns its state, URL and the tail of its log. The repository is remembered so the project can be redeployed later.",
      inputSchema: {
        repo_url: z.string().min(1).describe("https Git URL, e.g. https://github.com/org/site"),
        branch: z.string().optional(),
        project: z.string().optional().describe("Project name; defaults from the repo"),
        root_dir: z.string().optional().describe("Monorepo subdirectory to build"),
        target: z.enum(["production", "preview"]).optional().describe("Default: classified by branch"),
        no_cache: z.boolean().optional(),
        env: z.record(z.string(), z.string()).optional().describe("Env vars to inject; values are never echoed"),
        wait: z.boolean().default(true),
        timeout_seconds: z.number().int().min(10).max(3600).default(600),
        ...CONFIRM,
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      if (!/^https:\/\/[^\s/@]+\/\S+$/.test(a.repo_url.trim())) throw new ShadwError("repo_url must be an https Git URL without embedded credentials", 400, null);
      const body = buildDeployBody({ ...a, repo_url: a.repo_url.trim() });
      const held = guard(a, "POST", "/v1/git/deploy", body);
      if (held) return held;
      const started = await client.post("/v1/git/deploy", body);
      const project = started?.project ?? body.project;
      if (project) rememberRepo(project, body.repo_url);
      if (!a.wait || !started?.build_id) return started;
      const { build, timed_out } = await waitForBuild(client, started.build_id, {
        timeoutMs: a.timeout_seconds * 1000,
      });
      return { ...started, timed_out, build: summarizeBuild(build) };
    }),
  );

  server.registerTool(
    "shadw_redeploy_project",
    {
      title: "Redeploy a Shadw project",
      description:
        "Rebuild and redeploy a project from its linked Git branch. Previews unless confirm=true. When the redeploy route answers 404, " +
        "the repository remembered from the last deploy made through this MCP is deployed again under the same project.",
      inputSchema: { project: z.string().min(1), ...CONFIRM },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const path = `/v1/projects/${enc(a.project)}/redeploy`;
      const held = guard(a, "POST", path, {});
      if (held) return held;
      try {
        return await client.post(path);
      } catch (e) {
        if (!(e instanceof ShadwError) || e.status !== 404) throw e;
      }
      const repo = recallRepo(a.project);
      if (!repo.startsWith("https://")) {
        throw new ShadwError(
          `Shadw reports no deployment to redeploy for "${a.project}", and this machine has no record of its repository. Deploy it once with shadw_deploy so the repository is remembered.`,
          404,
          null,
        );
      }
      const result = await client.post("/v1/git/deploy", { repo_url: repo, project: a.project, creator: "mcp", redeploy: true });
      return { ...result, project: result?.project ?? a.project, via: "git deploy with redeploy=true (the redeploy route answered 404)" };
    }),
  );

  server.registerTool(
    "shadw_promote_deployment",
    {
      title: "Promote a Shadw deployment (rollback)",
      description: "Make a deployment the project's production deployment. Used to roll back. Previews unless confirm=true.",
      inputSchema: { id: z.string().min(1), ...CONFIRM },
      annotations: WRITE,
    },
    wrap((a) => guard(a, "POST", `/v1/deployments/${enc(a.id)}/promote`, {}) ?? client.post(`/v1/deployments/${enc(a.id)}/promote`)),
  );

  server.registerTool(
    "shadw_cancel_build",
    {
      title: "Cancel a Shadw build",
      description: "Cancel a running build. Previews unless confirm=true.",
      inputSchema: { id: z.string().min(1), ...CONFIRM },
      annotations: WRITE,
    },
    wrap((a) => guard(a, "POST", `/v1/builds/${enc(a.id)}/cancel`, {}) ?? client.post(`/v1/builds/${enc(a.id)}/cancel`)),
  );

  server.registerTool(
    "shadw_set_env_var",
    {
      title: "Set a project environment variable",
      description: "Set one environment variable on a project. The value is never echoed, in the preview or the result. Previews unless confirm=true.",
      inputSchema: {
        project: z.string().min(1),
        key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
        value: z.string(),
        target: z.enum(["production", "preview", "all"]).optional(),
        sensitive: z.boolean().optional(),
        ...CONFIRM,
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const body = { key: a.key, value: a.value, ...(a.target ? { target: a.target } : {}), ...(a.sensitive !== undefined ? { sensitive: a.sensitive } : {}) };
      const path = `/v1/projects/${enc(a.project)}/env`;
      const held = guard(a, "POST", path, body);
      if (held) return held;
      await client.post(path, body);
      return { ok: true, project: a.project, key: a.key };
    }),
  );

  server.registerTool(
    "shadw_attach_domain",
    {
      title: "Attach a domain to a project",
      description: "Attach a custom domain to a project. Previews unless confirm=true. DNS stays yours to set.",
      inputSchema: { project: z.string().min(1), domain: z.string().min(4), ...CONFIRM },
      annotations: WRITE,
    },
    wrap((a) => {
      const domain = a.domain.trim().toLowerCase();
      if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new ShadwError("domain must be a fully-qualified domain name", 400, null);
      const path = `/v1/projects/${enc(a.project)}/domains`;
      return guard(a, "POST", path, { domain }) ?? client.post(path, { domain });
    }),
  );

  server.registerTool(
    "shadw_create_database",
    {
      title: "Create a Shadw database",
      description:
        "Create a database for a project and wait until it is ready. Previews unless confirm=true. Create it after the project exists. " +
        "Shadw injects the connection string into the project's environment; the result shows only host, port, database and user, and the env var names.",
      inputSchema: {
        name: z.string().min(1).describe("1-63 lower-case letters, digits or hyphens"),
        project: z.string().min(1),
        kind: z.enum(DB_KINDS).default("postgres"),
        region: z.string().optional(),
        replicas: z.array(z.string()).optional(),
        wait_seconds: z.number().int().min(0).max(120).default(60),
        ...CONFIRM,
      },
      annotations: WRITE,
    },
    wrap(async (a) => {
      if (!NAME_RE.test(a.name)) throw new ShadwError("name must be 1-63 lower-case letters, digits or hyphens, starting with a letter or digit", 400, null);
      const body = { name: a.name, project: a.project, kind: a.kind, ...(a.region ? { region: a.region } : {}), ...(a.replicas?.length ? { replicas: a.replicas } : {}) };
      const held = guard(a, "POST", "/v1/databases", body);
      if (held) return held;
      let db = (await client.post("/v1/databases", body)) ?? {};
      const deadline = Date.now() + a.wait_seconds * 1000;
      while (a.wait_seconds && db.id && db.status === "provisioning" && Date.now() < deadline) {
        await sleep(3000);
        try {
          db = await client.get(`/v1/databases/${enc(db.id)}`);
        } catch {
          // A new database can be unreadable for a moment after it is created; keep polling until the deadline.
        }
      }
      return cleanDb(db);
    }),
  );

  server.registerTool(
    "shadw_rotate_database_credentials",
    {
      title: "Rotate a Shadw database's credentials",
      description: "Issue new credentials for a database. Apps must pick up the new connection env vars. Previews unless confirm=true. The new secrets are not returned.",
      inputSchema: { database: z.string().min(1).describe("Database id or name"), ...CONFIRM },
      annotations: WRITE,
    },
    wrap(async (a) => {
      const db = await resolveDatabase(client, a.database);
      const path = `/v1/databases/${enc(db.id)}/rotate`;
      const held = guard(a, "POST", path, {});
      if (held) return held;
      await client.post(path);
      return { rotated: true, id: db.id, name: db.name, note: "The new connection values are in the project's environment; none are returned here." };
    }),
  );

  server.registerTool(
    "shadw_delete_env_var",
    {
      title: "Delete a project environment variable",
      description: "Remove one environment variable from a project. Previews unless confirm=true.",
      inputSchema: { project: z.string().min(1), key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), ...CONFIRM },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap((a) => {
      const path = `/v1/projects/${enc(a.project)}/env/${enc(a.key)}`;
      return guard(a, "DELETE", path) ?? client.delete(path);
    }),
  );

  server.registerTool(
    "shadw_delete_database",
    {
      title: "Delete a Shadw database",
      description:
        "Permanently delete a database and its data. Previews unless confirm=true, and then needs confirm_name set to the database's name. " +
        "A database that does not exist is an error.",
      inputSchema: { database: z.string().min(1).describe("Database id or name"), confirm_name: z.string().optional(), ...CONFIRM },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      const db = await resolveDatabase(client, a.database);
      const path = `/v1/databases/${enc(db.id)}`;
      return guard(a, "DELETE", path, undefined, { name: db.name }) ?? { deleted: true, id: db.id, name: db.name, response: await client.delete(path) };
    }),
  );

  server.registerTool(
    "shadw_delete_project",
    {
      title: "Delete a Shadw project",
      description:
        "Permanently delete a project. Previews unless confirm=true, and then needs confirm_name set to the project's name. " +
        "A project that does not exist is an error.",
      inputSchema: { project: z.string().min(1), confirm_name: z.string().optional(), ...CONFIRM },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      if (!(await names(client)).includes(a.project)) throw new ShadwError(`project "${a.project}" not found for this key's team`, 404, null);
      const path = `/v1/projects/${enc(a.project)}`;
      return guard(a, "DELETE", path, undefined, { name: a.project }) ?? { deleted: true, project: a.project, response: await client.delete(path) };
    }),
  );

  server.registerTool(
    "shadw_create_api_key",
    {
      title: "Create a Shadw API key",
      description:
        "Mint a new API key for an agent. Previews unless confirm=true. The plaintext token is returned ONCE; store it as SHADW_API_KEY. " +
        "Prefer the lowest role that works: viewer (read), member (deploy), admin, owner. The Shadw server refuses a role above the creating key's.",
      inputSchema: {
        name: z.string().min(1).describe("Label shown in the dashboard, e.g. 'agent-ci'"),
        role: z.enum(["viewer", "member", "admin", "owner"]).default("member"),
        ...CONFIRM,
      },
      annotations: WRITE,
    },
    wrap((a) => guard(a, "POST", "/v1/apikeys", { name: a.name, role: a.role }) ?? client.post("/v1/apikeys", { name: a.name, role: a.role })),
  );

  server.registerTool(
    "shadw_revoke_api_key",
    {
      title: "Revoke a Shadw API key",
      description: "Revoke an API key by id. Anything using it stops authenticating. Previews unless confirm=true, and then needs confirm_name set to the key id.",
      inputSchema: { id: z.string().min(1), confirm_name: z.string().optional(), ...CONFIRM },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap((a) => guard(a, "DELETE", `/v1/apikeys/${enc(a.id)}`, undefined, { name: a.id }) ?? client.delete(`/v1/apikeys/${enc(a.id)}`)),
  );
}
