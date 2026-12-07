import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export async function openEvaluationJournal(directory, approval) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || typeof process.getuid !== 'function') {
    throw new Error('An absolute, private POSIX evaluation journal directory is required');
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error('The evaluation journal directory must be owned and accessible only by the operator');
  }
  const directoryHandle = await open(directory, 'r');
  let file;
  try {
    file = await open(join(directory, `${approval.config.approvalId}.jsonl`), 'wx', 0o600);
    const append = async (event) => {
      await file.appendFile(`${JSON.stringify(event)}\n`);
      await file.sync();
    };
    await append({ type: 'approved', ...approval });
    await directoryHandle.sync();
    return { append, close: () => file.close() };
  } catch (error) {
    await file?.close();
    if (error.code === 'EEXIST') throw new Error('This evaluation approval already has a journal and cannot be reused');
    throw error;
  } finally {
    await directoryHandle.close();
  }
}

export function evaluationBudget(limit, journal) {
  let spent = 0;
  let calls = 0;
  let reservation;
  let exhausted = false;
  let inputTokens = 0;
  let outputTokens = 0;
  const matches = (scope, ordinal) => reservation?.requestId === scope.requestId && reservation.ordinal === ordinal;
  return {
    snapshot: () => ({ spent, calls, inputTokens, outputTokens, exhausted, reserved: reservation?.providerCorrelationId ? reservation.maximum : 0 }),
    beginTransport() {
      if (!reservation?.providerCorrelationId || reservation.transportStarted) return undefined;
      reservation.transportStarted = true;
      return reservation.providerCorrelationId;
    },
    quota: {
      async reserve(scope, call) {
        const maximum = call.maximumCostMicros;
        if (reservation || !Number.isSafeInteger(maximum) || maximum <= 0) return 'unavailable';
        if (maximum > limit - spent) {
          exhausted = true;
          return 'global-budget';
        }
        const pending = { requestId: scope.requestId, ordinal: call.ordinal, maximum };
        await journal.append({ type: 'reserved', ...pending, model: call.model, tariffVersion: call.tariffVersion });
        reservation = pending;
        return 'reserved';
      },
      async dispatch(scope, ordinal, { providerCorrelationId }) {
        if (!matches(scope, ordinal) || reservation.providerCorrelationId) return false;
        await journal.append({ type: 'dispatched', requestId: scope.requestId, ordinal, providerCorrelationId });
        reservation.providerCorrelationId = providerCorrelationId;
        calls += 1;
        return true;
      },
      async reconcile(scope, ordinal, usage, receipt) {
        if (!matches(scope, ordinal) || !reservation.providerCorrelationId || usage.estimatedCostMicros > reservation.maximum) return false;
        await journal.append({ type: 'reconciled', requestId: scope.requestId, ordinal, usage, receipt });
        spent += usage.estimatedCostMicros;
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        reservation = undefined;
        return true;
      },
      async recordProviderReceipt(scope, ordinal, receipt) {
        if (!matches(scope, ordinal) || !reservation.providerCorrelationId) return false;
        await journal.append({ type: 'provider-receipt', requestId: scope.requestId, ordinal, receipt });
        return true;
      },
    },
  };
}
