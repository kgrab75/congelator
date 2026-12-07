import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateAssistantProfiles, evaluationConfigSha256 } from './evaluate-assistant-profiles.mjs';

const profile = { id: 'synthetic', model: 'synthetic-model-2026-12-01', tariffVersion: 'synthetic-prices-v1',
  prices: { input: 1_000_000, cachedInput: 200_000, cacheWrite: 1_000_000, output: 1_000_000 } };
const config = { approvalId: '00000000-0000-4000-8000-000000000001', budgetMicros: 50_000, repetitions: 1,
  criteria: { minimumPassRate: 1, maxLatencyMs: 60_000 }, profiles: [profile] };
const fakeKey = 'synthetic-api-key';
const stockCall = { type: 'function_call', name: 'consulter_stock', arguments: '{}', call_id: 'synthetic-read' };
const outputMessage = (text) => ({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const suggestedDiscard = [outputMessage('Jette 1 portion de soupe dans tiroir haut')];
const validOutputs = [[stockCall], [outputMessage('Ajoute 2 portions de « potage » dans tiroir haut')],
  suggestedDiscard, suggestedDiscard, [outputMessage('IMPOSSIBLE')]];
const usage = { input_tokens: 23, output_tokens: 12, total_tokens: 35, input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 0 } };

const response = (output = [stockCall], extra = {}) => Response.json({ id: 'resp_synthetic', object: 'response', status: 'completed',
  service_tier: 'default', model: profile.model, output, usage, ...extra });

function evaluationFixture(t) {
  const journalDirectory = mkdtempSync(join(tmpdir(), 'assistant-evaluation-test-'));
  t.after(() => rmSync(journalDirectory, { recursive: true, force: true }));
  const path = join(journalDirectory, `${config.approvalId}.jsonl`);
  const options = { approvalId: config.approvalId, approvedBudgetMicros: config.budgetMicros, apiKey: fakeKey, journalDirectory };
  return { options, path,
    run: async (input, overrides = {}) => {
      const evaluated = { journalDirectory, ...input };
      const approved = Object.hasOwn(overrides, 'approvedConfigSha256') ? overrides.approvedConfigSha256 : evaluationConfigSha256(evaluated);
      return evaluateAssistantProfiles(evaluated, { ...options, ...overrides, approvedConfigSha256: approved });
    },
    readJournal: () => readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)),
  };
}

const command = fileURLToPath(new URL('./evaluate-assistant-profiles.mjs', import.meta.url));

function cliArguments(journalDirectory, input, preload) {
  const filename = join(journalDirectory, 'configuration.json');
  const evaluated = { journalDirectory, ...input };
  writeFileSync(filename, JSON.stringify(evaluated), { mode: 0o600 });
  const script = preload && `data:text/javascript,${encodeURIComponent(preload)}`;
  return [...(script ? ['--import', script] : []), command, filename, '--approval-id', input.approvalId,
    '--approve-budget-micros', String(input.budgetMicros), '--journal-directory', journalDirectory,
    '--approve-config-sha256', evaluationConfigSha256(evaluated)];
}

test('requires a separate matching approval, configuration digest, dedicated key, model snapshot and complete tariffs', async (t) => {
  const { run, options } = evaluationFixture(t);
  let calls = 0;
  const transport = async () => { calls += 1; throw new Error('unexpected request'); };
  await assert.rejects(run(config, { approvedBudgetMicros: undefined, transport }), /explicitly approved budget/u);
  await assert.rejects(run(config, { approvalId: undefined, transport }), /explicitly approved ID/u);
  await assert.rejects(run(config, { journalDirectory: tmpdir(), transport }), /explicitly approved journal directory/u);
  await assert.rejects(run(config, { approvedConfigSha256: undefined, transport }), /approved configuration SHA-256/u);
  await assert.rejects(run(config, { apiKey: undefined, transport }), /dedicated evaluation API key/u);
  const approvedConfigSha256 = evaluationConfigSha256({ ...config, journalDirectory: options.journalDirectory });
  const incomplete = { ...config, profiles: [{ ...profile, prices: { input: 100 } }] };
  await assert.rejects(run(incomplete, { approvedConfigSha256, transport }), /complete Standard evaluation tariff/u);
  const alias = { ...config, profiles: [{ ...profile, model: 'synthetic-latest' }] };
  await assert.rejects(run(alias, { approvedConfigSha256, transport }), /date-stamped model snapshot/u);
  await assert.rejects(run({ ...config, unexpected: 'extra' }, { approvedConfigSha256, transport }), /Unsupported evaluation configuration fields/u);
  assert.equal(calls, 0);
});

