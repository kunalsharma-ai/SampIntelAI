# Container stack (Docker Compose)

```
 internet ── edge proxy (NPM / Traefik) ──(publicweb)── samp-intel-ai (NGINX) ──(web)── web:3100  (Next.js)
             TLS, domains                               gateway         └──(api)── api:4100  (NestJS) ──(postgres)── postgres:5432
                                                                                              ├──(redis)──── redis:6379
                                                                                              └──(api-egress)── AI providers
 migrate ──(postgres)── postgres            (runs once per `up`)
```

| File | Use |
|---|---|
| `docker-compose.yml` | Builds and runs the stack. Every service has `image: registry.sampledge.com/samp-intel-ai/<service>:1.0.0` and a `build:` section. |
| `docker-compose.prod.yml` | The same file without any `build:` section: a server only pulls images. CI checks the two stay identical apart from `build:`. |
| `docker-compose.dev.yml` | Local development only: Postgres and Redis on `127.0.0.1` for `pnpm dev`. |
| `environment/<service>.env` | Settings for each service. Copy each `environment/<service>.env.example`. The real files are git-ignored. |
| `docker/<service>/` | Thin images: `postgres` and `redis` (official images, pinned) and the `samp-intel-ai` gateway (NGINX with `default.conf` baked in). `api`, `migrate` and `web` build from `apps/*/Dockerfile`. |

## Rules the files follow

- **No service publishes a port**, the gateway included. Nothing is reachable from the host or the internet except
  through `publicweb`.
- **One internal network per service, named after it** (`internal: true`, no route out). A service joins the network
  of each service it talks to: `postgres` ← migrate, api; `redis` ← api; `api` ← web, samp-intel-ai;
  `web` ← samp-intel-ai. Compose names them `samp-intel-ai_<service>`.
- **Only the API reaches the internet**, through `api-egress`, for the AI providers tenants add. Postgres, Redis,
  migrate, web and the gateway have no internet access.
- **`samp-intel-ai` is the only container on `publicweb`.** `publicweb` is `external: true`; this stack never creates,
  changes or removes it. The gateway sends `/api/` to the API and everything else to the web app, and answers 404 for
  `/api/v1/metrics` (Prometheus scrapes `http://api:4100/api/v1/metrics` on the `api` network instead). It reaches
  them by the aliases `samp-intel-ai-api` and `samp-intel-ai-web`, so a short name like `api` on `publicweb` from
  another stack can never be picked up.

## Build and push (from a checkout)

```sh
for f in environment/*.env.example; do cp -n "$f" "${f%.example}"; done   # then fill every CHANGE-ME
docker compose build
docker login registry.sampledge.com
docker compose push
```

## Run on a server

The server needs `docker-compose.prod.yml` and the `environment/` folder, not the source.

```sh
docker network create publicweb             # once, only if the edge proxy's stack has not created it
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

`migrate` applies the migrations and then creates (or updates the password of) the `si_api` login role from
`SI_API_DB_PASSWORD` and grants it `si_app`, so there is no manual psql step. The API connects as `si_api`, so
row-level security applies. Keep the passwords in step across files:

| Value | Files |
|---|---|
| Postgres owner password | `postgres.env` `POSTGRES_PASSWORD`, `migrate.env` and `api.env` `DATABASE_ADMIN_URL` |
| `si_api` password | `migrate.env` `SI_API_DB_PASSWORD`, `api.env` `DATABASE_URL` |

In the edge proxy, forward the domain to `http://samp-intel-ai:80` and send `X-Forwarded-Proto: https`. The API runs
with `TRUST_PROXY_HOPS=2` (edge proxy + gateway), so sign-in throttling and session records use the real client
address. Change it if a hop is added or removed.

## First admin, password reset

```sh
docker compose -f docker-compose.prod.yml exec -it api node dist/scripts/create-tenant.js \
  --slug <workspace> --name "<Company>" --admin-email <e-mail> --admin-name "<Your Name>"
# asks for the password twice without echo (or uses SI_ADMIN_PASSWORD from api.env when set); add --super-admin if needed

docker compose -f docker-compose.prod.yml exec -it api node dist/scripts/reset-password.js \
  --tenant <workspace> --email <e-mail> [--reset-mfa]
# sets a new password, clears the sign-in lock, ends the user's sessions; --reset-mfa removes the authenticator
```

Sign in over https only: in production the session cookie is `Secure`, so plain `http://` sign-in cannot keep it.

## Checked (2026-12-04, Docker 29.9.3)

From a throwaway container on `publicweb` only, playing the edge proxy:

| Check | Result |
|---|---|
| `GET /login`, `/` | 200 from web, with HSTS and the nonce CSP |
| `GET /api/v1/health`, `/api/v1/health/ready` | 200 from the API |
| `GET /api/v1/metrics` | 404 at the gateway |
| `api`, `web`, `postgres`, `redis`, `samp-intel-ai-api`, `samp-intel-ai-web` | not resolvable from publicweb |
| From web | reaches `api`; `postgres`, `redis` not resolvable; no internet |
| From postgres | no DNS or internet |
| From api | outbound https connects (via `api-egress`) |
| `create-tenant.js` and `reset-password.js` through `exec -it` | password asked twice, tenant created, reset done |
| Sign-in through the gateway | 200 and `si_session` cookie; 12 bad tries from client A gave 10 × 403 then 429, client B was not throttled |
| `migrate` run twice | `si_api` created, then updated |

`docker ps` showed no published ports.
