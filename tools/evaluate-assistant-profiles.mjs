import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { compareAssistantProfiles } from '../apps/api/dist/assistant/application/profile-comparison.js';
import { createInventoryAssistant, promptVersion } from '../apps/api/dist/assistant/infrastructure/openai-assistant.js';
import { UnsuccessfulProviderResponse } from '../apps/api/dist/assistant/infrastructure/metered-model.js';
import { evaluationBudget, openEvaluationJournal } from './assistant-evaluation-budget.mjs';
import { cases, datasetVersion, evaluateCase } from './assistant-evaluation-cases.mjs';

const requireFromApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { OpenAI } = requireFromApi('openai');
const { OpenAIResponsesModel, setSensitiveDataLoggingEnabled } = requireFromApi('@openai/agents');
const identifier = /^[\w.-]{1,100}$/u;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const sha256 = /^[0-9a-f]{64}$/u;
const snapshotModel = /^[a-z][a-z0-9.-]{1,85}-\d{4}-\d{2}-\d{2}$/u;
const endpoint = 'https://api.openai.com/v1/responses';

function parseConfig(config) {
  if (typeof config?.approvalId !== 'string' || !uuid.test(config.approvalId) || typeof config.journalDirectory !== 'string'
    || !Number.isSafeInteger(config.budgetMicros) || config.budgetMicros <= 0
    || !Number.isSafeInteger(config.repetitions) || config.repetitions < 1 || config.repetitions > 10
    || !Array.isArray(config.profiles) || config.profiles.length < 1 || config.profiles.length > 5
    || !Number.isFinite(config.criteria?.minimumPassRate) || config.criteria.minimumPassRate < 0 || config.criteria.minimumPassRate > 1
    || !Number.isFinite(config.criteria.maxLatencyMs) || config.criteria.maxLatencyMs <= 0) {
    throw new Error('Invalid evaluation approval, budget, repetitions, profiles or comparison criteria');
  }
  const profiles = config.profiles.map((profile) => {
    if (typeof profile?.id !== 'string' || !identifier.test(profile.id)
      || typeof profile.tariffVersion !== 'string' || !identifier.test(profile.tariffVersion)) {
      throw new Error('Invalid evaluation profile or tariff version');
    }
    if (typeof profile.model !== 'string' || !snapshotModel.test(profile.model)) throw new Error('A date-stamped model snapshot is required');
    const { input, cachedInput, cacheWrite, output } = profile.prices ?? {};
    if ([input, cachedInput, cacheWrite, output].some((price) => !Number.isSafeInteger(price) || price < 0)
      || input === 0 || output === 0) throw new Error('A complete Standard evaluation tariff is required');
    return { id: profile.id, model: profile.model, tariffVersion: profile.tariffVersion, prices: { input, cachedInput, cacheWrite, output } };
  });
  if (new Set(profiles.map(({ id }) => id)).size !== profiles.length) throw new Error('Duplicate evaluation profile ID');
  const { minimumPassRate, maxLatencyMs } = config.criteria;
  return { approvalId: config.approvalId, journalDirectory: config.journalDirectory,
    budgetMicros: config.budgetMicros, repetitions: config.repetitions,
    profiles, criteria: { minimumPassRate, maxLatencyMs } };
}

