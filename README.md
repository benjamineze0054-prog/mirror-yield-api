# Mirror Yield API

This repository contains the Mirror Yield API workspace and its related artifacts.

## Workspace map

- `artifacts/api-server` — Express API server.
- `artifacts/mirror-yield-api` — browser dashboard for the API.
- `artifacts/mockup-sandbox` — component preview sandbox.
- `lib/api-spec` — OpenAPI source of truth.
- `lib/api-client-react` and `lib/api-zod` — generated API clients and schemas.
- `lib/db` — Drizzle database schema and configuration.

## Development

Use Node.js 24 and pnpm.

```sh
pnpm install
pnpm --filter @workspace/api-server run dev
```

In a separate terminal, run the dashboard:

```sh
pnpm --filter @workspace/mirror-yield-api run dev
```

Run the workspace typecheck with:

```sh
pnpm run typecheck
```

The API server uses `DATABASE_URL` when connecting to PostgreSQL. Keep credentials in environment secrets; do not commit `.env` files or tokens.
