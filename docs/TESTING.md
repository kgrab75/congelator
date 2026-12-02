# Quality Engineering et TDD pragmatique

TDD sur invariants et use cases complexes : red vérifié, green, refactor, lint/typecheck. Ne jamais désactiver un test, affaiblir une assertion ou modifier les critères pour faire passer la CI. Tests orientés comportements, horloges/identifiants contrôlés, fakes de ports réutilisables.

| Niveau | Outils et critères |
|---|---|
| Domain | Vitest pur ; fast-check conservation de quantité, conversions, cycles, non-négativité |
| Application | Vitest + fakes ; autorisations, ambiguïtés, idempotence, historique, allocation |
| Integration | Testcontainers PostgreSQL/Redis ; migrations, rollback, verrous, Outbox, RLS vrai rôle runtime |
| HTTP | Supertest ; sessions, erreurs, CSRF, accès refusés, contrats |
| UI | Testing Library, Storybook, MSW, axe-core ; comportements, états, clavier |
| E2E | Playwright Chromium/Firefox/WebKit ; vrais appareils PWA et voix en complément |
| Architecture | Nx + ESLint, imports externes interdits, cycles, génération API fraîche |
| IA | tools et orchestrateur fake en CI ; dataset réel versionné, budget et résultats métier |
| Avancé | StrykerJS progressif sur Inventory ; k6 avant ouverture publique |

BOOT-002 runs its PostgreSQL integration suite in a disposable Testcontainers container using the same pinned PostgreSQL image as Compose. The suite applies migrations as the migration login, seeds and exercises tenant rows as the runtime login, and checks actual errors and affected-row counts. Nx caching is disabled for this suite and for local migration execution. The suite never connects to the developer's persistent database.

