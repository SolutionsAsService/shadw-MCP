# shadw-MCP

An [MCP](https://modelcontextprotocol.io) server for [Shadw](https://shadw.cloud). An agent with a Shadw API key can deploy
a Git repository, follow the build, provision a database, check a project's or database's health, read logs and roll back.

The default server is read-only. Set `SHADW_ENABLE_WRITES=1` to add the tools that change Shadw, and every one of them
previews the request and sends nothing until it is called again with `confirm=true`.

It talks to the Shadw control-plane API served by `hive-cloud` in [dywongcloud/shadow](https://github.com/dywongcloud/shadow)
(mirrored at [PrometheusIntelligence/shadow](https://github.com/PrometheusIntelligence/shadow)), using the same routes,
auth and request bodies as that repo's `shadw` CLI (`crates/shadw-cli`).

## Setup

1. In the Shadw dashboard, open **Settings → API Keys** and create a key for the agent. Use `member` to deploy, or
   `viewer` for read-only health checks. An existing key can also mint keys with the `shadw_create_api_key` tool.
2. Install and register the server:

```bash
git clone https://github.com/SolutionsAsService/shadw-MCP && cd shadw-MCP/server && npm install
```

```bash
claude mcp add shadw -e SHADW_API_KEY=shadw_your_key -- node /path/to/shadw-MCP/server/src/cli.js
```

Other MCP clients can use the same idea as JSON:

```json
{
  "mcpServers": {
    "shadw": {
      "command": "node",
      "args": ["/path/to/shadw-MCP/server/src/cli.js"],
      "env": { "SHADW_API_KEY": "shadw_your_key" }
    }
  }
}
```

| Variable | Meaning | Default |
|---|---|---|
| `SHADW_API_KEY` (or `SHADW_TOKEN`) | Bearer API key | none |
| `SHADW_API_URL` (or `SHADW_API`) | Control-plane base URL | `https://api.shadw.cloud` |
| `SHADW_TEAM` | Team slug, sent as `x-hive-team`, for a key that spans teams | inferred from the key |
| `SHADW_TIMEOUT_MS` | Per-request timeout | `30000` |
| `SHADW_ENABLE_WRITES` | `1` registers the write tools (deploy, databases, env vars, keys, deletes) | off |
| `SHADW_MCP_STATE` | File that remembers each deployed project's repository, for redeploys | `~/.shadw-mcp/deployed-repos.json` |

## Tools

Read-only tools, always on:

| Tool | What it does | API |
|---|---|---|
| `shadw_whoami` | Check the key: subject, team, role, and whether writes are enabled | `GET /v1/whoami` |
| `shadw_list_api_keys` | List keys (never the secret) | `GET /v1/apikeys` |
| `shadw_build_status` | Follow a build; `wait=true` polls until it finishes | `GET /v1/builds/:id` |
| `shadw_list_projects`, `shadw_project` | Projects with Git source, production URL and last build; an unknown project is an error | `GET /v1/gitops/projects`, `GET /v1/projects/:p/settings` |
| `shadw_check_project_name` | Whether a name is valid and unused in the team | `GET /v1/gitops/projects` |
| `shadw_project_health` | `healthy`, `degraded` or `down`, with reasons | see below |
| `shadw_list_deployments` | Deployments, optionally for one project; built from the projects listing when the route refuses an API key | `GET /deployments`, `GET /v1/gitops/projects` |
| `shadw_logs` | Request logs by project, deployment, status (`5xx`, `404,5xx`), text and window | `GET /v1/logs` |
| `shadw_list_databases`, `shadw_get_database` | Databases by project or kind, by id or name, without secrets | `GET /v1/databases` |
| `shadw_database_health` | Healthy only when ready and live; whether the project received the connection env vars; warnings and metrics | `GET /v1/databases/:id` |
| `shadw_platform_status` | Platform status and incidents (no key needed) | `GET /v1/status`, `GET /v1/status/incidents` |

Write tools, with `SHADW_ENABLE_WRITES=1`. Each previews unless `confirm=true`; a delete also needs `confirm_name` set to
the name of what it deletes, and refuses a target that does not exist:

| Tool | What it does | API |
|---|---|---|
| `shadw_deploy` | Clone, build and deploy a repo; waits and returns the state, URL and log tail; remembers the repo | `POST /v1/git/deploy`, `GET /v1/builds/:id` |
| `shadw_redeploy_project` | Rebuild; on a 404 it deploys the remembered repo again with `redeploy=true` | `POST /v1/projects/:p/redeploy` |
| `shadw_promote_deployment` | Make a deployment production (instant rollback) | `POST /v1/deployments/:id/promote` |
| `shadw_cancel_build` | Stop a build | `POST /v1/builds/:id/cancel` |
| `shadw_set_env_var`, `shadw_delete_env_var` | Project environment variables; values are never echoed | `POST /v1/projects/:p/env`, `DELETE /v1/projects/:p/env/:key` |
| `shadw_attach_domain` | Attach a custom domain | `POST /v1/projects/:p/domains` |
| `shadw_create_database` | Create a Postgres, Redis, SQLite or other database for a project and wait until ready | `POST /v1/databases` |
| `shadw_rotate_database_credentials` | New credentials; none returned | `POST /v1/databases/:id/rotate` |
| `shadw_delete_database`, `shadw_delete_project` | Permanent; need `confirm_name` | `DELETE /v1/databases/:id`, `DELETE /v1/projects/:p` |
| `shadw_create_api_key`, `shadw_revoke_api_key` | Mint a key (token shown once) or revoke one | `POST /v1/apikeys`, `DELETE /v1/apikeys/:id` |

Create a database after its project exists. Shadw injects the connection string into the project's environment; the tools
show only host, port, database and user, and the names of the env vars an app receives.

`shadw_project_health` combines three readings:

- the project's last build state;
- a live `GET` of its production URL, with its status code and latency;
- the count of 5xx responses logged in the window (default `1h`).

It reports `down` when nothing is deployed or the URL fails to answer, and `degraded` when the last build failed or 5xx
responses were logged. Otherwise it reports `healthy`.

Secret values are never returned: not env var values, not database connection strings. Destructive tools are marked
`destructiveHint`. What a key can do is decided by the server from the key's role. A key cannot be minted with a higher
role than the key that creates it.

## Deploying Ruby, Rails or any container

`shadw_deploy` works on any repo Shadw can build. For Ruby there is no preset: put a `Dockerfile` at the repository root, with a fully qualified `FROM` (`docker.io/library/ruby:3.3-slim`) and the port in `EXPOSE`. The recipe, a working Rails Dockerfile and its limits are in [`docs/ruby-and-containers.md`](docs/ruby-and-containers.md). That behaviour comes from reading Shadw's source; the Dockerfile has not yet been built or deployed on Shadw.

## Development

The server is the npm package in [`server/`](server/); run its tests from there.

```bash
cd server && npm test
```

The tests run the real MCP client against the server over an in-memory transport, and a local mock of the Shadw API
stands in for the real one. They never call the live API.

## Site

The project site lives in [`site/`](site/) (live address once deployed: `https://shadw-mcp.shadw.app/`). It has eight
pages: the landing, setup, keys, deploy, health, rollback, tools and 404.

[`_src/build.mjs`](_src/build.mjs) generates every page from `server/src/tools.js`, `server/src/client.js` and `server/src/cli.js`, so the
site cannot list a tool, figure or default the server does not have. Each number it prints is recorded with its
procedure in `site/facts.json`. Each sentence about behaviour links to the line it describes, and the build fails if
that line is gone.

```bash
node _src/build.mjs
```

```bash
node _src/measure.mjs
```

The second command renders every page in headless Chrome. It checks the first screen, overflow, contrast and target
sizes, and writes the social card.

The repository root holds only the static site, so Shadw and Vercel serve `site/` as static files. A root `package.json` with a `start` script would send Shadw's framework detector down its Node lane, which is why the server lives in `server/`. The site is deploy-ready for Vercel and Shadw: a root `vercel.json` (`"framework": null`, output `site`), a
`site/vercel.json`, and a root `index.html` that redirects. The design process is recorded in
[`DESIGN-LOG.md`](DESIGN-LOG.md).
