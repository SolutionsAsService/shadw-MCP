# Deploying a Ruby (Rails) app, or any container, with shadw-MCP

`shadw_deploy` does not care what language the repo is in. It sends the repository to Shadw, and Shadw decides how to build it. For Ruby that means a **`Dockerfile` at the repository root**: Shadw has no Ruby preset, so a Gemfile alone is not enough.

Status: written from reading Shadw's source (`crates/hive-cloud/src/git.rs` in [dywongcloud/shadow](https://github.com/dywongcloud/shadow)) while building [ReverseGeo](https://github.com/SolutionsAsService/ReverseGeo), a Rails app. The Dockerfile below runs the app in a local Rails boot, but **its image has not yet been built or deployed on Shadw**. Treat the Shadw-side behaviour as what the source says, not as a recorded run, until that is done.

## What Shadw does with a Dockerfile

- A repository with a `Dockerfile` (or `Containerfile`) at its root is built on the host with podman and run as a container.
- The port the app listens on comes from `EXPOSE` or `ENV PORT` in the Dockerfile.
- The `Dockerfile` is looked for before `fluid.json` and the static/Node presets.
- Podman runs with `short-name-mode=enforcing`, so every `FROM` must be fully qualified: `docker.io/library/ruby:3.3-slim`, never `ruby:3.3-slim`.

## The recipe

1. Put a `Dockerfile` and a `.dockerignore` at the repo root. If the app lives in a subfolder (as `web/` does in ReverseGeo), `COPY` the whole repo and `WORKDIR` into the folder.
2. Install the native libraries your gems need with `apt-get` (ReverseGeo needs `libgeos-dev`, plus `build-essential` and `libyaml-dev` to compile gems).
3. Precompile assets at build time and bind to `0.0.0.0` on `$PORT`.
4. Serve static files from Rails (`RAILS_SERVE_STATIC_FILES=1`), because there is no nginx in front.
5. Give production a secret that needs no committed credentials: `secret_key_base = ENV.fetch("SECRET_KEY_BASE") { SecureRandom.hex(64) }` boots without a master key. Set a real `SECRET_KEY_BASE` with `shadw_set_env_var` if you need sessions or signed cookies to survive restarts.
6. Behind Shadw's TLS edge, leave `assume_ssl` on and make `force_ssl` switchable, so a local `docker run` over plain HTTP still answers.
7. Run as a non-root user, add a `HEALTHCHECK` on `/up`, and keep memory modest (ReverseGeo boots in about 100 MB).

```dockerfile
FROM docker.io/library/ruby:3.3-slim

RUN apt-get update -qq \
 && apt-get install -y --no-install-recommends build-essential libgeos-dev libyaml-dev curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . /app
WORKDIR /app/web

ENV RAILS_ENV=production \
    RAILS_LOG_TO_STDOUT=1 \
    RAILS_SERVE_STATIC_FILES=1 \
    BUNDLE_WITHOUT="development:test" \
    PORT=3000
RUN bundle install --jobs 4 \
 && SECRET_KEY_BASE=precompile bin/rails assets:precompile \
 && useradd --system --no-create-home rails \
 && chown -R rails /app/web/log /app/web/tmp

USER rails
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD curl -fsS "http://127.0.0.1:${PORT}/up" || exit 1
CMD ["sh", "-c", "exec bin/rails server -b 0.0.0.0 -p ${PORT}"]
```

Drop the `libgeos-dev` package and the `/app` + `WORKDIR /app/web` lines if your gems need no native library and the app is at the repo root.

## Deploy it from an agent

With `SHADW_ENABLE_WRITES=1`:

```
shadw_check_project_name(project="reversegeo")
shadw_deploy(repo_url="https://github.com/SolutionsAsService/ReverseGeo", project="reversegeo")        # preview, sends nothing
shadw_deploy(repo_url="https://github.com/SolutionsAsService/ReverseGeo", project="reversegeo", confirm=true)
shadw_project_health(project="reversegeo")
```

`shadw_build_status` follows a long image build (a Rails image build takes longer than a static site); raise `timeout_seconds` if the default wait ends before it does. `shadw_project_health` then reads the production URL live, so a container that builds but never listens shows as `down`.

## Do not use the static recipe

A static Shadw site needs `vercel.json`, `fluid.json`, a root redirect and `.vercelignore`. A Rails app needs none of them, and a root `package.json` with a `start` script sends Shadw's detector down the Node lane. For a Ruby app, the `Dockerfile` is the whole configuration.

## Limits to know

- A Rails app needs a server, so it costs a running container, unlike a static site.
- A native library (here GEOS) must be installable by `apt-get` in the base image.
- Shadw may set its own memory limit for container deploys; this has not been checked.
- Container state is not persistent unless you attach a database (`shadw_create_database`); do not write user data to the container disk.
