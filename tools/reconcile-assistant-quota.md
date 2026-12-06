# Reconcile uncertain assistant calls

Use the affected environment’s restricted PostgreSQL operator account. The assistant registers a random correlation UUID before dispatch and sends it to OpenAI as `X-Client-Request-Id`. The billing ledger also keeps the transport and response identifiers when available. OpenAI support can use the correlation UUID to investigate requests that timed out before the API returned an identifier. [OpenAI request IDs](https://developers.openai.com/api/reference/overview#supplying-your-own-request-id-with-x-client-request-id)

A database administrator can grant the operator’s dedicated role these permissions. Use an individual login for each operator so PostgreSQL records who made a settlement.

```sql
GRANT CONNECT ON DATABASE congelator TO congelator_quota_operator;
GRANT USAGE ON SCHEMA app TO congelator_quota_operator;
GRANT EXECUTE ON FUNCTION app.list_uncertain_assistant_quota_calls(timestamptz, timestamptz),
  app.settle_uncertain_assistant_quota_call(text, uuid, text, bigint, bigint, bigint, bigint, bigint)
  TO congelator_quota_operator;
```

Connect through your approved local `psql` connection profile. Use UTC bounds to list up to 100 unsettled dispatches whose reservation has expired. Use a narrower interval if a query reaches that limit.

```sql
SELECT * FROM app.list_uncertain_assistant_quota_calls(
  '2026-12-01T00:00:00Z'::timestamptz, '2026-12-02T00:00:00Z'::timestamptz
);
```

Ask the provider to verify the exact call using its correlation UUID, dispatch time and any available provider identifier. Keep the provider evidence in the restricted support case. Use the case’s opaque reference in PostgreSQL. Leave the reservation charged at its maximum when the provider cannot verify that call. The organization Costs API supplies aggregates by time bucket and dimensions such as project or API key. [OpenAI Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)

When the provider verifies exact token usage, calculate the estimate in euro micro-units using the historical tariff version listed for the call. Use `NULL` for an unavailable cache-write count and price the remaining uncached input at the higher of the uncached and cache-write rates. If the provider confirms the specific dispatch was never charged, record zero cost with all token fields `NULL`.

```sql
-- Verified usage. Parameters are provider, correlation UUID, support case,
-- input tokens, cached-read tokens, cache-write tokens, output tokens and cost in EUR micros.
SELECT app.settle_uncertain_assistant_quota_call(
  'openai', '09252b45-38e2-4779-aa62-5b3794c940ec', 'CASE-EXAMPLE-001', 1000, 100, NULL, 60, 300
);

-- Verified absence of a charge for the specific dispatch.
SELECT app.settle_uncertain_assistant_quota_call(
  'openai', 'ab19abf4-c03d-454f-84d9-09f5a70a188d', 'CASE-EXAMPLE-002', NULL, NULL, NULL, NULL, 0
);
```

A `true` result confirms the settlement or an identical retry. PostgreSQL records the operator login, time, source and case reference. The call stays deduplicated and counts toward the daily interaction limit. A `false` result means the call could not be settled with those parameters.
