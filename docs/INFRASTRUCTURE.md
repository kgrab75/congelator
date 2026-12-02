# Infrastructure et exploitation — Congelator

## Décision

Production initiale auto-hébergée sur un serveur existant, Docker Compose et Nginx ; pas de VPS obligatoire à V1.0. Capacité, exposition réseau et sauvegardes non vérifiées : autoriser production extérieure uniquement après audit et validation. Les autres services de l’hôte doivent rester isolés et disponibles. VPS européen ou cloud lorsque mesures ou risque l’exigent, pas selon nombre arbitraire d’utilisateurs.

## Nommage

Projet Compose : `congelator`. Images : `congelator-web`, `congelator-api`, `congelator-worker` (préfixées par le registre et le propriétaire réels au moment de publier). Base PostgreSQL : `congelator`, isolée par environnement.

See [product questions](PRODUCT.md#product-and-operational-questions) for public domain name availability.

## Local et déploiement

Local : Node/pnpm/Nx et hot reload ; Compose pour PostgreSQL, Redis quand requis, Mailpit ; monitoring optionnel. Mode full Compose reproductible. Prod : web statique Nginx, API, worker, PostgreSQL, Redis ; réseaux/volumes/secrets propres à l’application, quotas ressources, log rotation, redémarrage contrôlé, healthchecks. Nginx existant route `/`, `/api`, `/api/auth` sur même origine HTTPS ; SSE sans buffering et timeouts adaptés. Ne publier aucun port DB/Redis ; accès web via réseau privé ou port loopback selon topologie réelle. Vérifier pare-feu Docker et accès depuis Internet. Administration via réseau de confiance/VPN, SSH clés ; isolation LAN et aucun socket Docker monté dans les apps.

### PostgreSQL proof of concept

The repository pins PostgreSQL `18.7-bookworm` in [Compose](../compose.yaml) and Testcontainers. PostgreSQL 18.7 is a supported maintenance release. The POC pins MikroORM `7.2.13`, `@mikro-orm/migrations` `7.2.13`, Testcontainers PostgreSQL `12.2.2`, and node-postgres `8.23.1`. The underlying `testcontainers` package requires Node `>=22.22.0`, and MikroORM requires `>=22.17.0`. Both run with the pinned Node `24.22.3`. pnpm keeps strict peer checks, minimum release age, isolated linking, and explicit dependency build-script approvals. [PostgreSQL version policy](https://www.postgresql.org/support/versioning/) · [MikroORM migrations](https://mikro-orm.io/docs/migrations) · [Testcontainers PostgreSQL](https://node.testcontainers.org/modules/postgresql/)

From the repository root, copy `.env.example` to the ignored `.env` and replace the three example passwords with distinct values. Use Compose single quotes to preserve literal dollar signs, spaces, and comment characters in the file. Compose gives exported shell values precedence over file values. For a different file, export `COMPOSE_ENV_FILES` before running both commands. Use the same Compose settings and shell overrides for startup and migration.

```sh
docker compose up -d --wait
NX_LOAD_DOT_ENV_FILES=false pnpm exec nx run @congelator/api:db-migrate
```

Setting `NX_LOAD_DOT_ENV_FILES=false` before Nx starts leaves Compose in charge of environment resolution. The migration runner captures the rendered Compose configuration privately, decodes its dollar escaping, and supplies the resolved password and port directly to MikroORM. [Compose interpolation and precedence](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)

Compose validates passwords before PostgreSQL initialization. Its healthcheck uses SCRAM authentication over TCP for both restricted roles and checks the bootstrap marker written in the same transaction as role and schema setup. This check succeeds on a complete bootstrap before any application migration runs.

If PostgreSQL exits during initialization or stays unhealthy after a restart, stop the service with `docker compose stop postgres`. Use `docker compose logs postgres` to identify the initialization or authentication error and verify the Compose project, volume, and environment settings. Correct configuration errors and retry. For incomplete initialization, preserve any needed data and start the POC on a fresh volume, for example with a new `COMPOSE_PROJECT_NAME`. If the old volume is confirmed disposable and you want to remove it, identify its exact name with `docker compose volumes`, detach the service with `docker compose down`, and explicitly remove only that named volume. The bootstrap script runs on empty data directories. Recovery for a volume containing needed data requires a separate restore decision.

Run `node --test apps/api/test/database-compose.mjs` to exercise the local workflow and restart failures on disposable named volumes.

Validation on Compose 5.7.0 and Node 24.22.3 passed for both a single-quoted password in the environment file and an exported shell override. Each fresh database became healthy before migration. The migrator applied one migration on the first run and zero on the second. When an injected initialization error left roles missing or left valid roles without the marker, both restarted databases accepted TCP connections but stayed unhealthy on the original volumes. Incorrect passwords for either role also kept the initialized service unhealthy. The wrong migration password returned SQLSTATE `28P01` without revealing the password.

`pnpm exec nx run @congelator/api:test-integration` always starts a disposable PostgreSQL Testcontainer, seeds both tenant rows using the runtime login, applies the migration separately using the migrator login, and removes the container and volume at completion. Nx caching is disabled for integration tests and migration execution. Tests do not read the developer's database URL or Compose port.

The POC uses the minimal `app.tenant_probe` table and `app.household_id` transaction-local setting. That custom PostgreSQL setting is not an authenticated tenant identity. This POC does not verify authentication or membership and does not integrate a connection pool. Only trusted server-side code may select the transaction context after it verifies identity and household membership in the later BOOT-003 work.

### Authentication and local email

For local development, copy the authentication settings from [the example](../.env.example) into the ignored `.env`. Generate the authentication secret with a cryptographically secure generator and percent-encode the runtime password in the database URL. Set the approved addresses explicitly. An empty list denies enrollment. To configure Google, supply both credentials and register the exact same-origin `/api/auth/callback/google` redirect URI.

The optional V0.3 text assistant requires `CONGELATOR_AI_API_KEY`; `CONGELATOR_AI_FAST_MODEL` selects its economical model profile. Keep the key in the ignored runtime environment and never expose it to the browser. Without a configured key, the assistant endpoint reports unavailable while manual inventory features remain usable.

```sh
docker compose --profile mail up -d --wait postgres mailpit
NX_LOAD_DOT_ENV_FILES=false pnpm exec nx run @congelator/api:db-migrate-auth
NX_LOAD_DOT_ENV_FILES=false pnpm exec nx run @congelator/api:db-migrate-households
pnpm exec nx run @congelator/api:build
node --env-file=.env apps/api/dist/main.js
```

Mailpit listens on loopback only. Its default SMTP and web UI ports are 1025 and 8025. The auth migration creates the schema with the local bootstrap login, then applies the versioned tables and grants with the migration login. Existing PostgreSQL volumes can apply it in place. The normal API uses the runtime login and never applies migrations at startup. With no authentication settings the existing base API starts without auth routes. A partial authentication configuration fails at startup.

Run the household migration after the auth migration because memberships reference Better Auth users. The household migration uses the migration login and keeps a separate migration history.

For private enrollment, call `/api/auth/sign-up/email` with the approved email, a display name and a disposable placeholder that satisfies the password field. The server discards the placeholder. Follow the verification email and request a password setup link through `/api/auth/request-password-reset`, with the same-origin `redirectTo` for the reset screen. The mailbox owner chooses the first usable password through `/api/auth/reset-password`. The web app provides this flow through its private enrollment and password reset screens.

Production auth requires an HTTPS origin and TLS-protected SMTP. Only enable `CONGELATOR_AUTH_TRUST_LOOPBACK_PROXY=true` when the loopback proxy is the sole ingress and overwrites `X-Forwarded-For` with the verified client address. Otherwise rate limiting uses the directly connected peer. Exclude auth headers, bodies, and token-bearing auth URLs from proxy and application logs. Select and validate the external mail provider before the first deployment that requires external mail.

Serve the web build and API at the same origin. Forward `/api` and its descendants to the API before the static route fallback. Serve `index.html` for client-side routes such as `/households/…` and `/reset-password`, and serve `sw.js` with revalidation. The service worker precaches the static shell and leaves API traffic on the network. The Vite development server proxies API calls to the default loopback API port. Configure the local auth origin to the address used by the browser.

### V0.1 API observability

The API writes Pino JSON to stdout. The `api.listening` event includes the bound loopback port. Each response includes a server-generated `X-Request-Id` for matching the `http.request` completion record. That record includes the method, registered route template, response status when available, duration and outcome. Better Auth uses a single route template for its dispatcher.

- `GET /api/health` returns `200 {"status":"ok"}` while the HTTP process responds.
- `GET /api/ready` returns `200 {"status":"ready"}` in standalone mode. With authentication configured, readiness verifies access to the auth schema as the PostgreSQL runtime role. The HTTP probe waits up to one second and returns `503 {"status":"unavailable"}` on failure or timeout. A transaction-local PostgreSQL deadline also bounds the statement at the server. Both probes send `Cache-Control: no-store`.

Set `CONGELATOR_OTLP_TRACES_URL` to an explicit OTLP HTTP/JSON traces endpoint including its path, typically `/v1/traces`. Use HTTPS for a remote collector or HTTP on loopback. Omitting the variable leaves trace export disabled. The API emits one server span per request and includes its trace ID in the corresponding Pino record when tracing is enabled. Collector requests use content headers supplied by the transport and exclude ambient OTLP credential headers. Keep the collector on trusted infrastructure and apply the proxy log exclusions above.

## CI/CD

GitHub Actions : PR (contrôles TESTING), merge, build Docker multi-stage reproductible, images non-root, scan, GHCR avec SHA/version/digest, SBOM si disponible. Build once deploy many ; staging si disponible puis production approuvée ; si staging absent, tests éphémères et validation explicite. Secrets distincts et tokens minimaux ; pas d’exposition SSH additionnelle non nécessaire. Ansible progressivement pour config Linux ; OpenTofu seulement pour ressources provisionnées, état protégé. Traefik facultatif après migration. Pas de Kubernetes par défaut.

Déploiement : sauvegarde vérifiée, pull digest, tâche migration unique (rôle distinct), déploiement, health/smoke tests. Expand/contract pour compatibilité rolling/rollback. Redéployer digest précédent seulement si schéma compatible. Ne pas restaurer une base en écrasant des données récentes sans décision d’incident.

## Sauvegarde et reprise

PostgreSQL sauvegardes chiffrées hors machine, rétention à définir, restauration régulièrement testée ; PITR avant production publique si nécessaire pour RPO. Redis AOF/snapshots adaptés, politique noeviction pour file, et réconciliation des jobs critiques depuis état PostgreSQL/outbox. Sauvegarder config/secrets de manière séparée ; documenter restauration et rotation. RPO 1h/RTO 4h proposés pour public : à mesurer et financer, pas SLA. Surveillance externe indispensable pour détecter indisponibilité de la connexion domestique.

## Check avant ouverture

Mesurer CPU/RAM/disque/réseau sous charge combinée ; tester interruption/reboot, restauration, TLS, firewall, RLS, logs, quotas et disponibilité du mode manuel. Vérifier exposition IPv4/IPv6, NAT/CGNAT et DNS ; isoler staging et production (données/secrets). Ouvrir sur invitation d’abord, et réévaluer risque avant inscription publique. Migration VPS si saturation, indisponibilité, besoin d’isolation physique, exigences de données ou de service. Aucun prix hébergeur vérifié ni matériel audité.
