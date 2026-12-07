import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, ShadwClient, resolveConfig } from "../src/index.js";

// A mock Shadw API with the routes and shapes of dywongcloud/shadow's hive-cloud admin router.
const KEY = "shadw_test_key";
const seen = [];
let buildPolls = 0;
let depsRefused = false;
let redeployMissing = true;
let dbPolls = 0;
let dbDeleted = false;
const DBS = () => [
  { id: "db_1", name: "site-db", kind: "postgres", project: "site", status: "ready", mode: "live", connection: { host: "10.0.0.5", port: 5432, database: "app", user: "app", DATABASE_URL: "postgres://app:SECRET@10.0.0.5/app" } },
  { id: "db_2", name: "cache", kind: "redis", project: "site", status: "provisioning", mode: "live" },
];
let mock;
let base;

function handler(req, res) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    seen.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization, team: req.headers["x-hive-team"], body: body ? JSON.parse(body) : null });
    const send = (code, v) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (url.pathname === "/site/ok") return send(200, {});
    if (url.pathname === "/site/broken") return send(502, {});
    if (url.pathname === "/v1/status") return send(200, { ok: true });
    if (url.pathname === "/v1/status/incidents") return send(200, []);
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, "unauthorized");
    const r = `${req.method} ${url.pathname}`;
    switch (r) {
      case "GET /v1/whoami":
        return send(200, { authenticated: true, sub: "agent", tenant: "acme", role: "member" });
      case "POST /v1/apikeys":
        return send(200, { id: "k1", name: JSON.parse(body).name, role: JSON.parse(body).role, token: "shadw_new" });
      case "POST /v1/git/deploy":
        return send(200, { build_id: "b1", project: "site" });
      case "GET /v1/builds/b1":
        buildPolls++;
        return send(200, {
          id: "b1",
          project: "site",
          state: buildPolls < 2 ? "building" : "ready",
          lines: Array.from({ length: 100 }, (_, i) => ({ line: `line ${i}` })),
        });
      case "GET /v1/gitops/projects":
        return send(200, [
          { project: "site", git: { branch: "main" }, production: { alias: `${base}/site/ok`, id: "d1", state: "ready" }, settings: { last_build: { id: "b1", state: "ready" }, env: [{ key: "SITE_DB_DATABASE_URL" }, { key: "OTHER" }] } },
          { project: "flaky", production: { alias: `${base}/site/ok` }, settings: { last_build: { id: "b2", state: "error" } } },
          { project: "nogit", production: null, settings: {} },
          { project: "dead", production: { alias: `${base}/site/broken` }, settings: { last_build: { state: "ready" } } },
        ]);
      case "GET /v1/logs":
        return send(200, url.searchParams.get("project") === "flaky" ? [{ status: 500 }, { status: 503 }] : []);
      case "GET /v1/projects/nogit/settings":
        return send(200, { last_build: { id: "b7", state: "ready" }, env: [] });
      case "GET /v1/projects/site/settings":
        return send(200, { env: [{ key: "SITE_DB_DATABASE_URL" }] });
      case "GET /v1/databases":
        return send(200, dbDeleted ? DBS().slice(1) : DBS());
      case "GET /v1/projects/site/databases":
        return send(200, DBS());
      case "GET /v1/databases/db_1":
        return send(200, DBS()[0]);
      case "GET /v1/databases/db_2":
        dbPolls++;
        return send(200, { ...DBS()[1], status: dbPolls < 2 ? "provisioning" : "ready" });
      case "POST /v1/databases":
        return send(200, { id: "db_2", name: JSON.parse(body).name, kind: JSON.parse(body).kind, project: JSON.parse(body).project, status: "provisioning", mode: "live", connection: { DATABASE_URL: "postgres://x:SECRET@h/d", host: "h" } });
      case "POST /v1/databases/db_1/rotate":
        return send(200, { ok: true, connection: { DATABASE_URL: "postgres://new:SECRET2@h/d" } });
      case "DELETE /v1/databases/db_1":
        dbDeleted = true;
        return send(200, { deleted: true });
      case "POST /v1/projects/site/redeploy":
        return redeployMissing ? send(404, "no deployment to redeploy yet") : send(200, { build_id: "b9" });
      case "POST /v1/projects/site/env":
        return send(200, { ok: true });
      case "DELETE /v1/projects/flaky":
        return send(200, { deleted: true });
      case "GET /deployments":
        if (depsRefused) return send(401, "api keys are refused here");
        return send(200, [{ id: "d7", project: "nogit", production: true, target: "production", state: "ready", alias: `${base}/site/ok`, created_at_ms: 2 }, { id: "d6", project: "nogit", production: true, target: "production", state: "ready", alias: `${base}/site/broken`, created_at_ms: 1 }].concat( [{ id: "d1", project: "site", target: "production", state: "ready", alias: "site.shadw.app", git: { branch: "main" } }, { id: "d2", project: "other" }]));
      case "POST /v1/deployments/d1/promote":
        return send(200, { promoted: "d1" });
      default:
        return send(404, `no route ${r}`);
    }
  });
}