Run `pnpm exec nx run @congelator/api:test-auth-poc` to reproduce [BOOT-003](https://github.com/kgrab75/congelator/issues/6). The uncached suite runs in Quality CI with Node 24.22.3 and pnpm 12.23.0. It uses Better Auth 1.7.29, NestJS 12.6.3, Vitest 5.1.2 with SWC 1.16.22 and unplugin-swc 2.0.0, NestJS Swagger 12.1.3, Orval 8.50.0, and the BOOT-002 PostgreSQL image and roles.

The POC runs in the test entry point. It uses a loopback HTTP listener with one trusted origin and a disposable database. Auth tables are initialized in a separate schema under the migration role. Two synthetic users sign in through the Better Auth handler, which is mounted before Nest's JSON parser. The suite verifies the session cookie's `Secure`, `HttpOnly`, and `SameSite=Lax` attributes and forwards it explicitly as an HTTP test client. Browser cookie handling over HTTPS remains outside this check. Origin checks are enabled explicitly because Better Auth skips them by default under test.

The server maps opaque session user IDs to fixture households before setting a transaction-local tenant context under `congelator_runtime`. HTTP requests alternate between two households with a one-connection pool, and tests confirm the PostgreSQL backend PID is reused across commit and rollback with no residual context. A synchronized test holds the connection while the other household waits and verifies both results after the connection is released. The same Nest application emits an OpenAPI document for the protected probe. A generated Orval Fetch client is type-checked in a temporary directory.

The fixture disables account linking and uses no OAuth provider. Better Auth supports implicit matching on verified provider email and explicit linking from an authenticated session. Enrollment, verified-email matching, and the production linking flow remain decisions for [AUTH-001](https://github.com/kgrab75/congelator/issues/7). The fixture map demonstrates the session-to-tenant boundary ahead of the persisted membership policy in [HH-001](https://github.com/kgrab75/congelator/issues/8).

Run `pnpm exec nx run @congelator/api:test-auth` for [AUTH-001](https://github.com/kgrab75/congelator/issues/7). Quality CI applies the dedicated auth migration to a disposable PostgreSQL instance and exercises the normal Nest app factory with fake mail delivery and synthetic signed responses from the configured Google provider. The suite covers private enrollment, verification, cookie attributes, origin refusal, expiry and revocation, password reset and replay, rate limiting, and explicit linking. Real Google credentials and a production email provider are independent deployment checks.

Run `pnpm exec nx run @congelator/api:test-households` for [HH-001](https://github.com/kgrab75/congelator/issues/8). Quality CI applies the auth and household migrations to disposable PostgreSQL and starts the compiled API. Synthetic users sign in through Better Auth. The suite exercises household creation, membership-scoped reads, forbidden origins and unauthenticated requests. Direct tests under the runtime role verify forced RLS, reuse of a connection without residual actor context, and rollback of household creation when the owner insert fails.

The same suite exercises [HH-002](https://github.com/kgrab75/congelator/issues/9) through the compiled API. It verifies owner-only issuance, digest-only storage, verified identity, expiry, replacement, replay and cross-household isolation. It checks the persisted acceptance timestamp after success and forces that database update to fail to verify membership rollback. A competing acceptance runs through HTTP while another runtime transaction holds the invitation lock. The test observes the database lock wait before committing the first acceptance and checks that only one membership exists.

For [HH-003](https://github.com/kgrab75/congelator/issues/10), the suite verifies role changes, cross-household denial, runtime permissions and rollback when promotion fails after demotion. It holds a transfer open, observes a competing transfer and an invitation wait for its lock, then confirms both requests are refused after the original owner loses the role. A separate runtime transaction with a `REPEATABLE READ` snapshot taken before the transfer also waits and then fails with a serialization error.

For [HH-004](https://github.com/kgrab75/congelator/issues/11), the suite reuses session cookies after removal, departure and confirmed deletion to verify revocation and access to other households. It checks confirmation expiry, replacement, ownership changes, replay and transaction rollback. Observed PostgreSQL lock waits cover invitation redemption during removal and confirmation during transfer. An invitation fixture changed while a request waits must still match the household whose lock the request acquires.

For [FZ-001](https://github.com/kgrab75/congelator/issues/12), unit tests exercise the structural rules before writes, including cycles, foreign parents and leaf-only removal. The PostgreSQL suite tests the four starter layouts, the permanent root, nested location edits and leaf removal. It checks isolation and waiting writes after membership revocation, actual runtime-role and constraint denials, and preservation of the hierarchy when two moves would create a cycle. A failed starter insert rolls back creation. Confirmed household deletion removes only that household's equipment.

For [UI-001](https://github.com/kgrab75/congelator/issues/13), run `pnpm exec nx run @congelator/web:test-browser` with Docker and the Playwright Chromium runtime installed. The fixture runs the compiled API and production web bundle on one loopback origin using a disposable PostgreSQL instance and an in-memory mailbox. The tests exercise private enrollment, account isolation across tabs, household permissions, confirmed deletion, freezer locations, keyboard navigation, accessibility checks, Chromium installability and the static-only service-worker cache. Run `pnpm exec nx run @congelator/web:build-stories` for component stories and `pnpm exec nx run @congelator/api:api-contract-check` to verify the generated client. To regenerate that client after a contract change, use `pnpm exec nx run @congelator/api:api-contract`.

For [OBS-001](https://github.com/kgrab75/congelator/issues/14), the API test suite checks request IDs, JSON logs, OTLP HTTP/JSON export to a disposable loopback receiver, probe responses and redaction using synthetic values. The household integration suite holds a lock on the disposable PostgreSQL auth table to verify that readiness returns 503, liveness stays up, and readiness recovers after the lock is released.

## SEC-001 integrated V0.1 verification

[SEC-001](https://github.com/kgrab75/congelator/issues/15) exercises the delivered V0.1 flows together. The [baseline Quality run on main](https://github.com/kgrab75/congelator/actions/runs/46630442785) passed on `b842c8717d17cb374e9535d207b73e5f4917a1c3`, before the integrated Compose startup test was added.

Run from the repository root with the pinned Node and pnpm versions, Docker, and Playwright's Chromium runtime.

| Exit criterion | Verification |
|---|---|
| Reproducible startup and observability | `node --test apps/api/test/database-compose.mjs` uses the daemon at `unix:///var/run/docker.sock` for the whole fixture, including cleanup. It applies and repeats the auth and household migrations against fresh Compose PostgreSQL, builds and launches the compiled API under `congelator_runtime`, and correlates liveness, readiness and a denied HTTP request with Pino records. The API unit suite separately verifies real OTLP delivery to a loopback receiver and rejection of ambient exporter credential headers. |
| PostgreSQL runtime isolation and pooled context | `pnpm exec nx run-many -t test-integration test-auth-poc --skip-nx-cache` checks runtime grants and RLS, and alternates authenticated requests across two households using a one-connection pool in the POC. The production-schema household suite verifies that a reused runtime connection has no residual actor after commit or rollback. |
| Account and household authorization | `pnpm exec nx run-many -t test-auth test-households --skip-nx-cache` exercises the HTTP API and real PostgreSQL with synthetic owners, members and nonmembers. It verifies removal, departure and confirmed deletion using existing cookies, continued access to another eligible household, and rejection of a freezer edit waiting on a simultaneous revocation. |
| Browser journeys and PWA | `pnpm exec nx run @congelator/web:test-browser --skip-nx-cache` exercises private enrollment, sign-in, recovery, account and household switching, invitation, transfer, removal, departure, confirmed deletion and nested freezer locations. It checks access loss with a delayed response, Chromium installability and exclusion of private API data from the service-worker cache. |

See the [SEC-001 local run record](#sec-001-local-run-record) for the observed results and the identity of the test code used for that execution.

The fixtures use disposable databases, synthetic accounts, a local mail stub and simulated Google responses. Production deployment, live provider verification and the public-release audit have separate gates.

Record the reviewed PR's Quality run and the Quality run for its merged commit in the delivery record. Keep the V0.1 exit issue open while any required check fails or its result is missing.

### SEC-001 local run record

Run from `2026-12-01T11:45:33Z` to `2026-12-01T11:49:18Z` with Node `24.22.3`, pnpm `12.23.0`, and Docker Compose `5.7.0`. The source was Git base `b842c8717d17cb374e9535d207b73e5f4917a1c3` with [the Compose test fixture](../apps/api/test/database-compose.mjs) at blob `7acaeba4446555b85772729cc2e0818b1eadc564`.

The Compose invocation supplied a nonexistent `DOCKER_CONTEXT`, a loopback TCP placeholder for `DOCKER_HOST`, and unusable TLS settings. All four checks completed against the local Unix socket. The test runner recorded `pass 4` and `fail 0`, including `starts the compiled V0.1 API after Compose migrations and correlates safe runtime probes`.

| Command | Observed result |
|---|---|
| `node --test apps/api/test/database-compose.mjs` | 4 passed, exit 0. |
| `node --test tools/check-build-output.test.mjs` | 11 passed, exit 0. |
| `pnpm exec nx run-many -t test-integration test-auth-poc test-auth --skip-nx-cache` | 11 PostgreSQL, 5 authenticated pool and 10 Better Auth checks passed, exit 0. |
| `pnpm exec nx run-many -t lint typecheck test build test-households api-contract-check build-stories test-browser --skip-nx-cache` | 45 API unit tests, 2 web component tests, 37 household and freezer integration checks, and 4 Chromium journeys passed. Both applications passed lint, type checking and builds. Orval and Storybook passed, exit 0. |

## Cas critiques minimum

```typescript
it('should prevent negative stock');
it('should preserve unknown quantity after partial consumption');
it('should preserve total quantity after moving stock');
it('should prevent concurrent overconsumption');
it('should persist stock state and movement atomically');
it('should not execute the same command twice');
it('should reject an expired confirmation');
it('should revalidate permissions before execution');
it('should prevent cross-tenant references');
it('should not leak tenant context between pooled connections');
it('should not modify stock for a future meal');
it('should not claim success after a failed tool execution');
```

When [the Transactional Outbox is introduced](ARCHITECTURE.md#stock-transactions-and-job-delivery), verify that relevant outbox entries commit or roll back with the corresponding business changes and movements.

Parcours E2E : inscription, foyer, invitation, changement foyer, congélateur, ajout/consommation/déplacement/annulation, historique, assistant ambigu et confirmation, reprise, alertes, repas, suppression compte. Ajouter tests de migration à partir de base vide et version précédente, restauration, worker retries et doublons. IA réelle : données synthétiques, aucune donnée utilisateur, budget limité. Les tests de sécurité backend restent déterministes.

## CI et seuils

PR : lint architecture, typecheck, unit/app, intégration, HTTP, E2E critiques, build, contrôle OpenAPI et scans. Nx affected avec base/head corrects et exécution complète périodique ; tests sécurité critiques indépendants de filtres fragiles. Nightly : suites complètes, multi-navigateurs, évaluations IA selon budget, scans. Release : smoke tests, vérification migrations et sauvegardes, sécurité, charge lorsque pertinent.

Objectifs proposés de couverture branches : domain 95 %, application 90 %, infrastructure/frontend 80 %. Évaluer et ajuster sans masquer régressions. Cibles IA proposées : 95 % intentions/résultats/clarifications, tous les scénarios critiques réussis ; mesurer variance, répétitions, tokens et latence. Ces chiffres ne sont pas des résultats ni une garantie de sécurité. POC Vitest/NestJS décorateurs SWC et Nx avant généralisation.

For CAT-002, the household PostgreSQL suite exercises global search, membership denial, runtime-role grants, forced RLS, private aliases in two households, maintainer correction and deduplication provenance, and repeatable role provisioning. The browser catalog journey searches and links a synthetic global reference in two households and checks that a local name and synonym remain private. The fixture uses synthetic catalog data and a disposable database.
