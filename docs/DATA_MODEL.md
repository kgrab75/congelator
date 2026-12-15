# Data model — modèle conceptuel, pas encore DDL

Références : PRODUCT, TA-003 à TA-006, TA-008. Les champs et contraintes ci-dessous sont une proposition détaillée à valider avant migrations.

| Entité | Identité et attributs essentiels |
|---|---|
| Auth User | Identifiant Better Auth opaque ; email, sessions gérés par le fournisseur |
| UserProfile | userId, displayName, locale, timezone |
| Household | id, name, createdAt |
| Membership | householdId, userId, role OWNER/MEMBER, joinedAt ; unicité couple |
| Invitation | id, householdId, email, token hash, expiry, status |
| Freezer | id, householdId, name, templateRef facultatif |
| StorageLocation | id, householdId, freezerId, parentId, name, order ; racine par freezer |
| GlobalProduct | id, name, brand, barcode facultatif, category, provenance, commercial size |
| HouseholdProduct | id, householdId, globalProductId facultatif, name, aliases, category, conversions |
| StockLot | id, householdId, productId, origin, frozenDate, preservation metadata, version |
| StockPosition | id, householdId, lotId, locationId, quantity, packaging facultatif, initialQuantity, openedAt |
| StockMovement | id, householdId, lotId, actor, operation, before/after, source, occurredAt, commandId, reverseOf |
| PreservationRule | id, version, category, conditions, duration, source, type, effective date |
| Conversation | id, householdId, userId, title, createdAt, updatedAt |
| ConversationItem / Message | conversationId, sequence, role/type, payload, timestamp ; décider modèle unique ou projection |
| AssistantRun / ToolExecution | runId, actor scope, state, model/prompt version, idempotency, result, usage |
| PendingAction | id, owner scope, immutable validated payload, state, expiresAt, expected version |
| AssistantRequestJournal | actor, request ID, conversation generation, message digest, attempt fence, frozen plan, receipt and final answer |
| Preference / Habit | scope user/household, type, value, provenance, consent si pertinent |
| Notification / Delivery | householdId, userId, source, channel, state, dedupeKey, scheduledAt |
| Recipe / Favorite | scope, ingredients, instructions, provenance, userId selon visibilité |
| OutboxEvent | id, type, scope, payload, timestamp, attempts, publishedAt |
| UsageLedger | runId, provider, model, actor scope, token usage, rate version, estimated cost |

AST-002 materializes `Conversation` as `app.assistant_conversation`, unique on `(household_id, user_id)`, and its complete transcript turns as `app.assistant_conversation_turn`. Both tables force RLS. Runtime reads are actor-scoped; runtime writes go through narrowly granted functions that verify current membership and serialize against household lifecycle changes. Membership deletion and household deletion cascade to the thread and its history. Run claims use a database-clock lease and a run UUID fence; turn persistence and lease release commit atomically. Before replay, the SDK context verifies the active run and lease, considers at most 12 complete turns, and is bounded by 12,000 serialized UTF-8 bytes as a conservative token upper bound. An extractive summary of user requests older than the retained context or omitted by its item budget is capped at 4,000 serialized bytes, excludes assistant replies and stock facts, and is replayed only as untrusted context.

## Cardinalités et invariants

`Household` has many memberships, freezers, and products. Users can belong to many households. Creating a household and transferring ownership must each preserve exactly one `OWNER` atomically. A partial unique index can prevent two owners. The write path must also guarantee that an owner exists. Test the invariant on success and rollback.

Freezer 1:N locations, une racine ; parent et enfant même freezer et foyer, aucun cycle ; verrouiller/coordonner les mutations de structure ; empêcher suppression si stock présent (y compris sous-arbre concerné) avant réaffectation. GlobalProduct 0..1 pour HouseholdProduct. Catalogue global lisible par utilisateurs autorisés, écriture/modération à définir ; ne jamais publier de données privées par défaut.

