# Assistant IA et dictée

## First V0.3 text slice (AST-001)

The first text screen uses one OpenAI Agents SDK agent and a versioned prompt. It exposes one strict, read-only `consulter_stock` tool. The controller supplies the authenticated actor and active household outside model-controlled arguments; the tool calls existing inventory and catalog application use cases, which enforce household authorization. The model receives only a short read-completed receipt, while the API constructs the French answer from verified application facts. A missing tool call yields a fixed clarification and provider failures return a generic unavailable response; the manual inventory screen stays available.

Set `CONGELATOR_AI_API_KEY` and optionally `CONGELATOR_AI_FAST_MODEL` in the ignored runtime environment to enable the assistant. The default `gpt-5.6-luna` is OpenAI’s [efficient, high-volume API model](https://developers.openai.com/api/docs/models/gpt-5.6-luna). SDK tracing is disabled for this slice, provider response storage is disabled, output tokens and turns are bounded, and the run has a 60-second timeout. Fake SDK tests require no key or paid request. Conversation persistence, quotas, streaming, mutations, preferences and dictation are delivered by later V0.3 tickets.

## Architecture

Agents SDK TypeScript, un agent avec tools par domaine. Adapter infrastructure derrière un port applicatif ; domaine sans dépendance SDK. Prompt versionné et profils FAST/REASONING/CULINARY configurables ; modèles sélectionnés après mesures qualité/coût/latence. Pas de RAG initial. Le LLM interprète et propose ; les cas d’utilisation déterminent droits, calculs, confirmations et mutation. Pas d’accès SQL direct pour le LLM.

## Tools et contrats

Lectures : search_products, get_inventory, get_freezer_structure, get_expiring_stock, get_stock_history. Écritures : add_stock, consume_stock, move_stock, correct_stock, discard_stock, undo_stock_movement, create_freezer, save_recipe, remember_preference. Outils culinaires consultent stock réel et restrictions. Exposer uniquement tools nécessaires au périmètre et aux autorisations ; Zod strict et validation serveur, identité et foyer injectés hors arguments IA. Les paramètres quantités distinguent ABSOLUTE, FRACTION (INITIAL/REMAINING), ALL_REMAINING. Identifiants résolus sur données autorisées, jamais inventés.

Résultats typés SUCCESS, CLARIFICATION_REQUIRED, CONFIRMATION_REQUIRED, REJECTED, ERROR. Succès uniquement sur commit réel. Actions indépendantes peuvent réussir partiellement, et les éléments résolus ne sont pas rejoués. Actions simples explicites et réversibles : directes ; ambiguïté bloquante : question ; destruction ou masse : confirmation serveur ; intention future : pas de mutation. Annulation compensatoire. Un échec IA ne rend pas le stock manuel indisponible.

## Contexte et reprise

PostgreSQL source de vérité, Session adapter du SDK. Conversations personnelles par foyer ; un run actif par conversation (contrainte atomique et récupération des runs abandonnés). Fenêtre bornée en tokens + résumé, préserver blocs tool call/result. Ne jamais utiliser un ancien résumé comme inventaire actuel. Requêtes fraîches via tools. Préférences structurées privées ou partagées ; inférences soumises à confirmation, modifiables/supprimables. Minimisation de données. `store:false` lorsque compatible ; vérifier politique de rétention fournisseur et désactiver capture sensible du tracing. Aucun envoi de secrets.

AST-002 stores one conversation per `(user_id, household_id)` in `app.assistant_conversation`, with complete turns in `app.assistant_conversation_turn`. The SDK session is loaded from the actor-scoped PostgreSQL store and buffers its writes for the request; only a successful run commits its transcript and SDK items atomically through the run-fenced database function. The application starts its 60-second deadline before authorization and context loading, checks the active run lease before loading SDK items, and passes the same abort signal to the SDK. A 120-second database lease exceeds the whole-run deadline; PostgreSQL expiry permits recovery after process crashes. Context considers at most 12 complete turns. A byte-level upper bound caps serialized context at 12,000 UTF-8 bytes (8,000 for turn items and 4,000 for the extractive summary item), a conservative upper bound for tokens. The summary includes older requests and requests in recent turns omitted by the item budget; it excludes assistant answers and stock facts, is marked as untrusted context, and costs no additional model call. Full history remains available to the user until deletion; leaving/removal from a household deletes that user's thread, as does household deletion. The API can read and delete the transcript even while the model is disabled.

PendingAction : PENDING → EXECUTING → COMPLETED/FAILED, ou CANCELLED/EXPIRED. L’action confirmée est immuable, liée à l’auteur et au foyer, expiration et état attendus ; revalidation des permissions, version et stock avant exécution. Identifiant de commande stable ; si crash entre commit et réponse, relire résultat idempotent et ne pas rejouer. RunState SDK facultatif, versionné si persisté ; état métier indépendant. Pas de transaction DB ouverte durant appel IA.

## Streaming et UI

REST crée un run avec clé d’idempotence ; flux SSE associé, événements ordonnés typés (text.delta, tool.started/completed, component, clarification, confirmation, usage, completed, error). Reconnexion ne recrée pas de run ; reprise/lecture de statut ou résultat persisté. Les composants de mutation proviennent de résultats serveur, registre React fermé et validé ; aucune exécution de code produit par modèle. Les boutons appellent des endpoints authentifiés.

## Dictée progressive

V0.3/V1.0 : BrowserSpeechRecognitionProvider via Web Speech API, vérifier support et fonctionnement effectif, texte corrigeable avant envoi, arrêt/annulation, libération microphone, repli texte. Informer que le navigateur peut utiliser un service distant. Ne pas promettre fonctionnement sur tous navigateurs. V1.x : RemoteSpeechRecognitionProvider via MediaRecorder, backend TranscriptionPort, OpenAI adapter puis Whisper auto-hébergé (Python/FastAPI éventuel). A prioritaire en auto, puis B et C selon disponibilité et préférence ; changement de fournisseur transparent sur la politique, pas de renvoi audio silencieux ; nouvelle dictée possiblement nécessaire. Aucun audio brut conservé après traitement côté application. Durée 120 s et taille 10 Mo proposées pour futur backend, quotas et validation média. Pas de conversation vocale temps réel.

## Évaluation et coûts

Datasets synthétiques versionnés : compréhension, ambiguïtés, références, quantité, lots, multi-actions, intents futurs, confirmations, prompt injection, panne fournisseur, non-invention de dates. Évaluer résultat métier, pas seulement séquence d’appels. Tests fake indépendants, évaluations réelles plafonnées ; voir TESTING et SECURITY. Aucun fait alimentaire ou résultat de mutation généré sans source métier. Mesurer tokens, coûts, latence, version de prompt et modèle sans journaliser inutilement le contenu.

## Open implementation questions

- **V0.3** — Define recovery for abandoned runs and `PendingAction` records left in `EXECUTING`, including how to distinguish a committed command from an interrupted attempt. Specify whether and how SSE resumes from an event cursor or retrieves persisted status and results. Verify outcomes after a crash or network interruption, after a household switch, and after permission revocation. Select model profiles and initial limits after evaluation.
- **V0.3 and before V1.0** — Use the [product dictation support matrix](PRODUCT.md#product-and-operational-questions) to verify device and browser support and text fallback. Before processing real user conversations, verify provider retention and tracing behavior. Finalize release retention and privacy rules with [Security](SECURITY.md).
