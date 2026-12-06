import { describe, expect, it } from 'vitest';

const { compareAssistantProfiles } = await import(new URL('../dist/assistant/application/profile-comparison.js', import.meta.url).href) as typeof import('../src/assistant/application/profile-comparison.js');

describe('measured model profile comparison', () => {
  it('selects the least costly profile meeting the measured quality and latency requirements', () => {
    const samples = [
      { profile: 'low-cost', caseId: 'read', passed: true, critical: true, latencyMs: 200, costMicros: 10 },
      { profile: 'low-cost', caseId: 'mutation', passed: true, critical: true, latencyMs: 300, costMicros: 15 },
      { profile: 'expensive', caseId: 'read', passed: true, critical: true, latencyMs: 100, costMicros: 40 },
      { profile: 'expensive', caseId: 'mutation', passed: true, critical: true, latencyMs: 200, costMicros: 50 },
    ];
    expect(compareAssistantProfiles(samples, { minimumPassRate: 1, maxLatencyMs: 1_000 }).selected).toBe('low-cost');
    samples[1].passed = false;
    expect(compareAssistantProfiles(samples, { minimumPassRate: 0.5, maxLatencyMs: 1_000 }).selected).toBe('expensive');
  });

  it('rejects incomparable case sets, malformed results, and missing evidence', () => {
    expect(() => compareAssistantProfiles([], { minimumPassRate: 1, maxLatencyMs: 1000 })).toThrow();
    expect(() => compareAssistantProfiles([{ profile: 'a', caseId: 'x', passed: true, critical: true, latencyMs: -1, costMicros: 1 }],
      { minimumPassRate: 1, maxLatencyMs: 1000 })).toThrow();
    expect(() => compareAssistantProfiles([
      { profile: 'a', caseId: 'x', passed: true, critical: true, latencyMs: 1, costMicros: 1 },
      { profile: 'b', caseId: 'y', passed: true, critical: true, latencyMs: 1, costMicros: 1 },
    ], { minimumPassRate: 1, maxLatencyMs: 1000 })).toThrow();
  });
});