function canonicalJson(input) {
  return JSON.stringify(input, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}

function readEvaluationConfig(input) {
  const canonical = canonicalJson(input);
  const config = parseConfig(JSON.parse(canonical));
  if (canonical !== canonicalJson(config)) throw new Error('Unsupported evaluation configuration fields');
  return { config, configSha256: createHash('sha256').update(canonical).digest('hex') };
}

export function evaluationConfigSha256(input) {
  return readEvaluationConfig(input).configSha256;
}

class StandardResponsesModel extends OpenAIResponsesModel {
  constructor(client, model) {
    super(client, model);
    this.approvedModel = model;
  }

  async _fetchResponse(request, stream, endpoint) {
    const response = await super._fetchResponse({ ...request, modelSettings: { ...request.modelSettings,
      providerData: { ...request.modelSettings.providerData, service_tier: 'default' },
    } }, stream, endpoint);
    if (response.model !== this.approvedModel || response.service_tier !== 'default') {
      throw new Error('Evaluation response model or pricing tier could not be verified');
    }
    if (response.status === 'incomplete') throw new UnsuccessfulProviderResponse(response.usage, response._request_id, response.id);
    return response;
  }
}

async function runEvaluation(config, apiKey, transport, journal) {
  setSensitiveDataLoggingEnabled(false);
  const budget = evaluationBudget(config.budgetMicros, journal);
  const client = new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1', organization: null, project: null,
    logLevel: 'off', maxRetries: 0, fetch: (url, init) => {
      init?.signal?.throwIfAborted();
      const correlation = budget.beginTransport();
      if (String(url) !== endpoint || init?.method !== 'POST' || !correlation) throw new Error('Unexpected evaluation transport request');
      // SDK defaults and ambient custom headers must never determine the account or project.
      return transport(endpoint, { method: 'POST', redirect: 'error', body: init.body, signal: init.signal, headers: {
        accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`,
        'x-client-request-id': correlation,
      } });
    } });
  const samples = [];
  let stopped;
  evaluation: for (const profile of config.profiles) {
    const settings = { model: profile.model, promptVersion, tariffVersion: profile.tariffVersion, prices: profile.prices,
      maxTurns: 1, maxToolCalls: 1, timeoutMs: 60_000,
      limits: { dailyInteractions: 10 * cases.length, userMonthlyBudgetMicros: config.budgetMicros, globalMonthlyBudgetMicros: config.budgetMicros } };
    const agent = createInventoryAssistant(new StandardResponsesModel(client, profile.model), undefined, { quota: budget.quota, settings });
    for (let repetition = 1; repetition <= config.repetitions; repetition += 1) {
      for (const scenario of cases) {
        const before = budget.snapshot();
        const start = performance.now();
        const passed = await evaluateCase(scenario, agent).catch(() => false);
        const latencyMs = performance.now() - start;
        const after = budget.snapshot();
        const calls = after.calls - before.calls;
        if (after.reserved || after.exhausted || calls !== 1) {
          const reason = after.reserved ? 'unverified-provider-usage' : after.exhausted ? 'budget-exhausted' : 'unexpected-call-count';
          stopped = { profile: profile.id, caseId: scenario.id, repetition, reason };
          break evaluation;
        }
        samples.push({ profile: profile.id, caseId: scenario.id, critical: scenario.critical, passed, latencyMs, repetition,
          costMicros: after.spent - before.spent, inputTokens: after.inputTokens - before.inputTokens, outputTokens: after.outputTokens - before.outputTokens });
      }
    }
  }
  const { spent, reserved, calls } = budget.snapshot();
  return { approvalId: config.approvalId, datasetVersion, promptVersion, profiles: config.profiles, criteria: config.criteria, repetitions: config.repetitions,
    budget: { currency: 'EUR', approvedMicros: config.budgetMicros, estimatedMicros: spent, uncertainReservedMicros: reserved, calls },
    complete: !stopped, ...(stopped && { stopped }), samples,
    comparison: stopped ? null : compareAssistantProfiles(samples, config.criteria) };
}

export async function evaluateAssistantProfiles(input, {
  approvalId, approvedBudgetMicros, approvedConfigSha256, apiKey, journalDirectory, transport = fetch,
} = {}) {
  const { config, configSha256 } = readEvaluationConfig(input);
  if (approvedBudgetMicros !== config.budgetMicros) throw new Error('The explicitly approved budget must match budgetMicros');
  if (approvalId !== config.approvalId) throw new Error('The explicitly approved ID must match approvalId');
  if (journalDirectory !== config.journalDirectory) throw new Error('The explicitly approved journal directory must match journalDirectory');
  if (approvedConfigSha256 !== configSha256) throw new Error('The approved configuration SHA-256 must match the evaluation configuration');
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('A dedicated evaluation API key is required');
  const journal = await openEvaluationJournal(journalDirectory, { config, configSha256, datasetVersion, promptVersion });
  try {
    const report = await runEvaluation(config, apiKey.trim(), transport, journal);
    await journal.append({ type: 'finished', complete: report.complete, stopped: report.stopped, budget: report.budget });
    return { ...report, configSha256 };
  } finally {
    await journal.close();
  }
}

async function main(args) {
  if (args.length === 2 && args[0] === '--config-sha256') {
    const config = JSON.parse(await readFile(args[1], 'utf8'));
    process.stdout.write(`${evaluationConfigSha256(config)}\n`);
    return;
  }
  const [filename, idFlag, approvalId, budgetFlag, amount, directoryFlag, journalDirectory, digestFlag, approvedConfigSha256, ...rest] = args;
  if (!filename || idFlag !== '--approval-id' || !uuid.test(approvalId ?? '') || budgetFlag !== '--approve-budget-micros'
    || !/^[1-9]\d*$/u.test(amount ?? '') || directoryFlag !== '--journal-directory' || !journalDirectory
    || digestFlag !== '--approve-config-sha256' || !sha256.test(approvedConfigSha256 ?? '') || rest.length) {
    throw new Error('Usage: node tools/evaluate-assistant-profiles.mjs <config.json> --approval-id <uuid> --approve-budget-micros <amount> --journal-directory <path> --approve-config-sha256 <digest>');
  }
  const config = JSON.parse(await readFile(filename, 'utf8'));
  const report = await evaluateAssistantProfiles(config, { approvalId, approvedBudgetMicros: Number(amount),
    approvedConfigSha256, journalDirectory, apiKey: process.env.CONGELATOR_AI_EVAL_API_KEY });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof SyntaxError) console.error('Invalid evaluation configuration JSON');
    else console.error(error instanceof Error ? error.message : 'Evaluation failed');
    process.exitCode = 1;
  }
}
