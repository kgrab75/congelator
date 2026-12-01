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
