# Roadmap — livraisons vérifiables

Pas de date promise. La sécurité, l’accessibilité et les tests commencent dès V0.1. Ne pas implémenter les fonctionnalités futures par anticipation sans besoin concret.

| Jalon | Livrables | Critère de sortie |
|---|---|---|
| V0.1 — Foundations | Nx/pnpm, stack POCs, CI, authentication, households, invitations, ownership transfer and membership lifecycle, RBAC/RLS, hierarchical freezers, PWA shell, and baseline observability | `SEC-001` verifies reproducible startup, authentication, household and freezer journeys, tenant isolation, and baseline observability |
| V0.2 inventory | Private and global catalog, `StockLot` and positions, quantities, transactional stock operations, immutable movements, idempotency, domain events, correction, undo, and search | Daily manual use, with concurrency and history verified. First personal deployment if ready |
| V0.3 assistant | Agent unique, tools, mémoire locale, clarification/confirmation, UI SSE, Web Speech API | E2E manuel/IA, évaluations, reprise/idempotence, quotas ; repli texte pour navigateurs non compatibles |
| V0.4 food waste prevention | Validated preservation reference, dates, alerts, Transactional Outbox, BullMQ, Redis, independent worker, push, email, and preferences | Approved sources, revalidated and deduplicated reminders, and tested retries |
| V0.5 culinaire | Repas à partir des stocks, restrictions, favoris, récapitulatif | Suggestions sans mutation et sans faits inventés ; contrôles restrictions |
| V0.6 préparation | Audit sécurité, restauration, privacy, accessibilité, charge, quotas, supervision, admin minimal | Critères de production et FR-01..23 vérifiés ; matériel et réseau validés |
| V1.0 | Ouverture progressive | Invités puis inscription publique selon risque/capacité ; production personnelle possible |
| V1.x | Dictée backend OpenAI puis Whisper, scan, Open Food Facts, photos | Priorités à arbitrer ; pas de calendrier imposé |

## V0.1 backlog