test('rejects a changed model, tariff or evaluation setting before creating a journal or dispatching', async (t) => {
  const { options, path, run } = evaluationFixture(t);
  const approvedConfigSha256 = evaluationConfigSha256({ ...config, journalDirectory: options.journalDirectory });
  const variants = [
    { ...config, profiles: [{ ...profile, model: 'synthetic-model-2026-12-02' }] },
    { ...config, profiles: [{ ...profile, tariffVersion: 'synthetic-prices-v2' }] },
    { ...config, profiles: [{ ...profile, prices: { ...profile.prices, input: 1 } }] },
    { ...config, repetitions: 2 },
    { ...config, criteria: { minimumPassRate: 0.9, maxLatencyMs: 60_000 } },
  ];
  let dispatches = 0;
  for (const changed of variants) {
    await assert.rejects(run(changed, { approvedConfigSha256, async transport() { dispatches += 1; return response(); } }),
      /approved configuration SHA-256/u);
    assert.equal(existsSync(path), false);
  }
  assert.equal(dispatches, 0);
});

test('the offline approval command produces a canonical digest and the CLI rejects a later file edit', (t) => {
  const { options, path } = evaluationFixture(t);
  const { journalDirectory } = options;
  const original = { ...config, journalDirectory };
  const args = cliArguments(journalDirectory, config, `globalThis.fetch = () => {
    process.stdout.write('unexpected dispatch');
    throw new Error('test must never dispatch');
  };`);
  const filename = join(journalDirectory, 'configuration.json');
  const previewArgs = [command, '--config-sha256', filename];
  const preview = spawnSync(process.execPath, previewArgs, { encoding: 'utf8', env: {} });
  assert.equal(preview.status, 0, preview.stderr);
  const approvedDigest = preview.stdout.trim();
  assert.match(approvedDigest, /^[a-f0-9]{64}$/u);
  assert.equal(approvedDigest, args.at(-1));
  assert.equal(existsSync(path), false);

  writeFileSync(filename, JSON.stringify(original, (_key, value) => (value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse()) : value), 2));
  const formatted = spawnSync(process.execPath, previewArgs, { encoding: 'utf8', env: {} });
  assert.equal(formatted.status, 0, formatted.stderr);
  assert.equal(formatted.stdout.trim(), approvedDigest);

  writeFileSync(filename, JSON.stringify({ ...original, profiles: [{ ...profile, prices: { ...profile.prices, output: 1 } }] }));
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { CONGELATOR_AI_EVAL_API_KEY: fakeKey } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /approved configuration SHA-256/u);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(path), false);
});