let client;
async function connect(token = KEY, writes = true) {
  const shadw = new ShadwClient(resolveConfig({}, { api: base, token, team: "acme" }));
  const server = createServer(shadw, { writes });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const call = async (name, args = {}, c = client) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content[0].text;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  return { isError: !!r.isError, value };
};

before(async () => {
  mock = http.createServer(handler);
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${mock.address().port}`;
  client = await connect();
});
after(() => mock.close());

test("lists every tool with annotations", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  for (const n of ["shadw_whoami", "shadw_create_api_key", "shadw_deploy", "shadw_build_status", "shadw_project_health", "shadw_list_projects", "shadw_logs", "shadw_promote_deployment", "shadw_platform_status"]) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  assert.equal(tools.find((t) => t.name === "shadw_project_health").annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === "shadw_revoke_api_key").annotations.destructiveHint, true);
});

test("whoami sends the bearer key and team header", async () => {
  const { value } = await call("shadw_whoami");
  assert.equal(value.role, "member");
  const req = seen.findLast((s) => s.path === "/v1/whoami");
  assert.equal(req.auth, `Bearer ${KEY}`);
  assert.equal(req.team, "acme");
});

test("create_api_key returns the one-time token", async () => {
  const { value } = await call("shadw_create_api_key", { name: "agent-ci", role: "viewer", confirm: true });
  assert.equal(value.token, "shadw_new");
  assert.deepEqual(seen.findLast((s) => s.path === "/v1/apikeys").body, { name: "agent-ci", role: "viewer" });
});

test("deploy posts the cli body and waits for the build", async () => {
  buildPolls = 0;
  const { isError, value } = await call("shadw_deploy", { repo_url: "https://github.com/acme/site", branch: "main", env: { A: "1" }, no_cache: true, timeout_seconds: 30, confirm: true });
  assert.equal(isError, false);
  assert.deepEqual(seen.findLast((s) => s.path === "/v1/git/deploy").body, { repo_url: "https://github.com/acme/site", creator: "mcp", branch: "main", use_cache: false, env: { A: "1" } });
  assert.equal(value.build.state, "ready");
  assert.equal(value.timed_out, false);
  assert.equal(value.build.log_tail.length, 40);
  assert.equal(value.build.log_tail.at(-1), "line 99");
});

test("project health: healthy, degraded, down, unknown", async () => {
  const healthy = (await call("shadw_project_health", { project: "site" })).value;
  assert.equal(healthy.status, "healthy", JSON.stringify(healthy));
  assert.equal(healthy.live.status, 200);
  assert.ok(seen.some((s) => s.path === "/v1/logs" && s.query.includes("status=5xx") && s.query.includes("range=1h")));

  const degraded = (await call("shadw_project_health", { project: "flaky" })).value;
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.errors_5xx, 2);
  assert.ok(degraded.reasons.some((r) => r.includes("ended error")));

  const down = (await call("shadw_project_health", { project: "dead" })).value;
  assert.equal(down.status, "down");
  assert.equal(down.live.status, 502);

  const missing = await call("shadw_project_health", { project: "nope" });
  assert.equal(missing.isError, true);
});

test("deployments filter and rollback", async () => {
  const { value } = await call("shadw_list_deployments", { project: "site" });
  assert.deepEqual(value.map((d) => d.id), ["d1"]);
  assert.equal((await call("shadw_promote_deployment", { id: "d1", confirm: true })).value.promoted, "d1");
});

test("a bad key is an error result that names the fix", async () => {
  const bad = await connect("shadw_wrong");
  const { isError, value } = await call("shadw_whoami", {}, bad);
  assert.equal(isError, true);
  assert.match(value, /HTTP 401/);
  assert.match(value, /SHADW_API_KEY/);
  assert.equal((await call("shadw_platform_status", {}, bad)).value.status.ok, true);
});

const lastSeen = (m, p) => seen.findLast((x) => x.method === m && x.path === p);
const countSeen = (m, p) => seen.filter((x) => x.method === m && x.path === p).length;

test("writes are not registered unless enabled", async () => {
  const ro = await connect(KEY, false);
  const names = (await ro.listTools()).tools.map((t) => t.name);
  for (const n of ["shadw_deploy", "shadw_create_database", "shadw_delete_project", "shadw_create_api_key"]) assert.ok(!names.includes(n), n);
  for (const n of ["shadw_list_databases", "shadw_database_health", "shadw_check_project_name", "shadw_project_health"]) assert.ok(names.includes(n), n);
  assert.equal((await call("shadw_whoami", {}, ro)).value.writes_enabled, false);
});

test("every write previews and sends nothing until confirm=true", async () => {
  const cases = [
    ["shadw_deploy", { repo_url: "https://github.com/acme/site", env: { SECRET: "hunter2" } }, "POST", "/v1/git/deploy"],
    ["shadw_promote_deployment", { id: "d1" }, "POST", "/v1/deployments/d1/promote"],
    ["shadw_cancel_build", { id: "b1" }, "POST", "/v1/builds/b1/cancel"],
    ["shadw_redeploy_project", { project: "site" }, "POST", "/v1/projects/site/redeploy"],
    ["shadw_set_env_var", { project: "site", key: "TOKEN", value: "hunter2" }, "POST", "/v1/projects/site/env"],
    ["shadw_create_database", { name: "new-db", project: "site" }, "POST", "/v1/databases"],
    ["shadw_rotate_database_credentials", { database: "site-db" }, "POST", "/v1/databases/db_1/rotate"],
    ["shadw_delete_database", { database: "site-db" }, "DELETE", "/v1/databases/db_1"],
    ["shadw_delete_project", { project: "flaky" }, "DELETE", "/v1/projects/flaky"],
    ["shadw_revoke_api_key", { id: "k1" }, "DELETE", "/v1/apikeys/k1"],
    ["shadw_create_api_key", { name: "x" }, "POST", "/v1/apikeys"],
  ];
  for (const [tool, args, method, path] of cases) {
    const before = countSeen(method, path);
    const { isError, value } = await call(tool, args);
    assert.equal(isError, false, tool);
    assert.equal(value.dry_run, true, tool);
    assert.equal(value.request.method, method, tool);
    assert.equal(value.request.path, path, tool);
    assert.equal(countSeen(method, path), before, `${tool} sent a request while previewing`);
    assert.ok(!JSON.stringify(value).includes("hunter2"), `${tool} echoed a secret value`);
  }
});

test("deletes need the name typed back, and refuse what does not exist", async () => {
  const wrong = await call("shadw_delete_database", { database: "site-db", confirm: true, confirm_name: "other" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.value, /confirm_name must be exactly "site-db"/);
  assert.equal(countSeen("DELETE", "/v1/databases/db_1"), 0);
  const missing = await call("shadw_delete_project", { project: "ghost", confirm: true, confirm_name: "ghost" });
  assert.equal(missing.isError, true);
  assert.match(missing.value, /not found/);
  assert.equal((await call("shadw_delete_project", { project: "flaky", confirm: true, confirm_name: "flaky" })).value.deleted, true);
});

test("databases: list and get never return a secret", async () => {
  const list = (await call("shadw_list_databases", { project: "site" })).value;
  assert.equal(list.count, 2);
  assert.ok(!JSON.stringify(list).includes("SECRET"));
  assert.deepEqual(list.databases[0].secret_env_names, ["DATABASE_URL"]);
  assert.equal(list.databases[0].connection.host, "10.0.0.5");
  const one = (await call("shadw_get_database", { database: "site-db" })).value;
  assert.equal(one.id, "db_1");
  assert.ok(!JSON.stringify(one).includes("SECRET"));
  assert.equal((await call("shadw_list_databases", { kind: "redis" })).value.count, 1);
  assert.equal((await call("shadw_get_database", { database: "nope" })).isError, true);
});

test("database health: ready and live, attached to the project, with the warnings", async () => {
  const h = (await call("shadw_database_health", { database: "site-db" })).value;
  assert.equal(h.healthy, true);
  assert.equal(h.attached_to_project, true);
  assert.deepEqual(h.project_env_names, ["SITE_DB_DATABASE_URL"]);
  assert.ok(h.warnings.some((w) => w.includes("db_host")));
  assert.equal(h.metrics, null);
  assert.ok(h.metrics_note.includes("404"));
  const p = (await call("shadw_database_health", { database: "cache" })).value;
  assert.equal(p.healthy, false);
  assert.ok(p.problems.some((x) => x.includes("provisioning")));
});

test("create_database waits for ready and hides the connection string", async () => {
  dbPolls = 0;
  const { isError, value } = await call("shadw_create_database", { name: "cache", project: "site", kind: "redis", confirm: true, wait_seconds: 20 });
  assert.equal(isError, false);
  assert.deepEqual(lastSeen("POST", "/v1/databases").body, { name: "cache", project: "site", kind: "redis" });
  assert.equal(value.status, "ready");
  assert.ok(!JSON.stringify(value).includes("SECRET"));
  const bad = await call("shadw_create_database", { name: "Bad Name", project: "site", confirm: true });
  assert.equal(bad.isError, true);
});

test("rotate and delete a database after confirmation", async () => {
  const rot = (await call("shadw_rotate_database_credentials", { database: "site-db", confirm: true })).value;
  assert.equal(rot.rotated, true);
  assert.ok(!JSON.stringify(rot).includes("SECRET2"));
  const del = (await call("shadw_delete_database", { database: "site-db", confirm: true, confirm_name: "site-db" })).value;
  assert.equal(del.deleted, true);
});

test("project name check, and a project that does not exist", async () => {
  assert.equal((await call("shadw_check_project_name", { name: "site" })).value.available, false);
  const free = (await call("shadw_check_project_name", { name: "brand-new" })).value;
  assert.equal(free.available, true);
  assert.equal((await call("shadw_check_project_name", { name: "Bad_Name" })).value.valid, false);
  assert.equal((await call("shadw_project", { project: "ghost" })).isError, true);
});

test("deployments list falls back to the gitops listing when the route refuses the key", async () => {
  depsRefused = true;
  const { value } = await call("shadw_list_deployments", { project: "site" });
  depsRefused = false;
  assert.equal(value.source, "gitops projects");
  assert.equal(value.deployments[0].project, "site");
  assert.equal(value.deployments[0].url.endsWith("/site/ok"), true);
});

test("redeploy falls back to the remembered repository when the route answers 404", async () => {
  process.env.SHADW_MCP_STATE = `${process.env.TEMP ?? "."}/shadw-mcp-test-${process.pid}.json`;
  const none = await call("shadw_redeploy_project", { project: "site", confirm: true });
  assert.equal(none.isError, true);
  assert.match(none.value, /no record of its repository/);
  await call("shadw_deploy", { repo_url: "https://github.com/acme/site", project: "site", wait: false, confirm: true });
  const { isError, value } = await call("shadw_redeploy_project", { project: "site", confirm: true });
  assert.equal(isError, false);
  assert.match(value.via, /redeploy=true/);
  assert.deepEqual(lastSeen("POST", "/v1/git/deploy").body, { repo_url: "https://github.com/acme/site", project: "site", creator: "mcp", redeploy: true });
  delete process.env.SHADW_MCP_STATE;
});

test("set_env_var never echoes the value", async () => {
  const { value } = await call("shadw_set_env_var", { project: "site", key: "TOKEN", value: "hunter2", confirm: true });
  assert.deepEqual(value, { ok: true, project: "site", key: "TOKEN" });
  assert.equal(lastSeen("POST", "/v1/projects/site/env").body.value, "hunter2");
});

test("health reads the deployments route when the project listing has production: null", async () => {
  const h = (await call("shadw_project_health", { project: "nogit" })).value;
  assert.equal(h.status, "healthy", JSON.stringify(h));
  assert.equal(h.production.id, "d7");
  assert.equal(h.last_build.id, "b7");
  assert.equal(h.live.status, 200);
});

test("list_databases filters by project from the team list", async () => {
  const none = (await call("shadw_list_databases", { project: "nogit" })).value;
  assert.equal(none.count, 0);
});
