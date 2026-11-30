# Congelator

AI-powered freezer management assistant for households.

Congelator aims to make freezer inventory easier to maintain, reduce food waste, and help households plan meals using what they already have. Users will be able to manage stock manually or through natural-language conversations.

**Status:** The foundation includes a NestJS API, a React web app, and workspace quality checks. The capabilities below are planned.

## Planned capabilities

- Shared household inventories and configurable freezer locations.
- Product lots, packaging, quantities and auditable stock movements.
- Conversational stock management with clarification, confirmation and undo.
- Preservation reminders and meal suggestions based on actual inventory.
- Mobile-first progressive web app, initially in French.

## Technical direction

| Area | Planned technology |
| --- | --- |
| Monorepo | pnpm, Nx, strict TypeScript |
| Backend | NestJS, DDD, hexagonal architecture, CQRS |
| Frontend | React, Vite, TanStack, Tailwind CSS, shadcn/ui |
| Persistence | PostgreSQL, MikroORM, row-level security |
| Authentication | Better Auth |
| AI | OpenAI Agents SDK, application-owned conversation memory |
| Background jobs | Redis, BullMQ, dedicated worker |
| Quality | Vitest, Testcontainers, Playwright, AI evaluations |
| Operations | Docker Compose, GitHub Actions, OpenTelemetry |

Business rules and authorization remain deterministic and independent of the language model. Infrastructure and dependencies will be introduced incrementally.

## Documentation

The initial design documents were written in French. New public documentation is written in English.

- [Product specification](docs/PRODUCT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Architecture decision records](docs/adr/README.md)
- [Domain model](docs/DATA_MODEL.md)
- [AI design](docs/AI.md)
- [Testing strategy](docs/TESTING.md)
- [Infrastructure](docs/INFRASTRUCTURE.md)
- [Security and observability](docs/SECURITY.md)
- [Roadmap](docs/ROADMAP.md)

## Development

From the repository root, use nvm and install the package manager pinned in `package.json`.

```sh
nvm install
nvm use
pnpm_version=$(node -p 'require("./package.json").packageManager.split("@")[1]')
npm install --global --ignore-scripts "pnpm@$pnpm_version"
test "$(node --version)" = "v$(cat .nvmrc)" &&
  test "$(pnpm --version)" = "$pnpm_version" &&
  pnpm install --frozen-lockfile
```

Run either application from the repository root. Use separate terminals with `nvm use` to run both at once.

```sh
pnpm exec nx serve @congelator/api
```

```sh
pnpm exec nx serve @congelator/web
```

- `http://127.0.0.1:3000/api` returns `{"service":"congelator"}`. The API compiles into `apps/api/dist-dev` before starting and recompiles and restarts when its source changes.
- `http://127.0.0.1:5173/` shows the Congelator heading and can run independently.

Run the same quality checks as CI.

```sh
pnpm exec nx run-many -t lint typecheck test build --skip-nx-cache
```

The API build emits `apps/api/dist/main.js`, which you can run with `node apps/api/dist/main.js` from the repository root. Set `CONGELATOR_API_PORT` to override the default loopback port of 3000. The web build emits static files in `dist/apps/web` in production mode. Nx caches both builds locally. Lint, type checking and tests run on every invocation.

See the [BOOT-001 validation report](docs/BOOT-001.md) for the cold installation and runtime checks.

See the [contribution guide](CONTRIBUTING.md) for the development workflow, [AGENTS.md](AGENTS.md) for coding-agent rules, and the [bootstrap prompt](docs/PROMPT_BOOTSTRAP.md) for the ticket scope.

This project uses AI-assisted development with human review, explicit architectural decisions and automated verification.

No production credentials, deployment-specific configuration or real user data belong in this repository.