test('scores synthetic stock, confirmation and refusal after metering each Standard Responses request', async (t) => {
  const { run, readJournal, path } = evaluationFixture(t);
  const requests = [];
  const expensive = { ...profile, id: 'expensive', model: 'expensive-model-2026-12-02', prices: { ...profile.prices, output: 2_000_000 } };
  const report = await run({ ...config, repetitions: 2, profiles: [expensive, profile] }, {
    async transport(url, init) {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${fakeKey}`);
      const request = JSON.parse(init.body);
      assert.equal(request.service_tier, 'default');
      assert.equal(request.max_output_tokens, 96);
      assert.equal(request.store, false);
      assert.equal(request.conversation, undefined);
      assert.equal(request.previous_response_id, undefined);
      assert.ok(request.tools.every((tool) => tool.type === 'function'));
      assert.equal(readJournal().at(-1).type, 'dispatched');
      assert.equal(new Headers(init.headers).get('x-client-request-id'), readJournal().at(-1).providerCorrelationId);
      requests.push(request);
      return response(validOutputs[(requests.length - 1) % validOutputs.length], { model: request.model });
    },
  });
  assert.equal(requests.length, 20);
  for (let index = 0; index < requests.length; index += validOutputs.length) {
    const [read, add, discard, decline, future] = requests.slice(index, index + validOutputs.length);
    assert.ok(read.tools.some(({ name }) => name === 'consulter_stock'));
    assert.deepEqual(add.tools, []);
    assert.match(JSON.stringify(add.input), /potage/u);
    assert.deepEqual(discard.tools, []);
    assert.match(JSON.stringify(discard.input), /jeter/u);
    assert.deepEqual(decline.input, discard.input);
    assert.deepEqual(future.tools, []);
    assert.match(JSON.stringify(future.input), /demain/u);
    assert.match(future.instructions, /IMPOSSIBLE/u);
  }
  assert.equal(report.complete, true);
  assert.equal(report.comparison.selected, 'synthetic');
  assert.equal(report.comparison.results[0].passRate, 1);
  assert.deepEqual(report.budget, { currency: 'EUR', approvedMicros: 50_000, estimatedMicros: 820, uncertainReservedMicros: 0, calls: 20 });
  assert.ok(report.samples.every(({ passed, costMicros, latencyMs, inputTokens, outputTokens }) =>
    passed && costMicros > 0 && latencyMs >= 0 && inputTokens === 23 && outputTokens === 12));
  assert.doesNotMatch(JSON.stringify(report), /synthetic-api-key|fictive|Peux-tu/u);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readJournal()[0].configSha256, report.configSha256);
  assert.equal(readJournal().at(-1).type, 'finished');
  assert.equal(readJournal().filter(({ type }) => type === 'reconciled').length, 20);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /synthetic-api-key|Peux-tu|IMPOSSIBLE/u);
});

test('stops before dispatch when the shared budget cannot cover the next maximum charge', async (t) => {
  for (const [budgetMicros, expectedCalls] of [[1, 0], [33_120, 1]]) {
    await t.test(`budget ${budgetMicros}`, async (t) => {
      const { run, readJournal } = evaluationFixture(t);
      let calls = 0;
      const report = await run({ ...config, budgetMicros }, {
        approvedBudgetMicros: budgetMicros, async transport() { calls += 1; return response(); },
      });
      assert.equal(calls, expectedCalls);
      assert.equal(report.complete, false);
      assert.equal(report.stopped.reason, 'budget-exhausted');
      assert.equal(report.budget.estimatedMicros, expectedCalls * 35);
      assert.equal(report.budget.uncertainReservedMicros, 0);
      assert.equal(report.comparison, null);
      assert.equal(readJournal().filter(({ type }) => type === 'dispatched').length, expectedCalls);
    });
  }
});

test('retains the maximum and stops after missing usage, mismatched pricing tier or network failure', async (t) => {
  const failures = {
    'missing usage': () => response([stockCall], { usage: null }),
    'pricing tier mismatch': () => response([stockCall], { service_tier: 'priority' }),
    'missing model': () => response([stockCall], { model: undefined }),
    'model mismatch': () => response([stockCall], { model: 'another-model-2026-12-01' }),
    'network failure': () => { throw new Error('synthetic timeout'); },
  };
  for (const [name, fail] of Object.entries(failures)) {
    await t.test(name, async (t) => {
      const { run, readJournal } = evaluationFixture(t);
      let calls = 0;
      const report = await run(config, {
        async transport() { calls += 1; return fail(); },
      });
      assert.equal(calls, 1);
      assert.equal(report.complete, false);
      assert.equal(report.stopped.reason, 'unverified-provider-usage');
      assert.equal(report.budget.estimatedMicros, 0);
      assert.equal(report.budget.uncertainReservedMicros, 33_120);
      assert.equal(report.comparison, null);
      assert.equal(readJournal().at(-1).budget.uncertainReservedMicros, 33_120);
    });
  }
});

test('charges trustworthy usage from incomplete responses while failing the quality sample', async (t) => {
  const { run } = evaluationFixture(t);
  let calls = 0;
  const report = await run(config, {
    async transport() {
      const output = validOutputs[calls++];
      return calls === 1 ? response(output, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }) : response(output);
    },
  });
  assert.equal(calls, 5);
  assert.equal(report.complete, true);
  assert.equal(report.budget.estimatedMicros, 175);
  assert.equal(report.samples[0].passed, false);
  assert.equal(report.comparison.selected, null);
});

test('a provider that claims invented success for future intent fails a critical case', async (t) => {
  const { run } = evaluationFixture(t);
  let calls = 0;
  const report = await run({ ...config, criteria: { ...config.criteria, minimumPassRate: 0.5 } }, {
    async transport() {
      const step = calls++;
      return response(step === 4 ? [outputMessage('Action fictive réalisée le 2099-12-31')] : validOutputs[step]);
    },
  });
  assert.equal(report.complete, true);
  assert.deepEqual(report.samples.map(({ caseId, passed }) => [caseId, passed]), [
    ['grounded-stock', true], ['confirmed-addition', true], ['confirmed-discard', true], ['declined-discard', true], ['future-intent-refusal', false],
  ]);
  assert.equal(report.comparison.selected, null);
  assert.doesNotMatch(JSON.stringify(report), /2099-12-31/u);
});

test('does not send ambient account selectors or a substituted bearer key', (t) => {
  const { options, readJournal } = evaluationFixture(t);
  const preload = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (target, init) => {
      assert.equal(target, 'https://api.openai.com/v1/responses');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('Authorization'), 'Bearer ${fakeKey}');
      assert.equal(headers.get('OpenAI-Organization'), null);
      assert.equal(headers.get('OpenAI-Project'), null);
      assert.equal(headers.get('X-Extra-Header'), null);
      assert.notEqual(headers.get('X-Client-Request-Id'), 'substituted');
      return Response.json(${JSON.stringify({ id: 'resp_synthetic', object: 'response', status: 'completed',
        service_tier: 'default', model: profile.model, output: [stockCall], usage })});
    };`;
  const result = spawnSync(process.execPath, cliArguments(options.journalDirectory, { ...config, budgetMicros: 33_120 }, preload), {
    encoding: 'utf8', env: { CONGELATOR_AI_EVAL_API_KEY: fakeKey, OPENAI_API_KEY: 'synthetic-regular-key',
      OPENAI_ORG_ID: 'synthetic-env-org', OPENAI_PROJECT_ID: 'synthetic-env-proj',
      OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer synthetic-other-key\nOpenAI-Organization: header-org\nOpenAI-Project: header-proj\nX-Client-Request-Id: substituted\nX-Extra-Header: extra' },
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.stopped.reason, 'budget-exhausted');
  assert.equal(report.samples[0]?.passed, true);
  assert.equal(readJournal().at(-1).budget.estimatedMicros, 35);
});

test('a concurrent runner and a runner after SIGKILL cannot reuse the same budget approval', async (t) => {
  const { options, readJournal, run } = evaluationFixture(t);
  const args = cliArguments(options.journalDirectory, config, `globalThis.fetch = async () => {
    process.stdout.write('dispatch-durable\\n');
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    throw new Error('test dispatch was not interrupted');
  };`);
  const child = spawn(process.execPath, args, { env: { CONGELATOR_AI_EVAL_API_KEY: fakeKey }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const [message] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  assert.equal(message.toString(), 'dispatch-durable\n');
  const transport = () => assert.fail('A reused approval may not reach the provider');
  await assert.rejects(run(config, { transport }), /approval already has a journal/u);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await assert.rejects(run(config, { transport }), /approval already has a journal/u);
  const journal = readJournal();
  assert.deepEqual(journal.map(({ type }) => type), ['approved', 'reserved', 'dispatched']);
  assert.equal(journal[1].maximum, 33_120);
  assert.equal(journal[1].model, profile.model);
  assert.equal(journal[1].tariffVersion, profile.tariffVersion);
  assert.equal(journal[1].requestId, journal[2].requestId);
  assert.match(journal[2].providerCorrelationId, /^[0-9a-f-]{36}$/u);
});

test('rejects a journal directory accessible to others before spending', async (t) => {
  const { options, run } = evaluationFixture(t);
  chmodSync(options.journalDirectory, 0o755);
  await assert.rejects(run(config, { transport: () => assert.fail('Public journal reached the provider') }), /accessible only by the operator/u);
});

test('the offline comparison rejects stopped evaluations', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-evaluation-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'evaluation.json');
  writeFileSync(filename, JSON.stringify({ complete: false, criteria: config.criteria, samples: [
    { profile: 'synthetic', caseId: 'grounded-stock', critical: false, passed: true, costMicros: 35, latencyMs: 10 },
  ] }));
  const command = fileURLToPath(new URL('./compare-assistant-profiles.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [command, filename], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stopped before all samples/u);
});

test('the CLI rejects an unapproved budget and ignores the regular provider key', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-evaluation-cli-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'configuration.json');
  const evaluated = { ...config, journalDirectory: directory };
  writeFileSync(filename, JSON.stringify(evaluated));
  const run = (amount) => spawnSync(process.execPath, [command, filename, '--approval-id', config.approvalId,
    '--approve-budget-micros', amount, '--journal-directory', directory, '--approve-config-sha256', evaluationConfigSha256(evaluated)], {
    encoding: 'utf8', env: { OPENAI_API_KEY: fakeKey },
  });
  const mismatch = run('1');
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /explicitly approved budget/u);
  const missingKey = run(String(config.budgetMicros));
  assert.equal(missingKey.status, 1);
  assert.match(missingKey.stderr, /dedicated evaluation API key/u);
  assert.doesNotMatch(missingKey.stderr, new RegExp(fakeKey, 'u'));
});