HouseholdProduct 1:N StockLot, StockLot 1:N StockPosition, StorageLocation 1:N StockPosition. La quantité restante est dans la position, total calculé par unité compatible ; si quantité inconnue, ne pas afficher un total exact trompeur. Conditionnement individuel facultatif ; quantité initiale distincte du restant. Un déplacement conserve quantité, provenance et conservation. Consommation multi-lots : sélection explicite/clarification si ambiguë ; FEFO pour allocation appropriée selon règles produit, pas de supposition sur lot réellement utilisé.

Quantity : union EXACT/ESTIMATED avec valeur décimale et unité, UNKNOWN sans valeur numérique ; aucune quantité négative, conversions compatibles uniquement, fraction initiale/restante explicite, pas de division par zéro. Quantités en NUMERIC, décimal string dans les contrats. Conservation : DATE pour jour civil, précision et source (étiquette/règle versionnée/utilisateur/inconnue), type DLC/DDM/cible qualité distinct, date de congélation distincte de l’entrée. Aucun chiffre alimentaire inventé.

## Transactions et audit

`StockLot` is the root, and changes go through domain methods. Verify optimistic version checks, explicit locks, or both, and use a stable lock order when multiple lots are involved. Persist current state, append-only movements, and idempotency records in one transaction. When the [Transactional Outbox](ARCHITECTURE.md#stock-transactions-and-job-delivery) is in use, that transaction includes applicable outbox entries. The audit trail is separate from aggregate loading and does not serve as an Event Store. Undo uses a compensating movement, revalidates state, permissions, and the undo window, and prevents repeated undo. Define deletion and anonymization rules that preserve privacy.

## Isolation PostgreSQL

HH-001 stores households and memberships in `app.household` and `app.membership`. Household IDs are PostgreSQL-generated UUIDv7 values. Memberships reference opaque Better Auth user IDs. The runtime role reads both tables under forced RLS scoped to the verified session user, set on the active database transaction. A dedicated database function creates the household and its first `OWNER` in the same transaction. The function takes the household name and uses the transaction's user as owner. A partial unique index prevents a second owner.

The authenticated `POST /api/households` accepts a JSON object with a required nonblank `name`, trims surrounding whitespace, and requires the configured app origin. It returns HTTP 201 and the caller's membership projection with `id`, `name`, `createdAt` and `role`. `GET /api/households` lists those projections for the caller. `GET /api/households/:id` returns the caller's projection or HTTP 404 when the household is inaccessible or missing. All three endpoints require a verified session and return HTTP 401 when it is absent.

HH-002 adds `app.invitation` with a unique row per household and normalized address, a unique code digest, the expiry time and an optional acceptance timestamp. The household migration target applies it after the membership tables. Forced RLS and narrowly scoped database functions restrict invitations to issuance by the household owner and acceptance by the verified recipient. The runtime role can call those functions. Table reads and writes are reserved for the migration role under RLS. Acceptance locks the invitation, checks expiry and the caller's verified email, inserts a `MEMBER` and records acceptance in one transaction. Reissuing replaces the digest and resets the expiry and acceptance state.

Both invitation endpoints require a verified session and the configured app origin. `POST /api/households/:id/invitations` accepts `{ "email": "recipient@example.test" }` and returns HTTP 201 with `code` and `expiresAt` to the owner. It returns HTTP 404 for absent households and callers without the owner role. `POST /api/households/invitations/accept` accepts `{ "code": "…" }` and returns HTTP 200 with `householdId` when membership is created. Unknown, replaced, expired, used and wrong-recipient codes, and attempts by existing members, receive HTTP 404. The two endpoints send `Cache-Control: no-store`.

HH-003 adds `POST /api/households/:id/ownership-transfer`. It requires a verified session, the configured app origin and a JSON object with the opaque `recipientUserId` of an existing member. It returns HTTP 204 on success, HTTP 400 for an invalid or self-directed request and HTTP 404 if the household, the caller's ownership or the recipient's membership is unavailable. The migration keeps forced RLS and allows only the transfer function to change these roles on behalf of the runtime role. The function takes an exclusive transaction-level advisory lock for the household, rechecks both memberships, demotes the owner and promotes the recipient in the same transaction. Invitation issuance takes a shared lock on the same key and locks the caller's owner membership before issuing. An issuance transaction with a stale snapshot of a changed membership fails the row lock with a serialization error.

HH-004 adds the following operations under `/api/households/:id`. Each requires a verified session and the configured app origin.

| Request | Successful result |
|---|---|
| `POST /member-removal` with `memberUserId` | HTTP 204 when the owner removes a member |
| `POST /leave` | HTTP 204 when a member leaves. An owner must transfer ownership first and receives HTTP 409. |
| `POST /deletion-confirmation` | HTTP 201 with the household `name`, confirmation `code` and `expiresAt` |
| `POST /deletion` with `code` | HTTP 204 after the current owner confirms |

Unavailable operations and invalid, expired or reused confirmations return HTTP 404. Deletion responses use `Cache-Control: no-store`. `app.household_deletion_confirmation` stores only the SHA-256 digest, ownership binding and five-minute deadline. Ending membership also removes unconsumed invitations to the departing user's address. Confirmed deletion consumes the confirmation and explicitly deletes invitation and membership rows before the household. Unrelated references can block deletion and roll the transaction back. The runtime has no direct write or confirmation-table access.

Membership removal, departure, deletion and ownership transfer coordinate through the same exclusive transaction lock and use fresh `READ COMMITTED` snapshots for the related writes. Invitation issuance and acceptance take the shared form of the lock before their final checks. Acceptance verifies that the invitation still belongs to the locked household before writing. Existing Better Auth sessions continue to identify the user. Membership reads continue to check current PostgreSQL state.

FZ-001 stores the equipment in `app.freezer` and the hierarchy in `app.storage_location`. A freezer and its root share an ID. The root has a null parent and displays the freezer name. Creation commits the freezer, root and starter locations together. A deferred foreign key requires the root at commit, and composite foreign keys keep parent references within the same freezer and household. The household lock serializes structural changes with membership changes and confirmed household deletion. Forced RLS restricts reads to members. The runtime changes equipment through scoped database functions. Confirmed household deletion removes its freezers and locations through their foreign keys.

The API uses the base path `/api/households/:householdId/freezers`. Reads and writes require a verified session and current membership. Writes also require the configured app origin.

| Request | Successful result |
|---|---|
| `GET` collection | HTTP 200 with freezer summaries |
| `POST` collection with `name` and optional `template` | HTTP 201 with the freezer and its locations |
| `GET /:freezerId` | HTTP 200 with the freezer and its locations |
| `PATCH /:freezerId` with `name` | HTTP 204 |
| `POST /:freezerId/locations` with `name` and `parentId` | HTTP 201 with the new location ID |
| `PATCH /:freezerId/locations/:locationId` with `name` or `parentId` | HTTP 204 |
| `DELETE /:freezerId/locations/:locationId` | HTTP 204 for a removable leaf |

Supported template keys are `custom` (default), `upright`, `chest` and `fridge-compartment`. Summaries expose `id`, `name`, `template` and `rootLocationId`. Details also expose a flat `locations` array with `id`, `parentId`, `name` and sibling `position`. A new or moved location is appended to its parent's children. Unavailable resources and foreign references return HTTP 404. Root edits, cycles and removal of a location with children return HTTP 409. V0.2 defines stock-aware removal.

CAT-001 stores private product names in `app.household_product`. Every product belongs to a household, and products remain available independently of inventory. Names are required, trimmed and limited to 200 characters; similar or identical names remain distinct. Current members can list, create and rename products through `/api/households/:householdId/products`. Reads are uncached and forced RLS applies; writes check the current membership under the household lifecycle lock. Confirmed household deletion cascades to its private products. Global catalog links and stock are introduced by later tickets.

INV-001 records one new `stock_lot` and `stock_position` per manual addition. Positions reference a product and an existing household location, and hold exact or estimated decimal quantities or an unknown quantity without a numeric value. Initial inputs use positive decimal strings up to twelve integer and six fractional digits; indivisible pieces and containers are whole numbers. No conversion or rounding is performed. These limits apply to initial entry and do not settle the later conversion and rounding decision. Each addition appends a movement and records an actor- and household-scoped command ID in the same transaction. An identical retry returns the original result, while reuse with a different normalized payload conflicts. All writes recheck membership under the household lifecycle lock. Foreign keys prevent an occupied location from being removed. Inventory reads return each location path segment as a name and a nullable ordinal so the client can distinguish literal names from generated labels. Confirmed household deletion permanently removes the inventory, movement history and command records.

INV-002 accepts manual changes at `POST /api/households/:householdId/stock/changes`. A command names a position and its source freezer and location. A withdrawal records consumption, discard or thawing. Withdrawals can be full or measured in the position's unit. A partial withdrawal from unknown stock leaves it unknown, whether or not the user measured what they took. A move changes the location of the whole position and preserves the lot, quantity and any lot metadata. Thawing only records a withdrawal from frozen stock.

The household lifecycle lock covers membership checks, stock changes and location removal. The transaction persists the updated position, lot version, movement and command result together. An exhausted position is removed from active stock. The lot and its movements retain the position identifier and before/after snapshots, even if the empty location is later removed. An identical command retry returns HTTP 204 after rechecking membership. A changed payload, stale source or incompatible amount returns HTTP 409. An unavailable household, position or destination returns HTTP 404. The migration can be reversed before the first new movement. Once new movements exist, use a forward fix to preserve history.

INV-003 keeps decimal strings at the API boundary and PostgreSQL `numeric` with explicit checks of up to twelve integer digits and six fractional digits for stock positions and input amounts. The application uses native `BigInt` in millionths and exact ratios. No decimal package is required. PostgreSQL verifies the same operations with `numeric`, integer quotient and remainder. Conversions and fractions are rejected if the result cannot be represented in the position's unit at this scale or would create a fraction of a piece or counted container. Users can supply an explicit representable amount. The position retains its unit and its exact or estimated status.

INV-004 splits a known or estimated non-individual position into two to one hundred individually tracked positions in the same lot and location. Their positive quantities use the source unit and precision and must add up exactly to the current amount. A position-specific equivalence is copied to each resulting position. The transaction records the source snapshot and new position IDs in a `SPLIT` movement, preserves previous movements, and records the command for idempotent retries. Each container has its own initial quantity and can subsequently be moved or withdrawn independently. Unknown stock must first be explicitly corrected; individual containers cannot be split again by this operation.

AST-016 extends the split operation for one to one hundred typed containers with explicit household destinations. A conversational addition creates its source lot at the first declared destination and immediately replaces the aggregate position with the allocation in the same transaction. The `ADD` and `SPLIT` movements share the lot. The container type is optional inventory and history metadata, independent of the quantity unit. Its household-scoped identity survives position removal so undo can restore the recorded container. Undoing the addition removes its tracked containers. Undoing the split groups the quantity back into the original position. Both compensations use the existing revision checks and record the affected containers.

INV-005 exposes the household's movement history with actor ID, timestamp, operation, source, product and position IDs, before/after snapshots, requested withdrawal and split children when available. Location IDs remain available after a location is removed; a current location name is explicitly labelled as current rather than historical. Members can correct an observed active position to an exact, estimated, unknown or explicitly absent state. A correction carries the version of the observed lot; any intervening lot mutation causes a conflict, including changes to another position in the lot. The household lock, current membership check, state change, immutable `CORRECT` movement, version increment and idempotency record are transactional. A retry of the same normalized command returns its original result; a changed payload conflicts. Correction preserves the initial quantity baseline and any position equivalence unless the position is removed.

New movements use the insertion time rather than transaction start for their timestamp; earlier movements retain their original recorded times and may be ordered imperfectly if their transactions overlapped. Fractions of the initial quantity are converted into the current position unit using the same exact conversion rules as measured withdrawals.

AST-004 records assistant stock movements with source `ASSISTANT` while manual movements retain `MANUAL`. Pending actions are actor- and household-scoped, expire after five minutes, and are removed with the conversation. Rolling back the AST-004 migration is unsafe after an assistant movement exists; preserve the audit trail and use a forward fix.

INV-006 records complete pre- and post-movement position snapshots and lot and equivalence revisions for new movements. A current household member can request an undo within 720 hours; the server rechecks membership, the deadline, the original movement, current revisions and affected positions under the household lifecycle lock. A successful undo appends one `UNDO` movement referencing its original, restores recorded positions atomically, and records the command for idempotent retries. A changed state, missing destination, repeated undo or incomplete restoration data yields a conflict. A partial withdrawal of unknown quantity may be undone in history without inventing a quantity. Movements predating snapshot capture cannot prove unchanged equivalences and are not eligible for undo. Undo itself is not recursively undoable.

When a full withdrawal or correction removed a position, a current member may explicitly record observed stock from that historical movement even after the undo window. The user supplies the quantity, tracking mode and current destination. The server verifies the observed lot version and absence of an outstanding reconciliation, then creates a new position in a new lot and appends a `CORRECT` movement linked to the earlier removal. The new position does not inherit unverified private equivalences or historical initial quantities. A successful retry is idempotent; competing or stale requests conflict.

The withdrawal contract accepts a positive integer fraction (numerator no greater than denominator), anchored explicitly to `INITIAL` or `REMAINING`. Equivalent fractions share a canonical command payload. A stock position records its initial quantity when created. The migration backfills existing positions from their original addition movements. The withdrawal then reads both the initial and remaining quantities from the position and resolves the applicable equivalence under the same household lock. A fraction requires a known or estimated basis. Unknown stock is still eligible for measured, unmeasured and full withdrawals.

Current household members can set or clear one explicit conversion per product and one optional override per active position. Each declares that one source unit equals a positive decimal amount in another unit group. In a withdrawal the rule works in either direction. A position rule takes precedence over its product rule. References include the household, forced RLS applies, and the runtime role can read eligible rules and change them only through the membership-checked function. A position rule is deleted when the active position is exhausted.

`GET /api/households/:householdId/stock/totals` returns known subtotals by product and compatible unit group, plus an indicator for any unknown positions. Mass uses grams, volume millilitres, and counts pieces. The calculation first sums positions with the same effective conversion rate and then applies that rate in the declared direction if the result can be represented exactly, including the whole-number constraint for indivisible units. Incompatible values remain separate. Exact intermediate products and subtotals can use up to twelve decimal places and can exceed the range of a single position. A subtotal that includes an estimated quantity is marked estimated.

Schémas `auth` et `app` proposés ; migrations distinctes, rôles migration et runtime séparés. UUID v7 proposé pour identifiants métier, sans supposer que Better Auth émet ce format. Pour tables tenant, `household_id NOT NULL`, références composites `(household_id,id)` lorsque pertinent, contraintes et index de recherche adaptés. RLS USING + WITH CHECK, défaut interdit, FORCE RLS lorsque approprié ; rôle applicatif ni propriétaire, ni superuser, ni BYPASSRLS. Contexte transactionnel initialisé sur la connexion effective avec `set_config(..., true)` et contrôlé par backend ; ne jamais utiliser une variable de session durable avec pool. Autorisation métier et validation des memberships avant actions ; politiques d’accès aux memberships et bootstrap création/invitation à concevoir/tester sans échappatoire générale. Conversations et préférences privées filtrées également par userId. Workers disposent d’un contexte limité et explicite, pas de bypass global. Tests négatifs SQL avec rôle runtime et vérification de fuite entre requêtes.

## Open data model questions

- **V0.1** — Validate the physical schema and indexes, role grants, Better Auth identifier handling, and RLS policies for household creation, invitation acceptance, and ownership transfer. The [POC sequence](ROADMAP.md#v01-backlog) is a prerequisite for household implementation. Define business migrations and physical diagrams after the relevant POC and contract review.
- **V0.6, before V1.0** — Decide how deletion, anonymization, archival, and retention apply to shared movement history. See the [product questions](PRODUCT.md#product-and-operational-questions) for the associated account and ownership scenarios.

## Global catalog administration

CAT-002 keeps global references separate from household products. A member can search global names, brands and barcodes, link an existing private product or reuse a reference to create a household product. The household name and synonyms remain independent; inventory equivalences remain household-scoped. Linking and household edits check current membership under the household lifecycle lock and use forced RLS. A global merge redirects duplicate references without merging household products or stock. Search and link resolve redirects to the current reference; similar names alone never cause a merge.

The `congelator_catalog_maintainer` NOLOGIN role can read the global catalog and provenance and execute the three catalog administration functions. It has no tenant-data access through these grants. The runtime role cannot write the global catalog, read provenance, or execute these functions. A trusted operator checks the source and decides whether a reference is appropriate for global publication; private household data must not be copied automatically. Creation, correction and explicit merge each record a required source, operation, database login (`session_user`), time and snapshot. Earlier provenance and references are retained on merge. The operator must inspect these records and identify both entries before merging; correcting a merged entry requires choosing its current canonical reference.

The bootstrap script creates the role on a new isolated database. For an existing installation, run `infrastructure/postgres/catalog-maintainer-role.sql` as the bootstrap administrator connected to `congelator` before applying the CAT-002 migration. Both scripts grant the role `CONNECT` on `congelator` and `USAGE` on `app`. The upgrade script and migration reject unsafe role attributes and memberships, including direct or indirect runtime access, delegation rights, and memberships granted to the maintainer role itself. An administrator must resolve reported role configurations explicitly before retrying.

Grant the role directly to each trusted individual operator login using `GRANT congelator_catalog_maintainer TO operator_login WITH INHERIT TRUE, SET TRUE`. Inheritance gives the operator `CONNECT` before the session starts. Revoke the grant when an operator no longer needs it. The operator connects using their individual login and runs `SET ROLE congelator_catalog_maintainer` before calling the administration functions.

- `app.create_global_product(name, brand, barcode, source)`
- `app.correct_global_product(product_id, name, brand, barcode, source)`
- `app.merge_global_products(duplicate_id, canonical_id, source)`.

Brand and barcode may be null; names and sources are required. The correction and merge functions return `false` if the requested operation cannot be applied. Inspect `app.global_product` and `app.global_product_provenance` to verify the result, then `RESET ROLE`. No credentials or real catalog data belong in the repository. This procedure does not authorize applying migrations or role changes to a live environment.

## AST-005 assistant request recovery

A conversation-scoped request journal binds an actor-wide request ID to one conversation generation and one message digest. Its request text is retained only until the turn is completed; the plan and receipt are retained with the conversation and deleted with it. An attempt fence prevents a stale run from completing or applying a frozen plan. A five-minute plan expiry applies only before execution; a committed receipt remains recoverable. The stock mutation, audit, command records, clarification progress and receipt are atomic. Recovery rechecks the current actor, household, session and membership, and never treats an absent stock-command row as proof of a failed mutation.

## Assistant preferences (AST-007)

Preferences are scoped to a household. Personal preferences belong to one member and are deleted when that membership ends. Shared preferences remain with the household and only its current owner may create, edit or remove them; members may read them. A preference records its scope, kind, value and declared or inferred provenance. Edits retain that provenance. The application validates the exact session and current membership under the household lifecycle lock; forced RLS restricts access further. Proposals are bound to their actor, household, conversation and session, expire after five minutes, and require an explicit decision before a preference is stored. Rejected and expired proposals have their content cleared. Household deletion cascades to its preferences.