The roadmap records milestone objectives, exit criteria, and open decisions. The [V0.1 — Foundations milestone](https://github.com/kgrab75/congelator/milestone/1) and its issues track scope, dependencies, acceptance criteria, and validation evidence. Link changes in delivery scope or milestone assignments back to the corresponding roadmap entry. Use the product specification and ADRs for requirements and architecture decisions.

| Ticket | Summary |
|---|---|
| [BOOT-000](https://github.com/kgrab75/congelator/issues/2) | Align project documentation and the development workflow. |
| [REPO-001](https://github.com/kgrab75/congelator/issues/3) | Establish repository governance and publish the backlog. |
| [BOOT-001](https://github.com/kgrab75/congelator/issues/4) | Bootstrap and verify the Nx workspace and baseline CI. |
| [DEVX-001](https://github.com/kgrab75/congelator/issues/18) | Add repository-scoped Codex skills for planning, implementation, independent review, and pull request preparation. |
| [DEVX-002](https://github.com/kgrab75/congelator/issues/21) | Coordinate the four Codex ticket skills through an interactive controller and an independent read-only review session. |
| [BOOT-002](https://github.com/kgrab75/congelator/issues/5) | Verify PostgreSQL roles, migrations, and row-level security. |
| [BOOT-003](https://github.com/kgrab75/congelator/issues/6) | Verify Better Auth integration and pooled tenant context. |
| [AUTH-001](https://github.com/kgrab75/congelator/issues/7) | Deliver production-ready authentication for V0.1. |
| [HH-001](https://github.com/kgrab75/congelator/issues/8) | Create households and establish membership access. |
| [HH-002](https://github.com/kgrab75/congelator/issues/9) | Invite and enroll household members. |
| [HH-003](https://github.com/kgrab75/congelator/issues/10) | Transfer household ownership atomically. |
| [HH-004](https://github.com/kgrab75/congelator/issues/11) | Manage household membership lifecycle. |
| [FZ-001](https://github.com/kgrab75/congelator/issues/12) | Manage freezers and hierarchical locations, including empty location removal. |
| [UI-001](https://github.com/kgrab75/congelator/issues/13) | Deliver the responsive household and PWA shell. |
| [OBS-001](https://github.com/kgrab75/congelator/issues/14) | Establish baseline observability. |
| [SEC-001](https://github.com/kgrab75/congelator/issues/15) | Run the final integrated V0.1 verification gate. |

Review the workspace bootstrap results before starting dependent work. Verify versions and compatibility with official documentation during each POC. Each relevant implementation ticket includes its own authorization, tenant isolation, and security tests. The final gate verifies the delivered journeys together.

## V0.2 backlog

The [V0.2 — Inventory milestone](https://github.com/kgrab75/congelator/milestone/2) tracks the approved manual inventory slices. Each ticket includes its acceptance criteria, validation and dependencies; the final gate verifies the integrated journeys.

| Ticket | Summary |
|---|---|
| [CAT-001](https://github.com/kgrab75/congelator/issues/36) | Private catalog and search. |
| [INV-001](https://github.com/kgrab75/congelator/issues/37) | Add and view localized stock, with atomic movements and idempotency. |
| [INV-002](https://github.com/kgrab75/congelator/issues/38) | Withdraw and move stock, including minimal thawing withdrawals. |
| [INV-003](https://github.com/kgrab75/congelator/issues/39) | Units, conversions, totals and fractions. |
| [CAT-002](https://github.com/kgrab75/congelator/issues/40) | Hybrid global and household catalog. |
| [INV-004](https://github.com/kgrab75/congelator/issues/41) | Track individual containers without changing the total. |
| [INV-005](https://github.com/kgrab75/congelator/issues/42) | Movement history and corrections. |
| [INV-006](https://github.com/kgrab75/congelator/issues/43) | Compensating undo. |
| [INV-007](https://github.com/kgrab75/congelator/issues/44) | Integrated V0.2 verification gate. |

V0.2 decisions: confirmed household deletion permanently deletes its private catalog, stock and history, with an explicit warning. Project maintainers control global catalog entries and their provenance; household data is not automatically published. Splitting stock into containers preserves the known total and history; an unknown quantity is first explicitly corrected to a known or estimated quantity. When multiple stocks match a withdrawal, the user selects the one actually used; a single match is preselected. Thawing is a recorded withdrawal without subsequent tracking or reminders. Any current household member may correct or undo another member's operation; undo is available for 30 days, subject to current authorization and consistency checks. Corrections remain available afterward.

## Outstanding decisions and target milestones

Milestones show when an answer is needed for implementation or release.

| Target | Open decisions and validation |
|---|---|
| `BOOT-001` | Compatible toolchain versions and pins. [Architecture](ARCHITECTURE.md#foundation-pocs-and-open-decisions) |
| `BOOT-002` / `BOOT-003` | Physical schema and role grants for the POC, Auth identifiers and account linking, and verification of authenticated tenant isolation with a connection pool. [Data model](DATA_MODEL.md#isolation-postgresql) · [Security](SECURITY.md) |
| V0.1 | RLS policies for household creation. Confirm enrollment and account linking and the app shell's visual identity. Select and validate a real email provider before the first deployment requiring external email delivery. [Data model](DATA_MODEL.md#isolation-postgresql) · [Product questions](PRODUCT.md#product-and-operational-questions) · [Infrastructure](INFRASTRUCTURE.md) |
| V0.2 | Validate quantity precision and rounding and concurrency strategy in their respective tickets. The controlled global catalog administration procedure is documented in the [data model](DATA_MODEL.md#global-catalog-administration). Verify deployment readiness separately if the household pilot goes live. [V0.2 backlog](#v02-backlog) · [Infrastructure](INFRASTRUCTURE.md) |
| V0.3 | Preference learning, verification of crash and SSE recovery, dictation support matrix, model selection, and initial quotas and evaluation targets. AST-004 confirmation thresholds are specified in FR-15; the AST-006 recovery contract is documented in AI. [Product questions](PRODUCT.md#product-and-operational-questions) · [AI implementation questions](AI.md#open-implementation-questions) · [Security](SECURITY.md) · [Testing](TESTING.md) |
| V0.4 | Preservation sources and partial dates, alert defaults, worker execution context, and notification email delivery. [Product questions](PRODUCT.md#product-and-operational-questions) · [Architecture](ARCHITECTURE.md#foundation-pocs-and-open-decisions) |
| V0.5 | Multi-diner restrictions, unverified composition, and privacy of allergy data. [Product questions](PRODUCT.md#product-and-operational-questions) |
| V0.6, before V1.0 | Trademark and domain availability, account deletion and household continuity, conversation and audit retention, production budget and availability targets, capacity and recovery, and measurable product success criteria. [Product questions](PRODUCT.md#product-and-operational-questions) · [Security](SECURITY.md) · [Infrastructure](INFRASTRUCTURE.md) |
