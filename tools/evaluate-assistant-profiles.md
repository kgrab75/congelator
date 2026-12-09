# Synthetic assistant model evaluation

[`assistant-evaluation-regressions.json`](assistant-evaluation-regressions.json) records acceptance cases for completed inventory additions. Deterministic API and PostgreSQL tests load selected utterances by case ID; it is not included in the model-profile scores below. The test assertions, rather than the descriptive fixture text in the JSON file, define the executable checks.

The evaluator runs the versioned French cases in `assistant-evaluation-cases.mjs` through the compiled assistant, Agents SDK, stock planner and domain. The cases check grounded inventory, an addition through a product synonym, and both confirmation and refusal of the same kind of discard. The future-intent probe scores `IMPOSSIBLE` from the production proposal prompt. The application’s future-intent routing is covered separately by deterministic tests. Each case starts with a fresh in-memory household. The ordinary Quality workflow provides the database and browser evidence.

Run only with the maintainer’s approval for the exact evaluation configuration. Load `CONGELATOR_AI_EVAL_API_KEY` from the dedicated evaluation project through the operator’s secret manager. Verify that the key can call the listed model snapshots through the OpenAI Responses API and that Standard pricing and the applicable synthetic-data retention terms have been checked for the project. Build the API with `pnpm exec nx build @congelator/api`.

Provide a local JSON configuration with a unique, lowercase `approvalId` UUID, the approved `budgetMicros`, an absolute `journalDirectory`, `repetitions`, `criteria`, and one or more `profiles`. Use a stable directory on a durable POSIX filesystem, owned by the operator and accessible only to that user. It can be outside the checkout. Use the same directory for all processes sharing the approval. Keep the approved configuration and journal together for reconciliation.

Each profile specifies `id`, an exact date-stamped `model` snapshot, `tariffVersion` and prices `input`, `cachedInput`, `cacheWrite`, and `output`. Prices are micro-euros per million tokens. Verify and record the approved Standard rates for each exact snapshot and account for the chosen currency conversion. The schema accepts one to five profiles and one to ten repetitions per case. The criteria are a `minimumPassRate` from zero to one and a positive `maxLatencyMs`.

The maintainer reviews the configuration and records its SHA-256 digest with the approval. This command validates the configuration and prints a digest of its canonical JSON. It runs without a provider key. Whitespace and object key ordering have no effect on the digest.

```sh
node tools/evaluate-assistant-profiles.mjs --config-sha256 assistant-evaluation.local
```

Set `approval_id`, `approved_budget_micros` and `journal_directory` to the approved values. Take `approved_config_sha256` from the maintainer’s approval record. Any change to the model, tariff or other configuration values requires a fresh approval before dispatch.

```sh
node tools/evaluate-assistant-profiles.mjs assistant-evaluation.local \
  --approval-id "$approval_id" --approve-budget-micros "$approved_budget_micros" \
  --journal-directory "$journal_directory" \
  --approve-config-sha256 "$approved_config_sha256" > assistant-results.local
```

The evaluator verifies the approved digest before opening a journal. It creates `$journal_directory/$approval_id.jsonl` exclusively with owner-only permissions, records the digest, and syncs the journal and directory before dispatch. An existing journal consumes the approval even after a process interruption. Before each request the evaluator durably records the maximum reserved cost, then the dispatch and its provider correlation ID. Reconciled usage and cost estimates are appended to the same journal.

After an interruption, inspect the complete JSON lines in that file. Match a `dispatched` event to its `reserved` and `reconciled` records by `requestId` and `ordinal`. A dispatch without reconciliation remains uncertain at the recorded maximum. Use the correlation ID and any recorded provider receipt to verify the charge with the dedicated account. Preserve the journal and use a new maintainer-approved configuration and UUID for any further dispatches.

The evaluator sends only synthetic inputs with `store: false`, disabled sensitive tracing and transport logging, Standard service tier, and one turn of up to 96 output tokens per sample. Outbound authentication uses the dedicated key. A timeout, unverifiable usage, or mismatch in the returned model snapshot or pricing tier preserves the outstanding maximum and halts the evaluation. The report records provider calls, token counts, estimated costs, pass/fail results, latency, and model, tariff, prompt and dataset versions. The verified tariff and token bounds govern the estimate. The provider invoice is the source of actual charges. [OpenAI Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

The command exits with status 1 when it stops before completing the matrix. Use `node tools/compare-assistant-profiles.mjs <results.json>` for an offline comparison of a complete report. A profile is eligible only when it passes every critical sample and meets both criteria. Report the scope of the synthetic dataset alongside any selection.

Run `node --test tools/evaluate-assistant-profiles.test.mjs` after building the API to validate the evaluator with a fake HTTP transport.
