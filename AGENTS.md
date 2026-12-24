# Agent Guidelines (`MOHCentral/mohPA-backend`)

## Public Repository
This repository is **PUBLIC** on GitHub. Treat every tracked file, test fixture, and commit message as world-readable:

- Store real secrets (`JWT_SECRET`, `INTERNAL_API_KEY`, `POSTGRES_PASSWORD`, `TURNSTILE_SECRET_KEY`, private keys) only in gitignored `.env` files on the host or CI secrets. Keep `.env.example` strictly placeholder-only.
- Use RFC 5737 test IPs (`198.51.100.x`, `203.0.113.x`) and synthetic credentials in tests and examples; exclude personal paths, personal emails, SSH aliases, and real server secrets.
- Inspect `git status` and `git diff --cached` before committing. If a real secret is ever committed or pushed, rotate it immediately in addition to removing it.

## Protocol & Infrastructure Invariants
- Keep HTTP `:80` `/motd/*` and `/news*` unredirected in `Caddyfile` for the 2004 MOHPA game client; redirect `/api*` and `/ws*` to HTTPS and keep `/internal*` blocked (`404`).
- Keep `PUBLIC_IP` set in `api-service` so UDP query replies from a co-located host server via the Docker bridge gateway pass source validation.
- Keep `Dockerfile.prod` running as non-root `USER node` with `npm ci --omit=dev --ignore-scripts --no-audit`.
