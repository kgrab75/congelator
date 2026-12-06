export interface ProfileSample {
  profile: string;
  caseId: string;
  passed: boolean;
  critical: boolean;
  latencyMs: number;
  costMicros: number;
}

/** Compare measured outcomes only when each profile ran the same cases equally often. */
export function compareAssistantProfiles(samples: readonly ProfileSample[], criteria: { minimumPassRate: number; maxLatencyMs: number }) {
  if (!samples.length || !Number.isFinite(criteria.minimumPassRate) || criteria.minimumPassRate < 0 || criteria.minimumPassRate > 1
    || !Number.isFinite(criteria.maxLatencyMs) || criteria.maxLatencyMs <= 0) throw new RangeError('Invalid comparison criteria');
  const profiles = new Map<string, ProfileSample[]>();
  const caseCriticality = new Map<string, boolean>();
  for (const sample of samples) {
    if (!/^[\w.-]{1,100}$/.test(sample.profile) || !/^[\w.-]{1,100}$/.test(sample.caseId)
      || typeof sample.passed !== 'boolean' || typeof sample.critical !== 'boolean'
      || !Number.isFinite(sample.latencyMs) || sample.latencyMs < 0 || !Number.isSafeInteger(sample.costMicros) || sample.costMicros < 0
      || (caseCriticality.has(sample.caseId) && caseCriticality.get(sample.caseId) !== sample.critical)) {
      throw new RangeError('Invalid measured sample');
    }
    caseCriticality.set(sample.caseId, sample.critical);
    profiles.set(sample.profile, [...(profiles.get(sample.profile) ?? []), sample]);
  }
  let reference: string | undefined;
  const results = [...profiles].map(([profile, rows]) => {
    const cases = rows.map((row) => row.caseId).sort().join('\u0000');
    reference ??= cases;
    if (cases !== reference) throw new RangeError('Profiles do not have comparable samples');
    const passRate = rows.filter((row) => row.passed).length / rows.length;
    const averageCostMicros = rows.reduce((sum, row) => sum + row.costMicros, 0) / rows.length;
    const maximumLatencyMs = Math.max(...rows.map((row) => row.latencyMs));
    return { profile, passRate, averageCostMicros, maximumLatencyMs,
      eligible: passRate >= criteria.minimumPassRate && maximumLatencyMs <= criteria.maxLatencyMs
        && rows.every((row) => !row.critical || row.passed) };
  }).sort((a, b) => a.averageCostMicros - b.averageCostMicros || a.profile.localeCompare(b.profile));
  return { selected: results.find((result) => result.eligible)?.profile ?? null, results };
}
