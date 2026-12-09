import { readFileSync } from 'node:fs';

const { cases } = JSON.parse(readFileSync(new URL('../../../tools/assistant-evaluation-regressions.json', import.meta.url), 'utf8')) as {
  cases: Array<{ id: string; utterance?: string; utteranceRef?: string }>;
};

export function regressionUtterance(id: string): string {
  const entry = cases.find((candidate) => candidate.id === id);
  const utterance = entry?.utterance ?? cases.find((candidate) => candidate.id === entry?.utteranceRef)?.utterance;
  if (!utterance) throw new Error(`Missing regression utterance for ${id}`);
  return utterance;
}
