import { readFile } from 'node:fs/promises';
import { compareAssistantProfiles } from '../apps/api/dist/assistant/application/profile-comparison.js';

// Input must contain synthetic, already measured results; this command makes no model calls.
const filename = process.argv[2];
if (!filename || process.argv.length !== 3) throw new Error('Usage: node tools/compare-assistant-profiles.mjs <results.json>');
const data = JSON.parse(await readFile(filename, 'utf8'));
if (!data || !Array.isArray(data.samples) || !data.criteria) throw new Error('Invalid comparison file');
if (data.complete === false) throw new Error('The evaluation stopped before all samples were collected');
process.stdout.write(`${JSON.stringify(compareAssistantProfiles(data.samples, data.criteria), null, 2)}\n`);
