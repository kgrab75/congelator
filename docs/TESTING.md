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

## INV-007 integrated V0.2 verification

[INV-007](https://github.com/kgrab75/congelator/issues/44) checks the manual inventory journey across the delivered V0.2 slices. The browser test `finds catalog products, retries stock commands and changes selected stock` exercises one product through catalog search, addition, split, move, withdrawal, history, undo and correction in a 1280 × 800 desktop viewport and a 390 × 844 Chromium mobile context using Playwright's Pixel 7 emulation. It checks totals after each relevant transition and runs axe-core on both views. The mobile case is emulated; it is not a physical device or an OS/browser compatibility matrix.

The household PostgreSQL suite uses the runtime role and synthetic identities. `keeps an integrated split, move, withdrawal and undo isolated and idempotent` checks repeated commands, totals and access across two households. `rejects an undo waiting behind a concurrent stock mutation without overwriting it` observes the PostgreSQL lock wait and checks the committed stock and history after the conflict. Existing tests cover runtime grants, forced RLS, revocation, unknown quantities, compensation and migration from earlier schema versions.

The desktop browser journey also switches households after loading inventory, returns to the stocked household, then signs out and signs in as another account in the same browser context. It checks that stock, totals and movement history do not carry over and that the other account cannot open the original household.

The stock list supports case-insensitive search by product name, household synonym or displayed position, and filtering by freezer. Filters affect only the list; product totals cover the whole household. The desktop and emulated mobile journeys check matching and empty search results, freezer filtering and unchanged totals.

### INV-007 local run record

Local verification on 2 December 2026 used Git base `c613937042ae1eb39169bfb3f6452e1761deb40c` with the INV-007 changes in the worktree, Node `24.22.3`, pnpm `12.23.0`, Docker and Playwright Chromium. The fixtures used disposable databases and synthetic accounts. Results below describe this local run; the reviewed PR tree and its CI result are separate evidence.

| Command | Observed result |
|---|---|
| `pnpm exec nx run @congelator/api:test-households` | 73 passed, including the two integrated HTTP/PostgreSQL cases. |
| `pnpm exec nx run @congelator/web:test-browser --skip-nx-cache` | 6 passed, including the desktop and emulated mobile inventory journeys and their accessibility checks. |
| `pnpm exec nx run-many -t test-integration test-auth-poc test-auth -p @congelator/api --skip-nx-cache --parallel=1` | 11 PostgreSQL, 5 authenticated pool and 10 authentication checks passed. |
| `pnpm exec nx run-many -t lint typecheck test build --skip-nx-cache --parallel=2` | Both builds, both lint and type checks, 76 API unit tests and 2 web tests passed on the final uncached run. API lint initially failed on an unused test variable, which was removed before this run. |
| `pnpm exec nx run @congelator/api:api-contract-check --skip-nx-cache` and `pnpm exec nx run @congelator/web:build-stories --skip-nx-cache` | Both passed. |
| `node --test tools/check-build-output.test.mjs` | 11 passed. |
| `node --test apps/api/test/database-compose.mjs` | 4 passed using disposable Compose projects and volumes. |

After the first independent review, `pnpm exec nx run @congelator/api:test-households --skip-nx-cache` passed all 73 tests again. The updated browser suite passed all 6 tests with `pnpm exec playwright test` from `apps/web`, after separately building both applications; direct ESLint on the changed browser test and the web TypeScript check also passed. Two Nx browser launches were interrupted while their API build task appeared stalled, and a third was interrupted before the browser task started.

After the approved addition of stock search and freezer filtering, the web production build, web TypeScript check and ESLint on the changed web files passed. The full direct Playwright suite passed all 6 tests again. Earlier browser runs exposed ambiguous test selectors and a missing wait for freezer creation; the selectors and wait were corrected before the successful run.

These tests do not establish daily pilot use, production deployment readiness, physical-device behavior or a public-release security and accessibility audit. Undo of movements predating snapshot capture remains unavailable; explicit correction of a fully removed position is available as documented in [DATA_MODEL](DATA_MODEL.md). Review findings about an undo button that may be offered for an expired movement, lack of a dedicated undo-versus-mutation race test in INV-006, and reselecting a stale correction form were previously recorded; this gate adds the race test, while the two interface limitations remain. PR-specific CI and post-merge evidence remain pending.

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

For AST-004, run `pnpm exec nx run @congelator/api:test-assistant-pending` against disposable PostgreSQL. The suite checks actor and household isolation, immutable pending payloads, expiry including deferred foreign-key lock waits at commit, version and equivalence conflicts, concurrent confirmation, partial execution and clarification replay. The API unit suite uses a scripted model without paid calls. The household suite also exercises mutations and confirmations through the HTTP controller.


For AST-005, the assistant pending integration suite also exercises durable request claims, immutable plans and command IDs, lost responses, rollback before commit, replay after commit, expiration, household and actor isolation, conversation deletion and session revocation. The assistant web tests cover recovery after reload using opaque session-scoped identifiers. Use disposable PostgreSQL and scripted providers; do not make paid model calls in tests.

For AST-006, the household HTTP suite exercises run creation and duplicate requests, ordered SSE and reconnect, session revocation, connection limits and action endpoints against disposable PostgreSQL. The pending-action suite checks persisted interaction recovery and lease expiry. Web tests cover stream framing, duplicate and invalid events, progressive display, keyboard interaction and recovery identifiers. Run the API and web unit suites, `test-households`, `test-assistant-pending`, the API contract check and the browser suite; use a scripted provider without paid calls.

For AST-007, the household PostgreSQL integration suite exercises preference confirmation and rejection, edit and deletion, owner-only shared management, personal visibility, household isolation and deletion after membership removal. It uses synthetic users and a disposable database.

For AST-008, the assistant dictation component tests simulate recognition events, permission denial, cancellation and cleanup. The browser journeys exercise an injected recognizer and an unavailable API, editable text, keyboard operation and accessibility. These simulations do not establish microphone, network service or physical-device compatibility; verify actual browser support separately before release.

For AST-009, run `pnpm exec nx run @congelator/api:test-assistant-quota` with disposable PostgreSQL. The quota suite exercises concurrent global and user admission, session and household fences, replay, uncertain dispatches, reconciliation, and aggregate alerts. Unit tests use fake models; they make no paid requests. Model selection requires a separate measured evaluation on synthetic cases.

For [AST-011](https://github.com/kgrab75/congelator/issues/80), the API unit and `test-assistant-pending` suites load synthetic utterances by ID from [the assistant regression corpus](../tools/assistant-evaluation-regressions.json). The unit suite asserts intent, quantity and destination extraction across completed, negated, future and approximate statements. The PostgreSQL suite checks household products, positions, movements and the original request receipt, including concurrent replay, clarification, confirmation, revocation and rollback of a newly created reference when its stock addition fails. The suite uses a disposable database and scripted model output. Provider evaluations remain outside ordinary CI and require an approved budget.

## Assistant verification and real-conversation gate

The ordinary Quality workflow runs the assistant unit tests, the PostgreSQL pending-action and quota suites, and the browser suite. The pending-action suite checks stock and audit effects, partial results, confirmation, revocation and recovery using synthetic data; quota tests use a separate disposable database. Component tests cover dictation fallback and stream replay. A browser fixture uses a scripted model and disposable database to exercise dictated input, a disconnected and reattached SSE stream, clarification, confirmation and refusal, stock, preferences, conversation deletion and quota exhaustion. It expires a run lease only after PostgreSQL records provider dispatch and before usage is reconciled: recovery fails closed when the charge is uncertain, and manual inventory remains available. For a committed stock receipt, it holds the original worker before finalization, expires its leases, and verifies that the final answer is absent before recovery. The browser reads the real completed stream snapshot, resumes the original request and verifies the durable answer, one conversation turn and one stock movement. These interruptions simulate persisted crash state rather than killing a process. The HTTP timeout test captures operational logs and exported traces and checks them for synthetic message, stock and provider-error content. These checks are complementary and do not authorize real conversations.

Before enabling real conversations, record evidence for the actual provider account, endpoint, configuration and deployment: applicable provider retention and any contractual settings; response storage settings and their limitations; disabled or redacted sensitive tracing and logs; exclusion of credentials; and the applicable notices and consent. Verify the browser and device dictation matrix and text fallback. Recheck these items when the provider, configuration or applicable requirements change. Do not infer zero provider retention from `store: false`.

Model comparisons require a separately approved budget and synthetic inputs. The existing profile comparison command consumes measured results and makes no provider calls; it cannot establish that the samples or budget were valid. Keep real-provider evaluations outside ordinary CI and report quality, cost, latency, model and prompt versions, and the limitations of the sample. No account-funded comparison is authorized by this document.

For AST-014, the API unit suite checks bounded French correction and undo wording, historical balances and ambiguous or non-actionable statements. The disposable PostgreSQL pending-action suite checks historical correction after later movements, clarification, confirmation and refusal, authorization and revocation, concurrent version conflicts, rollback and idempotent recovery. No provider call is required.

For [AST-015](https://github.com/kgrab75/congelator/issues/85), the API unit suite checks location inventory wording and compares complete and partial counts, explicit absence, compatible units, exact locations, unknown products and lot totals. The disposable PostgreSQL pending-action suite checks preview and refusal, location and catalog ambiguity, stock and audit, membership and session revocation, concurrent stock insertions and revised lots, partial execution, and response loss after commit. The tests use synthetic observations without calling a model provider.

AST-016 exercises food quantities separately from container counts, explicitly equal and uneven distributions, clarification, unknown amounts, lists, and future and negated French formulations. The disposable PostgreSQL pending-action suite checks typed positions and audit, compensation of the whole addition or its split, current membership and session authorization, concurrent recovery, and rollback when a destination disappears before applying a frozen plan. A concurrent destination removal also waits on the first write and fails once the packaged stock occupies the location.
